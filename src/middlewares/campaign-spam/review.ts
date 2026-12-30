import { authorizeAction, type Decision, PERMISSION } from "@/access"
import { type CallbackCtx, MenuGenerator } from "@/lib/menu"
import { logger } from "@/logger"
import { modules } from "@/modules"
import { Moderation, moderatorFor } from "@/modules/moderation"
import type { Moderator } from "@/modules/moderation/types"
import type { ItemChange } from "@/modules/moderation-items"
import { ITEM_MENU } from "@/modules/moderation-items/contract"
import type { Context } from "@/utils/types"
import { CAMPAIGN_REVIEW_RETENTION_SECONDS, CampaignActorOperationBusyError, campaignActorFromUser } from "./reputation"
import { campaignTranslationUrl, resolvedCampaignReviewCard } from "./review-card"
import { type CampaignSpamReview, openCampaignSpamReview, sealCampaignSpamReview } from "./review-payload"
import { campaignSpamConfig } from "./runtime-config"
import { campaignSpamReputation } from "./service"

export type { CampaignSpamReview, CampaignSpamReviewDraft } from "./review-payload"

type ReviewAccess = { review: CampaignSpamReview; moderator: Moderator } | { feedback: string }

/**
 * Authorizes a reviewer (`tg:moderate:global`, RFC v3 §10.2) before validating and opening
 * sensitive callback state.
 */
async function authorizeAndOpenReview(
  ctx: CallbackCtx<Context>,
  payload: string,
  button: "confirm" | "release"
): Promise<ReviewAccess> {
  const userId = ctx.from.id
  let decision: Decision
  try {
    decision = await authorizeAction({
      check: `campaign_review:${button}`,
      actorId: userId,
      backend: ctx.backend,
      required: [PERMISSION.moderateGlobal],
    })
    if (!decision.allowed) return { feedback: "You are not authorized for this action" }
  } catch (error) {
    logger.error({ error, userId }, "[CampaignSpam] Failed to authorize campaign reviewer")
    return { feedback: "Reviewer authorization is temporarily unavailable" }
  }

  try {
    return {
      review: openCampaignSpamReview(payload, campaignSpamConfig.fingerprintSecret),
      moderator: moderatorFor(ctx.from, decision),
    }
  } catch (error) {
    logger.error({ error, userId }, "[CampaignSpam] Failed to open campaign review")
    return { feedback: "This review is invalid or no longer available" }
  }
}

/** Records the decision on the card, or at least removes its buttons when the text cannot be edited. */
async function resolveReviewCard(ctx: CallbackCtx<Context>, action: string): Promise<void> {
  const card = ctx.callbackQuery.message
  if (card && "text" in card && card.text) {
    const resolved = resolvedCampaignReviewCard(
      { text: card.text, entities: card.entities },
      { action, moderator: ctx.from, date: new Date() }
    )
    try {
      await ctx.editMessageText(resolved.text, {
        entities: resolved.entities,
        parse_mode: undefined, // the entities already carry the formatting: opt out of the default MarkdownV2
        reply_markup: undefined,
        link_preview_options: { is_disabled: true },
      })
      return
    } catch (error) {
      logger.warn({ error }, "[CampaignSpam] Failed to record the decision on the review card")
    }
  }
  await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {})
}

const ACCOUNT_BUSY = "The bot is still working on this account: try again in a few seconds"

const ALREADY_DECIDED = {
  deleteData: true,
  feedback: "This review was already decided",
  outcome: { outcome: "handled" },
} as const

/**
 * The member under review, so that a review never overlaps with another action on the same user. A review that cannot
 * be opened has no target: its button reports that, after authorizing the reviewer.
 */
function reviewTargetId(payload: string): number | null {
  try {
    return openCampaignSpamReview(payload, campaignSpamConfig.fingerprintSecret).target.id
  } catch {
    return null
  }
}

