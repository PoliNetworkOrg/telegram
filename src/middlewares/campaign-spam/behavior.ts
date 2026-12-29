import type { CampaignMessageSignals } from "./classifier"

const HAN_CHARACTER_PATTERN = /\p{Script=Han}/gu
const WORD_PATTERN = /[\p{L}\p{N}]{2,}/gu
const PLAIN_LINK_PATTERN = /(?:https?:\/\/|www\.|t\.me\/)\S/iu
const CONTACT_ROUTE_PATTERN = /@\w+|(?:https?:\/\/|www\.|t\.me\/)\S+/giu
/** Something to read, as opposed to a formula, a price, or an emoji. */
const READABLE_WORD_PATTERN = /\p{L}{2,}|\p{Script=Han}/u
/** The parts of a formula: `x = 2y` has `x`, `2`, and `y`. */
const SYMBOL_PATTERN = /\p{L}+|\p{N}+/gu
/** Below this share of surviving words, an edit replaced the message instead of correcting it. */
const MIN_KEPT_SHARE = 1 / 3
const MIN_REPLACEMENT_TOKENS = 3

const INSTANT_REPLY_MIN_CHARACTERS = 20
const INSTANT_REPLY_MAX_SECONDS = 3

function tokens(text: string): Set<string> {
  const normalized = text.normalize("NFKC").toLowerCase()
  const words = (normalized.match(WORD_PATTERN) ?? []).filter((word) => !/\p{Script=Han}/u.test(word))
  return new Set([...words, ...(normalized.match(HAN_CHARACTER_PATTERN) ?? [])])
}

function symbols(text: string): Set<string> {
  return new Set(text.normalize("NFKC").toLowerCase().match(SYMBOL_PATTERN) ?? [])
}

function countKept(before: Set<string>, after: Set<string>): number {
  return [...before].filter((part) => after.has(part)).length
}

/** Tells whether an edit replaced the message with a different one. */
export function isRewrittenMessage(original: string, edited: string): boolean {
  const before = tokens(original)
  const after = tokens(edited)
  if (before.size > 0 && countKept(before, after) / before.size >= MIN_KEPT_SHARE) return false
  if (READABLE_WORD_PATTERN.test(original.normalize("NFKC"))) return true

  // `y = 2x + 1` has no words to compare, only symbols. A link next to it is not content that replaces it.
  const editedText = edited.replace(CONTACT_ROUTE_PATTERN, " ")
  const originalSymbols = symbols(original)
  const kept = countKept(originalSymbols, symbols(editedText))
  const isKept = kept > 0 && kept / originalSymbols.size >= MIN_KEPT_SHARE
  // One surviving symbol can be a coincidence: `1` → `Earn 1 million from home`.
  if (isKept && kept > 1) return false
  return (isKept ? tokens(editedText) : after).size >= MIN_REPLACEMENT_TOKENS
}

function hasContactRoute(signals: CampaignMessageSignals): boolean {
  return signals.hasMention || signals.hasLink || signals.hasInlineKeyboard
}

/** Limits original-message lookups to edits that could matter. */
export function isSuspiciousEdit(edited: CampaignMessageSignals, isNewMember: boolean): boolean {
  return (
    (edited.hasHan && (edited.hasCampaignLure || hasContactRoute(edited))) ||
    edited.disguises.length > 0 ||
    (isNewMember && hasContactRoute(edited))
  )
}

/**
 * Detects the bait-and-switch used to pass the first-post check: post something harmless, then edit it into the
 * advertisement. Fixing a typo or adding a link to the same message does not match.
 */
export function isEditedIntoSpam(
  original: { text: string; signals: CampaignMessageSignals },
  edited: { text: string; signals: CampaignMessageSignals },
  isNewMember: boolean
): boolean {
  const gainedLure = edited.signals.hasHan && edited.signals.hasCampaignLure && !original.signals.hasCampaignLure
  const gainedDisguise = edited.signals.disguises.some(
    // Mixed alphabets can be a typing slip, in an edit as much as in a new message.
    (disguise) => disguise !== "mixed_alphabets" && !original.signals.disguises.includes(disguise)
  )
  if (gainedLure || gainedDisguise) return true

  const hadContactRoute = hasContactRoute(original.signals) || PLAIN_LINK_PATTERN.test(original.text)
  const gainedContactRoute = hasContactRoute(edited.signals) && !hadContactRoute
  return gainedContactRoute && (edited.signals.hasHan || isNewMember) && isRewrittenMessage(original.text, edited.text)
}

/** Tells whether a reply came faster than a person could read, type, and send it. */
export function isInstantReply(text: string, secondsAfterMessage: number): boolean {
  return (
    text.trim().length >= INSTANT_REPLY_MIN_CHARACTERS &&
    secondsAfterMessage >= 0 &&
    secondsAfterMessage <= INSTANT_REPLY_MAX_SECONDS
  )
}
