import type { Api, Filter } from "grammy"
import type { Message } from "grammy/types"
import { hasPermission, PERMISSION, resolveOne } from "@/access"
import { serviceBackend } from "@/backend"
import { newKeyboardId } from "@/lib/menu"
import { logger } from "@/logger"
import { modules } from "@/modules"
import { automaticModerator, Moderation } from "@/modules/moderation"
import { translateForModerators } from "@/modules/moderation-items/translate"
import { measureForkDuration, type TelemetryContextFlavor, TrackedMiddleware } from "@/modules/telemetry"
import { messageUrl } from "@/utils/chat"
import { duration } from "@/utils/duration"
import { getText } from "@/utils/messages"
import { throttle } from "@/utils/throttle"
import type { Context } from "@/utils/types"
import { inspectMessageTrust } from "../message-trust"
import { MessageUserStorage } from "../message-user-storage"
import { hasActiveBanAll } from "./audit-history"
import { isEditedIntoSpam, isInstantReply, isSuspiciousEdit } from "./behavior"
import {
  CAMPAIGN_SPAM_MODEL_VERSION,
  type CampaignMessageSignals,
  type CampaignReputationSnapshot,
  type CampaignSpamDecision,
  type CampaignSpamReason,
  classifyCampaignJoin,
  classifyCampaignMessage,
  extractCampaignSignals,
  isCampaignCandidate,
  isCampaignProfileName,
  isLearnableCampaignSignature,
} from "./classifier"
import { countEmoji } from "./disguise"
import { applyHold, type HoldOutcome, isTextOnlyHold, liftFirstPostHold, muteEnd, undoHold } from "./member-hold"
import { campaignMessageInput } from "./message-input"
import {
  CAMPAIGN_REVIEW_RETENTION_SECONDS,
  type CampaignActorMutations,
  CampaignActorOperationBusyError,
  type CampaignJoinReputation,
  type CampaignOpenReview,
  type CampaignPendingState,
  campaignActorFromUser,
  shouldAutoReleasePendingMember,
} from "./reputation"
import { campaignSpamReviewKeyboard } from "./review"
import { type CampaignReviewEvidence, campaignSpamReviewCard } from "./review-card"
import { campaignReviewItem } from "./review-item"
import { type CampaignSpamReview, type CampaignSpamReviewDraft, createCampaignSpamReview } from "./review-payload"
import { campaignSpamConfig } from "./runtime-config"
import { campaignSpamReputation } from "./service"
import { joinSuspicion, messageSuspicion } from "./suspicion"

/** A shared name proves too little to silence anyone: those accounts may write text, checked until the decision. */
function pendingStateFor(review: CampaignSpamReview | undefined): CampaignPendingState {
  if (!review) return "unrestricted"
  return joinSuspicion(review.reasons) === "low" ? "supervised" : "review"
}

/** Restricts an account under review. Ordinary new members keep the permissions of the group. */
async function applyPendingHold(
  api: Api,
  chatId: number,
  userId: number,
  state: CampaignPendingState
): Promise<HoldOutcome | null> {
  if (state !== "review" && state !== "supervised") return null
  // The hold lasts as long as its Redis state, so moderators can always lift it.
  return applyHold(api, chatId, userId, state, CAMPAIGN_REVIEW_RETENTION_SECONDS)
}

/** How long the text-only hold of an account in this state can last; 0 if it has none. */
function textOnlyHoldSeconds(state: CampaignPendingState | null): number {
  if (state === "supervised") return CAMPAIGN_REVIEW_RETENTION_SECONDS
  return state === "first_post" ? campaignSpamConfig.pendingMemberSeconds : 0
}

/** What a join found, and the hold it applied, to put everything back when it cannot be completed. */
type CampaignAdmission = {
  state: CampaignPendingState
  /** The state of an undecided review that this join would loosen, and that therefore stays. */
  earlierHold: CampaignPendingState | null
  stored: CampaignPendingState | null
  hasReview: boolean
  hold: HoldOutcome | null
}

/** Describes on the card of a join a mute that was stricter than its hold, and was therefore kept. */
function keptMute(hold: HoldOutcome | null): Pick<CampaignReviewEvidence, "alreadyMuted" | "mutedUntil"> {
  const end = hold && !hold.applied ? muteEnd(hold.before) : null
  if (end === null) return {}
  return { alreadyMuted: true, mutedUntil: Number.isFinite(end) ? new Date(end * 1000) : undefined }
}

/** Tells a review of messages from one opened by a join, which has no attempts yet. */
function hasMessageAttempts(review: CampaignOpenReview | null): review is CampaignOpenReview {
  return review !== null && review.attempts > 0
}

/** From the loosest hold to the strictest. */
const HOLD_STRICTNESS: Record<CampaignPendingState, number> = {
  unrestricted: 0,
  first_post: 0,
  supervised: 1,
  review: 2,
}

/** Whether the account already rose above Low by sending something suspicious: a text-only hold would loosen its mute. */
async function hasOutgrownLow(
  mutations: CampaignActorMutations,
  chatId: number,
  state: CampaignPendingState
): Promise<boolean> {
  return state === "supervised" && hasMessageAttempts(await mutations.openReview(chatId))
}

type MessageContext<C extends Context> = Filter<
  C,
  "message:text" | "message:caption" | "message:contact" | "edited_message:text" | "edited_message:caption"
>

/** Automatic replies needed before a new account counts as a bot; one could be a lucky paste. */
const AUTO_REPLY_THRESHOLD = 2

