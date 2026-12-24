import type { Api, Filter } from "grammy"
import type { ChatPermissions, Message } from "grammy/types"
import { hasPermission, PERMISSION, resolveOne } from "@/access"
import { serviceBackend } from "@/backend"
import { newKeyboardId } from "@/lib/menu"
import { logger } from "@/logger"
import { modules } from "@/modules"
import { automaticModerator, Moderation } from "@/modules/moderation"
import { measureForkDuration, type TelemetryContextFlavor, TrackedMiddleware } from "@/modules/telemetry"
import { RestrictPermissions, stripChatId } from "@/utils/chat"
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

const TEXT_ONLY_PERMISSIONS = {
  can_send_messages: true,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
} satisfies ChatPermissions
const REVIEW_PERMISSIONS = {
  ...TEXT_ONLY_PERMISSIONS,
  can_send_messages: false,
} satisfies ChatPermissions

/** A shared name proves too little to silence anyone: those accounts may write text, checked until the decision. */
function pendingStateFor(review: CampaignSpamReview | undefined): CampaignPendingState {
  if (!review) return "first_post"
  return joinSuspicion(review.reasons) === "low" ? "supervised" : "review"
}

/** Restricts an account under review. Ordinary new members keep the permissions of the group. */
async function applyPendingHold(api: Api, chatId: number, userId: number, state: CampaignPendingState): Promise<void> {
  if (state === "first_post") return
  await api.restrictChatMember(chatId, userId, state === "review" ? REVIEW_PERMISSIONS : TEXT_ONLY_PERMISSIONS, {
    // The hold lasts as long as its Redis state, so moderators can always lift it.
    until_date: Math.floor(Date.now() / 1000) + CAMPAIGN_REVIEW_RETENTION_SECONDS,
    use_independent_chat_permissions: true,
  })
}

/** Tells a review of messages from one opened by a join, which has no attempts yet. */
function hasMessageAttempts(review: CampaignOpenReview | null): review is CampaignOpenReview {
  return review !== null && review.attempts > 0
}

