import type { CampaignSpamReason } from "./classifier"

/** How sure the guard is about a message. It decides how long the account is muted. */
export type CampaignMessageSuspicion = "high" | "medium"
/** `low` exists only for joins, where a shared display name can be the only evidence. */
export type CampaignSuspicion = CampaignMessageSuspicion | "low"

/** Matches with something already confirmed as spam. */
const CONFIRMED_REASONS: ReadonlySet<CampaignSpamReason> = new Set<CampaignSpamReason>([
  "confirmed_profile",
  "confirmed_signature",
  "denied_user",
  "global_burst",
  "known_button_domain",
  "known_handle",
  "known_via_bot",
  "slow_flood",
])

/** Typical of spam, but one alone from an established member can still be a mistake. */
const STRONG_REASONS: ReadonlySet<CampaignSpamReason> = new Set<CampaignSpamReason>([
  "auto_reply",
  "campaign_lure",
  "campaign_profile",
  "edited_into_spam",
  "obfuscated_amount",
  "obfuscated_text",
])

const NEW_MEMBER_REASONS: ReadonlySet<CampaignSpamReason> = new Set<CampaignSpamReason>(["first_post", "fresh_user"])

/** Rates a quarantined message. `distinctAuthors` counts the accounts that recently sent the same text. */
export function messageSuspicion(
  reasons: readonly CampaignSpamReason[],
  distinctAuthors = 1
): CampaignMessageSuspicion {
  if (distinctAuthors > 1 || reasons.some((reason) => CONFIRMED_REASONS.has(reason))) return "high"
  const strongReasons = reasons.filter((reason) => STRONG_REASONS.has(reason)).length
  const isNewMember = reasons.some((reason) => NEW_MEMBER_REASONS.has(reason))
  return strongReasons >= 2 || (strongReasons === 1 && isNewMember) ? "high" : "medium"
}

/** Rates a new member from the profile alone. */
export function joinSuspicion(reasons: readonly CampaignSpamReason[]): CampaignSuspicion {
  return reasons.every((reason) => reason === "partial_profile") ? "low" : messageSuspicion(reasons)
}