type MessageEditEvidence = NonNullable<NonNullable<CampaignReviewEvidence["message"]>["edit"]>

/** Rate-limits dependency failure logs while the guard fails open. */
const reportDependencyError = throttle((error: unknown, operation: string) => {
  logger.error({ error, operation }, "[CampaignSpam] Dependency error; failing open")
}, 60_000)

/** Reports an operation that failed. One skipped because the account stayed busy says which, as it is not retried. */
function reportOperationError(error: unknown, operation: string, actorId: number, chatId: number) {
  if (error instanceof CampaignActorOperationBusyError)
    logger.error({ actorId, chatId, operation }, "[CampaignSpam] Account still busy; operation skipped")
  else reportDependencyError(error, operation)
}

/** How far an operation got with a suspicious message, for what is left to do when it fails. */
type MessageHandling = {
  /** The copy already in the action-required topic. */
  evidenceId: number | null
  /** Whether the message is deleted, or stays for a reason that the operation already dealt with. */
  isDone: boolean
}

/** Destinations not visible in the text: hidden links and buttons. */
const hiddenLinks = ({ text, linkUrls = [], buttonUrls = [] }: ReturnType<typeof campaignMessageInput>) =>
  [...linkUrls, ...buttonUrls].filter((url) => !text.includes(url))

/** When the author wrote a message as it is now. Telegram rounds it down to the second. */
const writtenAt = (message: Message) => (message.edit_date ?? message.date) * 1000

/** Converts a Telegram message into protected campaign classifier signals. */
function messageSignals(message: Message): CampaignMessageSignals {
  return extractCampaignSignals(campaignMessageInput(message), campaignSpamConfig.fingerprintSecret)
}

/** Orchestrates campaign classification, admission controls, review, and enforcement. */
export class CampaignSpamGuard<C extends TelemetryContextFlavor<Context>> extends TrackedMiddleware<C> {
  private readonly reputation = campaignSpamReputation

  constructor() {
    super("campaign_spam")
    logger.info("[CampaignSpam] Protection enabled: automatic enforcement and first-post checks")

    this.composer
      .on(["message:text", "message:caption", "message:contact", "edited_message:text", "edited_message:caption"])
      .fork()
      .use(measureForkDuration("campaign_spam_message_duration"))
      .use((ctx) => this.handleMessage(ctx))

    this.composer
      .on("chat_join_request")
      .fork()
      .use(measureForkDuration("campaign_spam_join_request_duration"))
      .use((ctx) => this.handleJoinRequest(ctx))

    this.composer
      .on("chat_member")
      .fork()
      .use((ctx) => this.handleMemberUpdate(ctx))
  }

  /** Exempts trusted senders and fails open when trust cannot be verified. */
  private async isMessageExempt(ctx: MessageContext<C>): Promise<boolean> {
    const trust = await inspectMessageTrust(ctx)
    if (trust.status === "unavailable") {
      reportDependencyError(trust.error, "message exemption check")
      return true
    }
    return trust.status === "trusted"
  }

  /**
   * Exempts `tg:immune` users and active grants (RFC v3 §10.2). Returns null when the check fails so
   * the caller can approve safely.
   */
  private async isJoinExempt(userId: number): Promise<boolean | null> {
    try {
      const entry = await resolveOne(serviceBackend, userId)
      return hasPermission(entry, PERMISSION.immune) || entry.grant !== null
    } catch (error) {
      reportDependencyError(error, "join exemption check")
      return null
    }
  }

  /** Checks whether audit history currently places the exact account under BanAll. */
  private async wasBanAllTarget(userId: number): Promise<boolean> {
    try {
      return hasActiveBanAll(await serviceBackend.tg.auditLog.getById.query({ targetId: userId }))
    } catch (error) {
      reportDependencyError(error, "BanAll audit lookup")
      return false
    }
  }

  /** Attaches explainable classifier inputs and outcomes to update telemetry. */
  private recordMessageTelemetry(
    ctx: MessageContext<C>,
    signals: CampaignMessageSignals,
    decision: CampaignSpamDecision,
    reasons: readonly CampaignSpamReason[],
    reputation: CampaignReputationSnapshot,
    isFirstPost: boolean
  ) {
    ctx.point
      .tag("campaign_spam_model", CAMPAIGN_SPAM_MODEL_VERSION)
      .tag("campaign_spam_decision", decision)
      .tag("campaign_spam_phase", isFirstPost ? "first_post" : "message")
      .tag("campaign_spam_source", signals.source)
      .stringField("campaign_spam_reasons", reasons.join(",") || "none")
      .booleanField("campaign_spam_candidate", isCampaignCandidate(signals))
      .intField("campaign_spam_distinct_authors", reputation.distinctAuthors)
      .intField("campaign_spam_distinct_chats", reputation.distinctChats)
      .intField("campaign_spam_slow_distinct_authors", reputation.slowDistinctAuthors)
      .intField("campaign_spam_slow_distinct_chats", reputation.slowDistinctChats)
  }

  /** Reads reputation with a static-only fallback when Redis is unavailable. */
  private async inspectAndRecordReputation(signals: CampaignMessageSignals, actorId: number, chatId: number) {
    try {
      return await this.reputation.inspectAndRecord(signals, actorId, chatId)
    } catch (error) {
      reportDependencyError(error, "reputation inspection")
      return this.reputation.configuredOnly(signals, actorId)
    }
  }