/** From the loosest hold to the strictest. */
const HOLD_STRICTNESS: Record<CampaignPendingState, number> = { first_post: 0, supervised: 1, review: 2 }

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
      const chatInviteLink = await ctx.api
        .getChat(review.chat.id)
        .then((chat) => chat.invite_link)
        .catch(() => undefined)
      const { first_name, last_name } = review.target
      const itemId = newKeyboardId()
      const keyboard = await campaignSpamReviewKeyboard(
        review,
        evidence.message?.text ?? `${first_name} ${last_name ?? ""}`,
        itemId
      )
      const card = campaignSpamReviewCard(review, { ...evidence, chatInviteLink })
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
      await modules.get("moderationItems").open(campaignReviewItem(itemId, review, evidence), {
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
   * The hold of an undecided review that this join, under a different name or after a suspicious message, would loosen.
   * That review then stays as it is, with its card: only a moderator can lower it.
   */
  private async stricterHold(
    mutations: CampaignActorMutations,
    chatId: number,
    actorId: number,
    state: CampaignPendingState
  ): Promise<CampaignPendingState | null> {
    const stored = await this.pendingMemberState(chatId, actorId)
    if (stored !== null && HOLD_STRICTNESS[stored] > HOLD_STRICTNESS[state]) return stored
    if (!(await hasOutgrownLow(mutations, chatId, state))) return null
    await this.reputation.markPending(chatId, actorId, state)
    return state
  }

  /**
   * Sends the review of a join and makes it the current one. Returns false when moderators have no card to decide on:
   * if only the new one fails, an earlier one stays current.
   */
  private async queueJoinReview(
    ctx: C,
    review: CampaignSpamReview,
    matchingProfiles: number | undefined,
    mutations: CampaignActorMutations
  ): Promise<boolean> {
    const joinedAt = Date.now()
    const previous = await mutations.openReview(review.chat.id)
    const cardMessageId = await this.queueReview(ctx, review, {
      joinedAt,
      matchingProfiles,
      suspicion: previous?.suspicion === "high" ? "high" : joinSuspicion(review.reasons),
      ...(hasMessageAttempts(previous) ? { attempts: previous.attempts, firstAttemptAt: previous.firstAttemptAt } : {}),
    })
    if (cardMessageId === null) return previous !== null
    // Decisions need this actor's lease, so nobody can act on the card before it becomes current.
    await mutations.markCurrentReview(review.chat.id, review.reviewId, {
      attempts: 0,
      firstAttemptAt: joinedAt,
      ...previous,
      cardMessageId,
    })
    if (previous) await modules.get("tgLogger").supersedeActionRequired(previous.cardMessageId, cardMessageId)
    return true
  }

  /** Lifts the hold when no moderator review was delivered; the first message still gets the first-post check. */
  private async downgradeUndeliveredReview(
    ctx: C,
    chatId: number,
    actorId: number,
    outcomeTag: string,
    assertOwned: () => Promise<void>
  ): Promise<void> {
    try {
      await assertOwned()
      await ctx.api.restrictChatMember(chatId, actorId, RestrictPermissions.unmute)
      await assertOwned()
      await this.reputation.markPending(chatId, actorId, "first_post")
      ctx.point.tag(outcomeTag, "first_post_review_delivery_fallback")
    } catch (error) {
      await this.restorePendingAdmission(ctx, chatId, actorId, assertOwned)
      ctx.point.tag(outcomeTag, "unrestricted_review_delivery_fallback")
      reportDependencyError(error, "undelivered review downgrade")
    }
  }

  /** Restores a failed hold only while its actor workflow still owns the lease. */
  private async restorePendingAdmission(
    ctx: C,
    chatId: number,
    actorId: number,
    assertOwned: () => Promise<void>
  ): Promise<boolean> {
    try {
      await assertOwned()
      await ctx.api.restrictChatMember(chatId, actorId, RestrictPermissions.unmute)
      await assertOwned()
    } catch (error) {
      reportDependencyError(error, "admission permission restoration")
      return false
    }
    try {
      await this.reputation.clearPending(chatId, actorId)
      return true
    } catch (error) {
      reportDependencyError(error, "admission state cleanup")
      return false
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

    try {
      await this.reputation.runActorOperation(campaignActorFromUser(ctx.from), async (mutations) => {
        const previous = await mutations.openReview(ctx.chatId)
        const isRepeated = hasMessageAttempts(previous)
        const attempts = (previous?.attempts ?? 0) + 1
        const firstAttemptAt = isRepeated ? previous.firstAttemptAt : Date.now()
        // A milder second message must not shorten the hold of an account already rated high.
        const suspicion =
          previous?.suspicion === "high" ? "high" : messageSuspicion(reasons, reputation.slowDistinctAuthors)
        // Reviews often outlast the first mute, so an account that comes back is held longer.
        const muteDuration = duration.zod.parse(
          campaignSpamConfig.quarantineDurations[suspicion][isRepeated ? "repeat" : "first"]
        )

        // The mute below deletes the message, and a deleted message can no longer be forwarded.
        const evidenceId = await tgLogger.preserveEvidence(ctx.msg)
        await mutations.assertOwned()
        const result = await Moderation.mute(
          ctx.from,
          chat,
          automaticModerator(ctx.me),
          muteDuration,
          [ctx.msg],
          `Campaign spam: ${reasons.join(", ")}`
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

        logger.info(
          { actorId: ctx.from.id, chatId: ctx.chatId, suspicion, duration: muteDuration.raw, attempts },
          "[CampaignSpam] Message muted for review"
        )
        const cardMessageId = await this.queueReview(
          ctx,
          review,
          {
            message: {
              text: input.text,
              hiddenLinks: [...(input.linkUrls ?? []), ...(input.buttonUrls ?? [])].filter(
                (url) => !input.text.includes(url)
              ),
              topics: signals.topics,
              sentAt: ctx.msg.date * 1000,
              undeletedUrl: result.value.messagesDeleted
                ? undefined
                : `https://t.me/c/${stripChatId(ctx.chatId)}/${ctx.msg.message_id}`,
              edit,
            },
            suspicion,
            attempts,
            firstAttemptAt,
            mutedUntil: muteDuration.date,
            joinedAt: reputation.joinedAt,
            distinctAuthors: reputation.slowDistinctAuthors,
            distinctChats: reputation.slowDistinctChats,
          },
          evidenceId
        )
        if (cardMessageId === null) {
          // An earlier card, if any, stays the current one, so moderators can still decide on this account.
          // Without a card the copy is the only trace of a deleted message.
          if (evidenceId !== null && !result.value.messagesDeleted) await tgLogger.discardEvidence(evidenceId)
          // The mute is in force even without its card: a milder message must not replace it with a shorter one.
          if (previous)
            await mutations.updateOpenReview(ctx.chatId, { ...previous, attempts, firstAttemptAt, suspicion })
          return
        }
        // Decisions need this actor's lease, so nobody can act on the card before it becomes current.
        await mutations.markCurrentReview(ctx.chatId, review.reviewId, {
          cardMessageId,
          attempts,
          firstAttemptAt,
          suspicion,
        })
        if (previous) await tgLogger.supersedeActionRequired(previous.cardMessageId, cardMessageId)
      })
    } catch (error) {
      reportDependencyError(error, "campaign quarantine")
    }
  }

  /** Ends the first-post check after an allowed message, lifting the text-only hold that older versions applied. */
  private async releasePendingMember(ctx: MessageContext<C>): Promise<void> {
    try {
      await this.reputation.runActorOperation(campaignActorFromUser(ctx.from), async (mutations) => {
        await mutations.assertOwned()
        const currentState = await this.pendingMemberState(ctx.chatId, ctx.from.id)
        if (!shouldAutoReleasePendingMember(currentState, true)) return
        await ctx.api.restrictChatMember(ctx.chatId, ctx.from.id, RestrictPermissions.unmute)
        await mutations.assertOwned()
        await this.reputation.clearPending(ctx.chatId, ctx.from.id)
        logger.info({ actorId: ctx.from.id, chatId: ctx.chatId }, "[CampaignSpam] First-post check passed")
      })
    } catch (error) {
      reportDependencyError(error, "first-post check completion")
    }
  }

  /** Serializes the local ban, confirmed evidence, and one network BanAll job. */
  private async enforceBanAll(ctx: MessageContext<C>, signals: CampaignMessageSignals, reason: string) {
    const actor = campaignActorFromUser(ctx.from)
    try {
      await this.reputation.runActorOperation(actor, async (mutations) => {
        await mutations.assertOwned()
        const localBan = await Moderation.ban(ctx.from, ctx.chat, automaticModerator(ctx.me), null, [ctx.msg], reason)
        if (localBan.isErr()) {
          logger.error(
            { error: localBan.error, actorId: ctx.from.id, chatId: ctx.chatId },
            "[CampaignSpam] Local ban failed"
          )
          return
        }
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
    } catch (error) {
      reportDependencyError(error, "confirmed campaign enforcement")
    }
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
          }
        )
        if (replayed) {
          ctx.point.tag("campaign_spam_member_join_outcome", "join_request_replay")
          return
        }
      } catch (error) {
        ctx.point.tag("campaign_spam_member_join_outcome", "restriction_replay_failed")
        reportDependencyError(error, "join-request restriction replay")
        return
      }
    }

    const exempt = await this.isJoinExempt(newMember.user.id)
    if (exempt === null || exempt) return

    const joinReputation = await this.reputation.inspectJoin(campaignActorFromUser(newMember.user)).catch((error) => {
      reportDependencyError(error, "direct-join profile inspection")
      return null
    })
    const reviewReason = joinReputation ? classifyCampaignJoin(joinReputation).reviewReason : undefined
    const review = reviewReason
      ? createCampaignSpamReview({
          source: "member_join",
          target: newMember.user,
          chat: ctx.chat,
          reasons: [reviewReason],
        })
      : undefined
    const pendingState = pendingStateFor(review)

    try {
      await this.reputation.runActorOperation(campaignActorFromUser(newMember.user), async (mutations) => {
        const earlierHold = await this.stricterHold(mutations, ctx.chat.id, newMember.user.id, pendingState)
        if (earlierHold) {
          if (!(await hasOutgrownLow(mutations, ctx.chat.id, earlierHold)))
            await applyPendingHold(ctx.api, ctx.chat.id, newMember.user.id, earlierHold)
          ctx.point.tag("campaign_spam_member_join_outcome", "earlier_review_kept")
          return
        }
        try {
          await mutations.assertOwned()
          await this.reputation.markPending(ctx.chat.id, newMember.user.id, pendingState)
          await mutations.assertOwned()
          await applyPendingHold(ctx.api, ctx.chat.id, newMember.user.id, pendingState)
          await mutations.assertOwned()
          ctx.point.tag("campaign_spam_member_join_outcome", review ? "restricted" : "unrestricted")
          logger.info(
            { actorId: newMember.user.id, chatId: ctx.chat.id, pendingState },
            "[CampaignSpam] Direct join recorded"
          )

          if (review && !(await this.queueJoinReview(ctx, review, joinReputation?.profileAuthors, mutations))) {
            await this.downgradeUndeliveredReview(
              ctx,
              ctx.chat.id,
              newMember.user.id,
              "campaign_spam_member_join_outcome",
              mutations.assertOwned
            )
          }
        } catch (error) {
          const restored = await this.restorePendingAdmission(
            ctx,
            ctx.chat.id,
            newMember.user.id,
            mutations.assertOwned
          )
          if (restored && review) await mutations.clearCurrentReview(ctx.chat.id, review.reviewId)
          throw error
        }
      })
    } catch (error) {
      if (error instanceof CampaignActorOperationBusyError) {
        ctx.point.tag("campaign_spam_member_join_outcome", "concurrent_operation")
        return
      }
      ctx.point.tag("campaign_spam_member_join_outcome", "dependency_fallback")
      reportDependencyError(error, "direct-join admission state")
      return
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

    if (shouldDecline) {
      await ctx.api.declineChatJoinRequest(ctx.chat.id, user.id)
      ctx.point.tag("campaign_spam_join_outcome", "declined")
      logger.info({ actorId: user.id, chatId: ctx.chat.id }, "[CampaignSpam] Join request declined")
      return
    }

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

    try {
      await this.reputation.runActorOperation(campaignActorFromUser(user), async (mutations) => {
        if (await this.stricterHold(mutations, ctx.chat.id, user.id, pendingState)) {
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
          await this.reputation.markPending(ctx.chat.id, user.id, pendingState)
          await mutations.assertOwned()
          await ctx.api.approveChatJoinRequest(ctx.chat.id, user.id)
          approved = true
          await mutations.assertOwned()
          await applyPendingHold(ctx.api, ctx.chat.id, user.id, pendingState)
          await mutations.assertOwned()
          ctx.point.tag("campaign_spam_join_outcome", review ? "approved_restricted" : "approved")
          logger.info({ actorId: user.id, chatId: ctx.chat.id, pendingState }, "[CampaignSpam] Join approved")

          if (review && !(await this.queueJoinReview(ctx, review, joinReputation.profileAuthors, mutations))) {
            await this.downgradeUndeliveredReview(
              ctx,
              ctx.chat.id,
              user.id,
              "campaign_spam_join_outcome",
              mutations.assertOwned
            )
          }
        } catch (error) {
          if (approved) {
            const restored = await this.restorePendingAdmission(ctx, ctx.chat.id, user.id, mutations.assertOwned)
            if (restored && review) await mutations.clearCurrentReview(ctx.chat.id, review.reviewId)
          } else {
            await mutations.assertOwned()
            await this.reputation.clearPending(ctx.chat.id, user.id)
            if (review) await mutations.clearCurrentReview(ctx.chat.id, review.reviewId)
          }
          throw error
        }
      })
    } catch (error) {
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
      reportDependencyError(error, "join admission state")
      return
    }
  }
}
