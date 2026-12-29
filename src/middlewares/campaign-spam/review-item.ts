import type { NewItem } from "@/modules/moderation-items"
import { chatOf, cut, personOf } from "@/modules/moderation-items/item"
import { CAMPAIGN_REVIEW_RETENTION_SECONDS } from "./reputation"
import { type CampaignReviewEvidence, describeCampaignReview } from "./review-card"
import type { CampaignSpamReview } from "./review-payload"

/** The backend's limits. */
const MAX_TEXT = 4096
const MAX_LINKS = 20
const MAX_LINK = 2048
const MAX_REASON = 500

const dateOf = (time: number | null | undefined) => (time ? new Date(time) : null)

/** The review as the dashboard shows it: what the card says, before it is cut to fit in a Telegram message. */
export function campaignReviewItem(id: string, review: CampaignSpamReview, evidence: CampaignReviewEvidence): NewItem {
  const { message } = evidence
  const { suspicion, reasons, topics } = describeCampaignReview(review, evidence)
  // Without `mutedUntil` the dashboard shows no mute at all.
  if (message && !evidence.mutedUntil) reasons.push("The account is muted with no end date")
  return {
    id,
    kind: "campaign_review",
    openedAt: new Date(review.createdAt),
    expiresAt: new Date(review.createdAt + CAMPAIGN_REVIEW_RETENTION_SECONDS * 1000),
    target: personOf(review.target),
    chat: chatOf(review.chat),
    reporter: null,
    message: message
      ? {
          text: cut(message.text, MAX_TEXT),
          ...(message.translation === undefined ? {} : { translation: message.translation }),
          media: null,
          sentAt: new Date(message.sentAt),
          url: message.undeletedUrl ?? null,
        }
      : null,
    review: {
      source: review.source,
      suspicion,
      reasons: reasons.map((reason) => cut(reason, MAX_REASON)),
      topics,
      hiddenLinks: [...new Set(message?.hiddenLinks)].slice(0, MAX_LINKS).map((link) => cut(link, MAX_LINK)),
      edit: message?.edit
        ? {
            originalText: message.edit.originalText === null ? null : cut(message.edit.originalText, MAX_TEXT),
            secondsAfterPost: message.edit.secondsAfterPost,
          }
        : null,
      messageDeleted: message ? message.undeletedUrl === undefined : null,
      attempts: evidence.attempts ?? 1,
      firstAttemptAt: dateOf(evidence.firstAttemptAt),
      mutedUntil: evidence.mutedUntil ?? null,
      joinedAt: dateOf(evidence.joinedAt),
    },
  }
}