  /** Reads admission state without making a Redis failure block a message. */
  private async pendingMemberState(chatId: number, actorId: number): Promise<CampaignPendingState | null> {
    try {
      return await this.reputation.pendingState(chatId, actorId)
    } catch (error) {
      reportDependencyError(error, "pending member lookup")
      return null
    }
  }

  /**
   * Compares an edited message with the text first posted. The stored copy is never updated by edits, so it
   * always holds the original.
   */
  private async inspectEdit(
    ctx: MessageContext<C>,
    signals: CampaignMessageSignals,
    isNewMember: boolean
  ): Promise<{ editedIntoSpam: boolean; evidence: MessageEditEvidence } | null> {
    const message = ctx.editedMessage
    if (!message || !isSuspiciousEdit(signals, isNewMember)) return null

    const originalText = await MessageUserStorage.getInstance()
      .get(ctx.chatId, message.message_id)
      .then((stored) => stored?.message ?? null)
      .catch((error: unknown) => {
        reportDependencyError(error, "original message lookup")
        return null
      })
    const originalSignals =
      originalText === null
        ? null
        : extractCampaignSignals(
            // Only the text is stored: without this, every emoji already there would look added by the edit.
            { text: originalText, customEmojiCount: countEmoji(originalText) },
            campaignSpamConfig.fingerprintSecret
          )
    return {
      editedIntoSpam:
        originalText !== null &&
        originalSignals !== null &&
        isEditedIntoSpam(
          { text: originalText, signals: originalSignals },
          { text: getText(message).text ?? "", signals },
          isNewMember
        ),
      evidence: { originalText, secondsAfterPost: Math.max(0, (message.edit_date ?? message.date) - message.date) },
    }
  }

  /** Detects accounts that keep answering people faster than anyone can type. */
  private async isAutoReplying(ctx: MessageContext<C>, isNewMember: boolean): Promise<boolean> {
    const message = ctx.message
    const repliedTo = message?.reply_to_message
    if (!isNewMember || !message || !repliedTo?.from) return false
    if (repliedTo.from.is_bot || repliedTo.from.id === ctx.from.id) return false
    if (!isInstantReply(getText(message).text ?? "", message.date - repliedTo.date)) return false

    try {
      const replies = await this.reputation.recordInstantReply(ctx.from.id, ctx.chatId, message.message_id)
      return replies >= AUTO_REPLY_THRESHOLD
    } catch (error) {
      reportDependencyError(error, "instant reply recording")
      return false
    }
  }

  /** Sends a review item to the action-required topic without blocking enforcement. */
  private async queueReview(
    ctx: C,
    review: CampaignSpamReview,
    evidence: CampaignReviewEvidence,
    evidenceId?: number | null
  ): Promise<number | null> {
    try {
      const [chatInviteLink, translation] = await Promise.all([
        ctx.api
          .getChat(review.chat.id)
          .then((chat) => chat.invite_link)
          .catch(() => undefined),
        translateForModerators(evidence.message?.text ?? null),
      ])
      const { first_name, last_name } = review.target
      const shown: CampaignReviewEvidence = {
        ...evidence,
        ...(evidence.message && translation && { message: { ...evidence.message, translation } }),
      }
      const itemId = newKeyboardId()
      const keyboard = await campaignSpamReviewKeyboard(
        review,
        translation ? null : (evidence.message?.text ?? `${first_name} ${last_name ?? ""}`),
        itemId
      )
      const card = campaignSpamReviewCard(review, { ...shown, chatInviteLink })
      const cardMessageId = await modules.get("tgLogger").actionRequired(card, keyboard, evidenceId)
      if (cardMessageId === null) {
        logger.error({ actorId: review.target.id }, "[CampaignSpam] Review could not be queued")
        return null
      }
      logger.info(
        { actorId: review.target.id, chatId: review.chat.id, reviewId: review.reviewId },
        "[CampaignSpam] Moderator review queued"
      )
      // The buttons append the decision to the card's text, which only Telegram would send along with a press.
      await modules.get("moderationItems").open(campaignReviewItem(itemId, review, shown), {
        messageId: cardMessageId,
        text: card.text,
        entities: card.entities,
      })
      return cardMessageId
    } catch (error) {
      reportDependencyError(error, "campaign review queue")
      return null
    }
  }

  /**
   * Reads what is already known about a member who joins. A join under a different name, or after a suspicious message,
   * must not loosen the hold of an undecided review nor replace its card: only a moderator can lower it.
   */
  private async inspectAdmission(
    mutations: CampaignActorMutations,
    chatId: number,
    actorId: number,
    state: CampaignPendingState
  ): Promise<CampaignAdmission> {
    const stored = await this.pendingMemberState(chatId, actorId)
    const hasReview = await mutations.hasCurrentReview(chatId)
    const admission = { state, stored, hasReview, earlierHold: null, hold: null }
    if (stored !== null && HOLD_STRICTNESS[stored] > HOLD_STRICTNESS[state])
      return { ...admission, earlierHold: stored }
    if (await hasOutgrownLow(mutations, chatId, state)) {
      // Without any card nobody could decide on the account: the join sends one, at the level of the message.
      if ((await mutations.openReview(chatId))?.cardMessageId === null) return { ...admission, state: "review" }
      await this.reputation.markPending(chatId, actorId, state)
      return { ...admission, earlierHold: state }
    }
    // The hold of an older version may still be in force: its marker says so to the first message.
    return state === "unrestricted" && stored === "first_post" ? { ...admission, state: stored } : admission
  }