const campaignSpamReviewMenu = MenuGenerator.getInstance<Context>().create<string, ItemChange>(
  ITEM_MENU.campaign_review,
  reviewTargetId,
  [
    [
      {
        id: "confirm",
        text: "🚨 Confirm BanAll",
        cb: async ({ data: payload, ctx }) => {
          const access = await authorizeAndOpenReview(ctx, payload, "confirm")
          if (!("review" in access)) return access
          const data = access.review

          let reviewToken: string
          try {
            const claim = await campaignSpamReputation.claimReviewOperation(data.reviewId)
            if (claim.status === "completed") {
              return ALREADY_DECIDED
            }
            if (claim.status === "busy") return { feedback: "This review is being processed" }
            reviewToken = claim.token
          } catch (error) {
            logger.error({ error, actorId: data.target.id }, "[CampaignSpam] Failed to claim review decision")
            return { feedback: "Review state is temporarily unavailable" }
          }

          let outcome: { completed: boolean; feedback: string; superseded?: boolean }
          const actor = campaignActorFromUser(data.target)
          try {
            await campaignSpamReputation.assertReviewOperation(data.reviewId, reviewToken)
            outcome = await campaignSpamReputation.runActorOperation(actor, async (mutations) => {
              await Promise.all([
                mutations.assertOwned(),
                campaignSpamReputation.assertReviewOperation(data.reviewId, reviewToken),
              ])
              if (!(await mutations.isCurrentReview(data.chat.id, data.reviewId))) {
                return { completed: true, feedback: "A newer review superseded this item", superseded: true }
              }
              const localBan = await Moderation.ban(
                data.target,
                data.chat,
                access.moderator,
                null,
                undefined,
                "Campaign spam confirmed by moderator",
                { notifyInChat: false }
              )
              if (localBan.isErr()) return { completed: false, feedback: localBan.error.strError }

              await Promise.all([
                mutations.assertOwned(),
                campaignSpamReputation.assertReviewOperation(data.reviewId, reviewToken),
              ])

              if (data.signals) {
                await mutations.recordConfirmed(data.signals)
              } else {
                await mutations.recordDeniedActor()
              }
              await campaignSpamReputation.clearPending(data.chat.id, data.target.id).catch((error) => {
                logger.error(
                  { error, actorId: data.target.id },
                  "[CampaignSpam] Failed to clear confirmed member state"
                )
              })

              const claim = await campaignSpamReputation.claimBanAllOperation(data.target.id)
              if (claim.status === "busy") {
                return { completed: false, feedback: "BanAll is being processed; retry shortly" }
              }
              if (claim.status === "completed") {
                await mutations.clearCurrentReview(data.chat.id, data.reviewId)
                return { completed: true, feedback: "BanAll was already completed" }
              }

              try {
                await Promise.all([
                  mutations.assertOwned(),
                  campaignSpamReputation.assertReviewOperation(data.reviewId, reviewToken),
                  campaignSpamReputation.assertBanAllOperation(data.target.id, claim.token),
                ])
                const result = await modules
                  .get("tgLogger")
                  .banAll(
                    data.target,
                    access.moderator,
                    "BAN",
                    "campaign_review",
                    "Campaign spam confirmed by moderator",
                    claim.idempotencyKey
                  )
                await Promise.all([
                  mutations.assertOwned(),
                  campaignSpamReputation.assertReviewOperation(data.reviewId, reviewToken),
                  campaignSpamReputation.assertBanAllOperation(data.target.id, claim.token),
                ])
                if (!result.started && !result.alreadyBanned) {
                  await campaignSpamReputation.releaseBanAllOperation(data.target.id, claim.token)
                  return { completed: false, feedback: result.message }
                }

                const recorded = await campaignSpamReputation.completeBanAllOperation(data.target.id, claim.token)
                if (!recorded) logger.warn({ actorId: data.target.id }, "[CampaignSpam] BanAll lease expired")
                await mutations.clearCurrentReview(data.chat.id, data.reviewId)
                return { completed: true, feedback: result.started ? "BanAll started" : "BanAll was already in force" }
              } catch (error) {
                await campaignSpamReputation.releaseBanAllOperation(data.target.id, claim.token).catch(() => {})
                throw error
              }
            })
          } catch (error) {
            await campaignSpamReputation.releaseReviewOperation(data.reviewId, reviewToken).catch(() => {})
            if (error instanceof CampaignActorOperationBusyError) return { feedback: ACCOUNT_BUSY }
            logger.error({ error, actorId: data.target.id }, "[CampaignSpam] Moderator confirmation failed")
            return { feedback: "BanAll is temporarily unavailable" }
          }

          if (!outcome.completed) {
            await campaignSpamReputation.releaseReviewOperation(data.reviewId, reviewToken).catch(() => {})
            return { feedback: outcome.feedback }
          }

          try {
            await campaignSpamReputation.assertReviewOperation(data.reviewId, reviewToken)
          } catch (error) {
            logger.error({ error, actorId: data.target.id }, "[CampaignSpam] Lost review ownership after BanAll")
            await campaignSpamReputation.releaseReviewOperation(data.reviewId, reviewToken).catch(() => {})
            return { feedback: "BanAll started; retry to finalize this review" }
          }
          const reviewRecorded = await campaignSpamReputation
            .completeReviewOperation(data.reviewId, reviewToken)
            .catch((error) => {
              logger.error({ error, actorId: data.target.id }, "[CampaignSpam] Failed to complete review state")
              return false
            })
          if (!reviewRecorded) {
            logger.warn({ actorId: data.target.id }, "[CampaignSpam] Review lease expired")
            return { feedback: "BanAll started; retry to finalize this review" }
          }
          ctx.point.tag("campaign_spam_moderator_feedback", "confirm")
          logger.info(
            { actorId: data.target.id, chatId: data.chat.id, moderatorId: ctx.from.id, reviewId: data.reviewId },
            "[CampaignSpam] Moderator confirm review completed"
          )
          await resolveReviewCard(ctx, outcome.feedback)
          return {
            deleteData: true,
            feedback: outcome.feedback,
            outcome: { outcome: outcome.superseded ? "superseded" : "confirmed" },
          }
        },
      },
      {
        id: "release",
        text: "✅ Release",
        cb: async ({ data: payload, ctx }) => {
          const access = await authorizeAndOpenReview(ctx, payload, "release")
          if (!("review" in access)) return access
          const data = access.review

          let reviewToken: string
          try {
            const claim = await campaignSpamReputation.claimReviewOperation(data.reviewId)
            if (claim.status === "completed") {
              return ALREADY_DECIDED
            }
            if (claim.status === "busy") return { feedback: "This review is being processed" }
            reviewToken = claim.token
          } catch (error) {
            logger.error({ error, actorId: data.target.id }, "[CampaignSpam] Failed to claim review release")
            return { feedback: "Review state is temporarily unavailable" }
          }

          let unmuteError = "Unable to restore permissions"
          let releaseResult: Awaited<ReturnType<typeof campaignSpamReputation.releaseConfirmedIfCurrent>>
          try {
            await campaignSpamReputation.assertReviewOperation(data.reviewId, reviewToken)
            releaseResult = await campaignSpamReputation.releaseConfirmedIfCurrent(
              campaignActorFromUser(data.target),
              data.createdAt,
              { chatId: data.chat.id, reviewId: data.reviewId },
              async () => {
                await campaignSpamReputation.assertReviewOperation(data.reviewId, reviewToken)
                const unmute = await Moderation.unmute(data.target, data.chat, access.moderator)
                if (unmute.isErr()) {
                  unmuteError = unmute.error.strError
                  return false
                }
                await campaignSpamReputation.assertReviewOperation(data.reviewId, reviewToken)
                return true
              }
            )
            await campaignSpamReputation.assertReviewOperation(data.reviewId, reviewToken)
          } catch (error) {
            await campaignSpamReputation.releaseReviewOperation(data.reviewId, reviewToken).catch(() => {})
            if (error instanceof CampaignActorOperationBusyError) return { feedback: ACCOUNT_BUSY }
            logger.error({ error, actorId: data.target.id }, "[CampaignSpam] Failed to release campaign review")
            return { feedback: "Review state is temporarily unavailable" }
          }
          if (releaseResult === "not_released") {
            await campaignSpamReputation.releaseReviewOperation(data.reviewId, reviewToken).catch(() => {})
            return { feedback: unmuteError }
          }

          try {
            await campaignSpamReputation.assertReviewOperation(data.reviewId, reviewToken)
          } catch (error) {
            logger.error({ error, actorId: data.target.id }, "[CampaignSpam] Lost review ownership after release")
            await campaignSpamReputation.releaseReviewOperation(data.reviewId, reviewToken).catch(() => {})
            return { feedback: "Permissions restored; retry to finalize this review" }
          }
          const reviewRecorded = await campaignSpamReputation
            .completeReviewOperation(data.reviewId, reviewToken)
            .catch((error) => {
              logger.error({ error, actorId: data.target.id }, "[CampaignSpam] Failed to complete released review")
              return false
            })
          if (!reviewRecorded) {
            logger.warn({ actorId: data.target.id }, "[CampaignSpam] Review lease expired")
            return { feedback: "Permissions restored; retry to finalize this review" }
          }
          ctx.point.tag("campaign_spam_moderator_feedback", "release")
          logger.info(
            {
              actorId: data.target.id,
              chatId: data.chat.id,
              moderatorId: ctx.from.id,
              reviewId: data.reviewId,
              outcome: releaseResult,
            },
            "[CampaignSpam] Moderator release review completed"
          )
          const feedback =
            releaseResult === "stale" ? "A newer review or confirmation superseded this item" : "Member released"
          await resolveReviewCard(ctx, feedback)
          return {
            deleteData: true,
            feedback,
            outcome: { outcome: releaseResult === "stale" ? "superseded" : "released" },
          }
        },
      },
    ],
  ],
  undefined,
  {
    ttlSeconds: CAMPAIGN_REVIEW_RETENTION_SECONDS,
    onOutcome: (keyboardId, outcome, ctx) => modules.get("moderationItems").settle(keyboardId, outcome, ctx),
  }
)

/**
 * Creates a review keyboard whose persisted callback state is authenticated and encrypted. `untranslated` is what the
 * card shows without a translation: in a script moderators may not read, it gets a button that opens one.
 */
export async function campaignSpamReviewKeyboard(
  review: CampaignSpamReview,
  untranslated: string | null,
  keyboardId: string
) {
  const keyboard = await campaignSpamReviewMenu(
    sealCampaignSpamReview(review, campaignSpamConfig.fingerprintSecret),
    keyboardId
  )
  const translationUrl = untranslated && campaignTranslationUrl(untranslated)
  return translationUrl ? keyboard.row().url("🌐 Translate", translationUrl) : keyboard
}