  /** Sends the review of a join and makes it the current one. Without its card, an earlier review stays current. */
  private async queueJoinReview(
    ctx: C,
    review: CampaignSpamReview,
    matchingProfiles: number | undefined,
    hold: HoldOutcome | null,
    mutations: CampaignActorMutations
  ): Promise<boolean> {
    const joinedAt = Date.now()
    const previous = await mutations.openReview(review.chat.id)
    const suspicion = joinSuspicion(review.reasons)
    const isMessageStricter = previous?.suspicion === "high" || suspicion === "low"
    const cardMessageId = await this.queueReview(ctx, review, {
      joinedAt,
      matchingProfiles,
      suspicion: isMessageStricter ? (previous?.suspicion ?? suspicion) : suspicion,
      ...keptMute(hold),
      ...(hasMessageAttempts(previous)
        ? {
            attempts: previous.attempts,
            firstAttemptAt: previous.firstAttemptAt,
            isEarlierCardMissing: previous.cardMessageId === null,
          }
        : {}),
    })
    if (cardMessageId === null) return false
    // Decisions need this actor's lease, so nobody can act on the card before it becomes current.
    await mutations.markCurrentReview(review.chat.id, review.reviewId, {
      attempts: 0,
      firstAttemptAt: joinedAt,
      ...previous,
      cardMessageId,
    })
    if (previous?.cardMessageId)
      await modules.get("tgLogger").supersedeActionRequired(previous.cardMessageId, cardMessageId)
    return true
  }

  /**
   * Undoes a join whose review could not be opened, putting back what it found; the first message still gets the
   * first-post check. An undecided review keeps its hold instead, since its card can still lift it.
   */
  private async cancelAdmission(
    ctx: C,
    chatId: number,
    actorId: number,
    admission: CampaignAdmission,
    review: CampaignSpamReview | undefined,
    mutations: CampaignActorMutations
  ): Promise<void> {
    if (admission.hasReview) return
    try {
      await mutations.assertOwned()
      if (admission.hold) await undoHold(ctx.api, chatId, actorId, admission.hold)
      await mutations.assertOwned()
      await this.reputation.markPending(chatId, actorId, admission.stored ?? "unrestricted")
      if (review) await mutations.clearCurrentReview(chatId, review.reviewId)
    } catch (error) {
      reportDependencyError(error, "admission restoration")
    }
  }

  /** Classifies a message and enforces its decision. */
  private async handleMessage(ctx: MessageContext<C>) {
    if (
      ctx.chat.type === "private" ||
      ctx.from.id === ctx.me.id ||
      ctx.from.is_bot ||
      (await this.isMessageExempt(ctx))
    )
      return

    const signals = messageSignals(ctx.msg)
    const [reputation, pendingState] = await Promise.all([
      this.inspectAndRecordReputation(signals, ctx.from.id, ctx.chatId),
      this.pendingMemberState(ctx.chatId, ctx.from.id),
    ])
    const isNewMessage = ctx.update.message !== undefined
    const isFirstPost = pendingState !== null && isNewMessage
    const isNewMember = pendingState !== null || reputation.freshUser
    const [edit, autoReply] = await Promise.all([
      this.inspectEdit(ctx, signals, isNewMember),
      this.isAutoReplying(ctx, isNewMember),
    ])
    const classification = classifyCampaignMessage(signals, reputation, {
      firstPost: isFirstPost,
      editedIntoSpam: edit?.editedIntoSpam,
      autoReply,
      campaignProfile: isCampaignProfileName(ctx.from.first_name, ctx.from.last_name),
    })
    this.recordMessageTelemetry(ctx, signals, classification.decision, classification.reasons, reputation, isFirstPost)

    if (classification.decision !== "allow" || isFirstPost || isCampaignCandidate(signals)) {
      logger.info(
        {
          actorId: ctx.from.id,
          chatId: ctx.chatId,
          decision: classification.decision,
          reasons: classification.reasons,
          signatureHash: signals.signatureHash,
          entityTypes: signals.entityTypes,
          hasInlineKeyboard: signals.hasInlineKeyboard,
          viaBotIdHash: signals.viaBotIdHash,
          distinctAuthors: reputation.distinctAuthors,
          distinctChats: reputation.distinctChats,
          slowDistinctAuthors: reputation.slowDistinctAuthors,
          slowDistinctChats: reputation.slowDistinctChats,
        },
        "[CampaignSpam] Classified message"
      )
    }

    if (classification.decision === "allow") {
      if (shouldAutoReleasePendingMember(pendingState, isNewMessage)) await this.releasePendingMember(ctx)
      return
    }

    if (classification.decision === "quarantine") {
      await this.quarantine(ctx, ctx.chat, signals, reputation, classification.reasons, edit?.evidence)
      return
    }

    await this.enforceBanAll(ctx, signals, `Campaign spam: ${classification.reasons.join(", ")}`)
  }

  /** Mutes the sender, deletes the message, and asks moderators to decide on what it said. */
  private async quarantine(
    ctx: MessageContext<C>,
    chat: CampaignSpamReviewDraft["chat"],
    signals: CampaignMessageSignals,
    reputation: CampaignReputationSnapshot,
    reasons: CampaignSpamReason[],
    edit: MessageEditEvidence | undefined
  ): Promise<void> {
    const tgLogger = modules.get("tgLogger")
    const input = campaignMessageInput(ctx.msg)
    const review = createCampaignSpamReview({
      source: "message",
      target: ctx.from,
      chat,
      reasons,
      signals: isLearnableCampaignSignature(signals) ? { signatureHash: signals.signatureHash } : undefined,
    })

    const reason = `Campaign spam: ${reasons.join(", ")}`

    await this.enforce(ctx, "campaign quarantine", reason, async (mutations, handling) => {
      // Another chat may have confirmed the account while this message waited for its lease.
      if (await mutations.isDenied()) return this.deleteKeepingCopy(ctx, reason)
      const previous = await mutations.openReview(ctx.chatId)
      // The rounding is harmless here: a muted account sends nothing.
      const isSameAttempt = previous?.mutedAt !== undefined && writtenAt(ctx.msg) <= previous.mutedAt
      const attempts = (previous?.attempts ?? 0) + (isSameAttempt ? 0 : 1)
      const isRepeated = attempts > 1
      const firstAttemptAt = hasMessageAttempts(previous) ? previous.firstAttemptAt : Date.now()
      // A milder second message must not shorten the hold of an account already rated high.
      const suspicion =
        previous?.suspicion === "high" ? "high" : messageSuspicion(reasons, reputation.slowDistinctAuthors)
      // Reviews often outlast the first mute, so an account that comes back is held longer.
      const levelDuration = duration.zod.parse(
        campaignSpamConfig.quarantineDurations[suspicion][isRepeated ? "repeat" : "first"]
      )

      const state = await this.reputation.pendingState(ctx.chatId, ctx.from.id)

      // A deleted message can no longer be forwarded.
      const evidenceId = await tgLogger.preserveEvidence(ctx.msg)
      handling.evidenceId = evidenceId
      const isOnCard = isSameAttempt && suspicion === previous.suspicion && !previous.isCardMissing
      // Without its copy, or if it cannot be deleted, moderators need a card with its text and its link.
      if (isOnCard && evidenceId !== null && (await this.deleteMessage(ctx, reason))) return

      await mutations.assertOwned()
      const result = await Moderation.mute(
        ctx.from,
        chat,
        automaticModerator(ctx.me),
        levelDuration,
        [ctx.msg],
        reason,
        // Only the level counts for an account that the guard itself holds text-only.
        { isOwnHold: (limit) => isTextOnlyHold(limit, textOnlyHoldSeconds(state)) }
      )
      if (result.isErr()) {
        const { error } = result
        if (error.code === "ALREADY_BANNED")
          logger.info({ actorId: ctx.from.id, chatId: ctx.chatId }, "[CampaignSpam] Author is already banned")
        else logger.error({ error, actorId: ctx.from.id, chatId: ctx.chatId }, "[CampaignSpam] Quarantine failed")
        // The message is deleted before the mute, so this copy may be the only one left.
        if (evidenceId !== null && !error.messagesDeleted) await tgLogger.discardEvidence(evidenceId)
        return
      }

      handling.isDone = result.value.messagesDeleted

      // What was in force can make the mute last longer than its level, or stay instead of it.
      const [kept] = result.value.kept
      const mutedAt = Date.now()
      const muteEnd = kept ? (kept.until ?? undefined) : result.value.duration?.date
      logger.info(
        { actorId: ctx.from.id, chatId: ctx.chatId, suspicion, mutedUntil: muteEnd?.toISOString(), attempts },
        "[CampaignSpam] Message muted for review"
      )
      const cardMessageId = await this.queueReview(
        ctx,
        review,
        {
          message: {
            text: input.text,
            hiddenLinks: hiddenLinks(input),
            topics: signals.topics,
            sentAt: ctx.msg.date * 1000,
            undeletedUrl: result.value.messagesDeleted ? undefined : messageUrl(ctx.msg),
            edit,
          },
          suspicion,
          attempts,
          firstAttemptAt,
          mutedUntil: muteEnd,
          joinedAt: reputation.joinedAt,
          distinctAuthors: reputation.slowDistinctAuthors,
          distinctChats: reputation.slowDistinctChats,
        },
        evidenceId
      )
      if (cardMessageId === null) {
        // An earlier card, if any, stays the current one, so moderators can still decide on this account.
        // Without a card the copy is the only trace of a deleted message.
        if (evidenceId !== null && !result.value.messagesDeleted) {
          handling.evidenceId = null
          await tgLogger.discardEvidence(evidenceId)
        }
        // The mute is in force even without its card: a milder message must not replace it with a shorter one.
        const attempt = { attempts, firstAttemptAt, suspicion, mutedAt }
        if (previous) await mutations.updateOpenReview(ctx.chatId, { ...previous, ...attempt, isCardMissing: true })
        else await mutations.openReviewWithoutCard(ctx.chatId, attempt)
        return
      }
      // Decisions need this actor's lease, so nobody can act on the card before it becomes current.
      await mutations.markCurrentReview(ctx.chatId, review.reviewId, {
        cardMessageId,
        attempts,
        firstAttemptAt,
        suspicion,
        mutedAt,
      })
      if (previous?.cardMessageId) await tgLogger.supersedeActionRequired(previous.cardMessageId, cardMessageId)
    })
  }

  /**
   * Acts on the author of a message found suspicious, after any other operation on the same account. The message is only
   * deleted if a moderator released the account after it was written, or if the operation fails.
   */
  private async enforce(
    ctx: MessageContext<C>,
    operation: string,
    reason: string,
    action: (mutations: CampaignActorMutations, handling: MessageHandling) => Promise<void>
  ): Promise<void> {
    const handling: MessageHandling = { evidenceId: null, isDone: false }
    try {
      await this.reputation.runActorOperation(
        campaignActorFromUser(ctx.from),
        async (mutations) => {
          const releasedAt = await mutations.releasedAt()
          // Telegram's times have no finer order than the second: in the second of the release, the account gets the
          // benefit of the doubt. The message is deleted anyway, and the next one is enforced.
          if (releasedAt === null || writtenAt(ctx.msg) > releasedAt) await action(mutations, handling)
          else {
            logger.info(
              { actorId: ctx.from.id, chatId: ctx.chatId, operation },
              "[CampaignSpam] Author was released after writing; only deleting the message"
            )
            await this.deleteKeepingCopy(ctx, reason)
          }
          handling.isDone = true
        },
        { wait: true }
      )
    } catch (error) {
      reportOperationError(error, operation, ctx.from.id, ctx.chatId)
      if (!handling.isDone) await this.deleteKeepingCopy(ctx, reason, handling.evidenceId)
    }
  }

  /** Preserves evidence in the action-required topic before deleting a message that gets no card of its own. */
  private async deleteKeepingCopy(
    ctx: MessageContext<C>,
    reason: string,
    evidenceId: number | null = null
  ): Promise<void> {
    const tgLogger = modules.get("tgLogger")
    if (evidenceId === null && (await tgLogger.preserveEvidence(ctx.msg)) === null) {
      const input = campaignMessageInput(ctx.msg)
      await tgLogger.logUnforwardedEvidence(ctx.msg, reason, [input.text, ...hiddenLinks(input)].join("\n").trim())
    }
    if (!(await this.deleteMessage(ctx, reason))) await tgLogger.logUndeletedMessage(ctx.msg, reason)
  }

  private async deleteMessage(ctx: MessageContext<C>, reason: string): Promise<boolean> {
    const deleted = (await Moderation.deleteMessages([ctx.msg], ctx.me, reason)).isOk()
    logger.info(
      { actorId: ctx.from.id, chatId: ctx.chatId, deleted },
      "[CampaignSpam] Tried to delete a message without a card"
    )
    return deleted
  }

  /**
   * Ends the first-post check after an allowed message. It lifts the text-only hold of older versions, but no other
   * restriction. If that cannot be read, the marker stays for the next message.
   */
  private async releasePendingMember(ctx: MessageContext<C>): Promise<void> {
    try {
      await this.reputation.runActorOperation(
        campaignActorFromUser(ctx.from),
        async (mutations) => {
          await mutations.assertOwned()
          const currentState = await this.pendingMemberState(ctx.chatId, ctx.from.id)
          if (!shouldAutoReleasePendingMember(currentState, true)) return
          if (currentState === "first_post")
            await liftFirstPostHold(ctx.api, ctx.chatId, ctx.from.id, campaignSpamConfig.pendingMemberSeconds)
          await mutations.assertOwned()
          await this.reputation.clearPending(ctx.chatId, ctx.from.id)
          logger.info({ actorId: ctx.from.id, chatId: ctx.chatId }, "[CampaignSpam] First-post check passed")
        },
        { wait: true }
      )
    } catch (error) {
      reportOperationError(error, "first-post check completion", ctx.from.id, ctx.chatId)
    }
  }

  /** Serializes the local ban, confirmed evidence, and one network BanAll job. */
  private async enforceBanAll(ctx: MessageContext<C>, signals: CampaignMessageSignals, reason: string) {
    await this.enforce(ctx, "confirmed campaign enforcement", reason, async (mutations, handling) => {
      await mutations.assertOwned()
      const localBan = await Moderation.ban(ctx.from, ctx.chat, automaticModerator(ctx.me), null, [ctx.msg], reason)
      if (localBan.isErr()) {
        logger.error(
          { error: localBan.error, actorId: ctx.from.id, chatId: ctx.chatId },
          "[CampaignSpam] Local ban failed"
        )
        return
      }
      handling.isDone = localBan.value.messagesDeleted
      logger.info({ actorId: ctx.from.id, chatId: ctx.chatId }, "[CampaignSpam] Local ban applied")
      // A banned account that says "hi" must not teach the network that "hi" is spam.
      if (isLearnableCampaignSignature(signals)) await mutations.recordConfirmed(signals)
      else await mutations.recordDeniedActor()
      await this.reputation.clearPending(ctx.chatId, ctx.from.id).catch((error) => {
        reportDependencyError(error, "confirmed member pending-state cleanup")
      })

      const claim = await this.reputation.claimBanAllOperation(ctx.from.id)
      if (claim.status !== "claimed") {
        logger.info(
          { actorId: ctx.from.id, status: claim.status },
          "[CampaignSpam] BanAll already claimed or completed"
        )
        return
      }

      try {
        await Promise.all([mutations.assertOwned(), this.reputation.assertBanAllOperation(ctx.from.id, claim.token)])
        const result = await modules
          .get("tgLogger")
          .banAll(ctx.from, automaticModerator(ctx.me), "BAN", "campaign_automatic", reason, claim.idempotencyKey)
        await Promise.all([mutations.assertOwned(), this.reputation.assertBanAllOperation(ctx.from.id, claim.token)])
        if (result.started || result.alreadyBanned) {
          logger.info(
            { actorId: ctx.from.id },
            `[CampaignSpam] Network BanAll ${result.started ? "started" : "already in force"}`
          )
          const completed = await this.reputation.completeBanAllOperation(ctx.from.id, claim.token)
          if (!completed) logger.warn({ actorId: ctx.from.id }, "[CampaignSpam] BanAll lease expired")
          return
        }

        await this.reputation.releaseBanAllOperation(ctx.from.id, claim.token)
        logger.error({ actorId: ctx.from.id }, "[CampaignSpam] BanAll could not start")
      } catch (error) {
        await this.reputation.releaseBanAllOperation(ctx.from.id, claim.token).catch(() => {})
        reportDependencyError(error, "BanAll start")
      }
    })
  }

  /** Records direct joins, so waiting does not bypass the first-post check, and holds suspicious profiles. */
  private async handleMemberUpdate(ctx: Filter<C, "chat_member">) {
    const { old_chat_member: oldMember, new_chat_member: newMember } = ctx.chatMember
    if (ctx.chat.type === "private" || oldMember.status !== "left" || newMember.status !== "member") return
    try {
      await this.reputation.recordJoin(newMember.user.id)
    } catch (error) {
      reportDependencyError(error, "member join recording")
    }

    if (newMember.user.is_bot) return

    if (ctx.chatMember.via_join_request) {
      try {
        const replayed = await this.reputation.runActorOperation(
          campaignActorFromUser(newMember.user),
          async (mutations) => {
            const existingState = await this.pendingMemberState(ctx.chat.id, newMember.user.id)
            if (existingState === null) return false
            await mutations.assertOwned()
            if (!(await hasOutgrownLow(mutations, ctx.chat.id, existingState)))
              await applyPendingHold(ctx.api, ctx.chat.id, newMember.user.id, existingState)
            await mutations.assertOwned()
            return true
          },
          { wait: true }
        )
        if (replayed) {
          ctx.point.tag("campaign_spam_member_join_outcome", "join_request_replay")
          return
        }
      } catch (error) {
        ctx.point.tag("campaign_spam_member_join_outcome", "restriction_replay_failed")
        reportOperationError(error, "join-request restriction replay", newMember.user.id, ctx.chat.id)
        return
      }
    }

    const exempt = await this.isJoinExempt(newMember.user.id)
    if (exempt === null || exempt) return
    const { chat } = ctx

    try {
      await this.reputation.runActorOperation(
        campaignActorFromUser(newMember.user),
        async (mutations) => {
          // Read after the wait: the decision in progress may have released or confirmed the account.
          const joinReputation = await this.reputation
            .inspectJoin(campaignActorFromUser(newMember.user))
            .catch((error) => {
              reportDependencyError(error, "direct-join profile inspection")
              return null
            })
          const reviewReason = joinReputation ? classifyCampaignJoin(joinReputation).reviewReason : undefined
          const review = reviewReason
            ? createCampaignSpamReview({
                source: "member_join",
                target: newMember.user,
                chat,
                reasons: [reviewReason],
              })
            : undefined
          const pendingState = pendingStateFor(review)
          const admission = await this.inspectAdmission(mutations, ctx.chat.id, newMember.user.id, pendingState)
          const { earlierHold, state } = admission
          if (earlierHold) {
            if (!(await hasOutgrownLow(mutations, ctx.chat.id, earlierHold)))
              await applyPendingHold(ctx.api, ctx.chat.id, newMember.user.id, earlierHold)
            ctx.point.tag("campaign_spam_member_join_outcome", "earlier_review_kept")
            return
          }
          try {
            await mutations.assertOwned()
            await this.reputation.markPending(ctx.chat.id, newMember.user.id, state)
            await mutations.assertOwned()
            admission.hold = await applyPendingHold(ctx.api, ctx.chat.id, newMember.user.id, state)
            await mutations.assertOwned()
            ctx.point.tag("campaign_spam_member_join_outcome", review ? "restricted" : "unrestricted")
            logger.info(
              { actorId: newMember.user.id, chatId: ctx.chat.id, pendingState: state },
              "[CampaignSpam] Direct join recorded"
            )

            if (
              review &&
              !(await this.queueJoinReview(ctx, review, joinReputation?.profileAuthors, admission.hold, mutations))
            ) {
              ctx.point.tag("campaign_spam_member_join_outcome", "review_delivery_fallback")
              await this.cancelAdmission(ctx, ctx.chat.id, newMember.user.id, admission, undefined, mutations)
            }
          } catch (error) {
            await this.cancelAdmission(ctx, ctx.chat.id, newMember.user.id, admission, review, mutations)
            throw error
          }
        },
        { wait: true }
      )
    } catch (error) {
      const isBusy = error instanceof CampaignActorOperationBusyError
      ctx.point.tag("campaign_spam_member_join_outcome", isBusy ? "concurrent_operation" : "dependency_fallback")
      reportOperationError(error, "direct-join admission state", newMember.user.id, ctx.chat.id)
    }
  }

  /** Applies exact-ID and profile reputation to a join request. */
  private async handleJoinRequest(ctx: Filter<C, "chat_join_request">) {
    const user = ctx.chatJoinRequest.from
    let joinReputation: CampaignJoinReputation = {
      deniedUser: false,
      confirmedProfile: false,
      profileAuthors: 0,
      riskyProfile: false,
    }
    const [historicalBanAll, storedJoinReputation] = await Promise.all([
      this.wasBanAllTarget(user.id),
      this.reputation.inspectJoin(campaignActorFromUser(user)).catch((error) => {
        reportDependencyError(error, "join request inspection")
        return null
      }),
    ])
    if (storedJoinReputation) joinReputation = storedJoinReputation
    if (historicalBanAll) {
      joinReputation.deniedUser = true
      try {
        await this.reputation.recordDeniedUser(user.id)
      } catch (error) {
        reportDependencyError(error, "historical BanAll recording")
      }
    }

    const joinClassification = classifyCampaignJoin(joinReputation)
    const shouldDecline = joinClassification.decision === "decline"
    ctx.point
      .tag("campaign_spam_model", CAMPAIGN_SPAM_MODEL_VERSION)
      .tag("campaign_spam_join_recommendation", shouldDecline ? "decline" : "restrict")
      .booleanField("campaign_spam_risky_profile", joinReputation.riskyProfile)
      .intField("campaign_spam_profile_authors", joinReputation.profileAuthors)

    logger.info(
      {
        actorId: user.id,
        chatId: ctx.chat.id,
        shouldDecline,
        deniedUser: joinReputation.deniedUser,
        confirmedProfile: joinReputation.confirmedProfile,
        riskyProfile: joinReputation.riskyProfile,
        historicalBanAll,
        profileAuthors: joinReputation.profileAuthors,
      },
      "[CampaignSpam] Inspected join request"
    )

    const exempt = await this.isJoinExempt(user.id)
    if (exempt === null || exempt) {
      await ctx.api.approveChatJoinRequest(ctx.chat.id, user.id)
      logger.info({ actorId: user.id, chatId: ctx.chat.id, exempt }, "[CampaignSpam] Join approved without restriction")
      ctx.point.tag("campaign_spam_join_outcome", exempt ? "approved_exempt" : "approved_dependency_fallback")
      return
    }

    if (shouldDecline) return this.declineJoinRequest(ctx)

    const review = joinClassification.reviewReason
      ? createCampaignSpamReview({
          source: "join_request",
          target: user,
          chat: ctx.chat,
          reasons: [joinClassification.reviewReason],
        })
      : undefined
    const pendingState = pendingStateFor(review)
    let approved = false
    let isDenied = false

    try {
      await this.reputation.runActorOperation(
        campaignActorFromUser(user),
        async (mutations) => {
          // The operation in progress may have confirmed the account.
          isDenied = await mutations.isDenied()
          if (isDenied) return
          const admission = await this.inspectAdmission(mutations, ctx.chat.id, user.id, pendingState)
          const { state } = admission
          if (admission.earlierHold) {
            await this.reputation.recordJoin(user.id)
            await mutations.assertOwned()
            // Telegram keeps the restriction of an account that left; if it was gone, the member update restores it.
            await ctx.api.approveChatJoinRequest(ctx.chat.id, user.id)
            approved = true
            ctx.point.tag("campaign_spam_join_outcome", "approved_earlier_review_kept")
            return
          }
          try {
            await mutations.assertOwned()
            await this.reputation.recordJoin(user.id)
            await this.reputation.markPending(ctx.chat.id, user.id, state)
            await mutations.assertOwned()
            await ctx.api.approveChatJoinRequest(ctx.chat.id, user.id)
            approved = true
            await mutations.assertOwned()
            admission.hold = await applyPendingHold(ctx.api, ctx.chat.id, user.id, state)
            await mutations.assertOwned()
            ctx.point.tag("campaign_spam_join_outcome", review ? "approved_restricted" : "approved")
            logger.info({ actorId: user.id, chatId: ctx.chat.id, pendingState: state }, "[CampaignSpam] Join approved")

            if (
              review &&
              !(await this.queueJoinReview(ctx, review, joinReputation.profileAuthors, admission.hold, mutations))
            ) {
              ctx.point.tag("campaign_spam_join_outcome", "review_delivery_fallback")
              await this.cancelAdmission(ctx, ctx.chat.id, user.id, admission, undefined, mutations)
            }
          } catch (error) {
            if (approved) await this.cancelAdmission(ctx, ctx.chat.id, user.id, admission, review, mutations)
            else {
              await mutations.assertOwned()
              if (admission.stored) await this.reputation.markPending(ctx.chat.id, user.id, admission.stored)
              else await this.reputation.clearPending(ctx.chat.id, user.id)
            }
            throw error
          }
        },
        { wait: true }
      )
    } catch (error) {
      if (isDenied) {
        reportOperationError(error, "join admission state", user.id, ctx.chat.id)
        return this.declineJoinRequest(ctx)
      }
      if (!approved) {
        try {
          await ctx.api.approveChatJoinRequest(ctx.chat.id, user.id)
          approved = true
        } catch (approvalError) {
          reportDependencyError(approvalError, "join-request fallback approval")
        }
      }
      const outcome = approved
        ? error instanceof CampaignActorOperationBusyError
          ? "approved_concurrent_operation"
          : "approved_dependency_fallback"
        : "approval_failed"
      ctx.point.tag("campaign_spam_join_outcome", outcome)
      logger.warn({ actorId: user.id, chatId: ctx.chat.id, outcome }, "[CampaignSpam] Join admission fallback")
      reportOperationError(error, "join admission state", user.id, ctx.chat.id)
      return
    }
    if (isDenied) await this.declineJoinRequest(ctx)
  }

  private async declineJoinRequest(ctx: Filter<C, "chat_join_request">): Promise<void> {
    const actorId = ctx.chatJoinRequest.from.id
    await ctx.api.declineChatJoinRequest(ctx.chat.id, actorId)
    ctx.point.tag("campaign_spam_join_outcome", "declined")
    logger.info({ actorId, chatId: ctx.chat.id }, "[CampaignSpam] Join request declined")
  }
}
