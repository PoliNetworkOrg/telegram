import { blockquote, bold, code, expandableBlockquote, FormattedString, fmt, link } from "@grammyjs/parse-mode"
import type { MessageEntity, User } from "grammy/types"
import type { Translation } from "@/modules/moderation-items/contract"
import { fmtDate, fmtLanguage } from "@/utils/format"
import type { CampaignSpamReason } from "./classifier"
import { type CampaignTopic, matchCampaignTopics } from "./lexicon"
import type { CampaignSpamReviewDraft } from "./review-payload"
import { type CampaignSuspicion, joinSuspicion, messageSuspicion } from "./suspicion"

/** Together these keep the longest possible card, decision included, within Telegram's 4096 characters. */
const MAX_MESSAGE_CHARACTERS = 500
const MAX_ORIGINAL_CHARACTERS = 200
const MAX_TRANSLATION_CHARACTERS = 1000
/** What the translation leaves free: Telegram's limit, less the decision added later. */
const MAX_TRANSLATED_CARD_CHARACTERS = 4096 - 250
const MAX_LINK_CHARACTERS = 60
const LONG_QUOTE_CHARACTERS = 300
const MAX_LISTED_ITEMS = 5
/** Percent-encoding can take twelve characters each, and Telegram rejects very long button URLs. */
const MAX_TRANSLATED_CHARACTERS = 120
/** Telegram handles have at most 32 characters; longer runs are not handles and would overflow the card. */
const HANDLE_PATTERN = /@\w{3,32}(?!\w)/gu
const NON_LATIN_LETTER_PATTERN = /(?!\p{Script=Latin})\p{L}/u

/** What the guard observed; shown to moderators on the card and in the dashboard, not kept in the review state. */
export type CampaignReviewEvidence = {
  message?: {
    text: string
    /** The text in English, when it is in neither Italian nor English. */
    translation?: Translation
    /** Destinations not visible in the text: hidden links and buttons. */
    hiddenLinks: string[]
    topics: CampaignTopic[]
    sentAt: number
    /** Set unless Telegram confirmed the deletion, so that a moderator can check and delete it. */
    undeletedUrl?: string
    edit?: { originalText: string | null; secondsAfterPost: number }
  }
  /** The level that decided the mute; without it the card rates the reasons itself. */
  suspicion?: CampaignSuspicion
  attempts?: number
  firstAttemptAt?: number
  /** For a join after an attempt whose card could not be delivered, so that this is the first card. */
  isEarlierCardMissing?: boolean
  mutedUntil?: Date
  /** A mute found when the account joined, which stays instead of the usual text-only limit. */
  alreadyMuted?: boolean
  joinedAt?: number | null
  /** How far the same text spread in the last few hours. */
  distinctAuthors?: number
  distinctChats?: number
  /** Confirmed spammers sharing this display name. */
  matchingProfiles?: number
  chatInviteLink?: string
}

const TOPIC_DESCRIPTIONS: Record<CampaignTopic, string> = {
  money_mule: "Recruits people to move money through their own payment accounts (money mules)",
  paid_groups: "Pays people to join Telegram groups or pose as members",
  easy_money: "Promises easy daily earnings",
  cheap_phones: "Sells iPhones at impossible prices (in slang, “fruit phones”)",
  gambling: "Promotes online gambling",
  accounts: "Trades Telegram, TikTok, or Premium accounts",
  live_gifts: "Fake job sending gifts in TikTok live streams",
  profile_lure: "Sends readers to its profile, where the real ad is",
  private_work: "Offers unspecified “work” and asks to be contacted in private",
  personal_data: "Sells personal data or identity verifications",
  card_fraud: "Refers to credit card fraud",
  adult: "Advertises sexual encounters",
}

const SUSPICION_LABELS: Record<CampaignSuspicion, string> = {
  high: "🔴 High suspicion",
  medium: "🟠 Medium suspicion",
  low: "🟡 Low suspicion: a shared name proves little on its own",
}

/** Counts UTF-16 units like Telegram does, so emoji cannot push a card past the message size limit. */
function truncate(text: string, maxCharacters: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxCharacters) return trimmed
  const halfEmoji = /[\ud800-\udbff]$/
  return `${trimmed.slice(0, maxCharacters).replace(halfEmoji, "")}…`
}

function quote(text: string, maxCharacters: number): FormattedString {
  const truncated = truncate(text, maxCharacters)
  return truncated.length > LONG_QUOTE_CHARACTERS ? expandableBlockquote(truncated) : blockquote(truncated)
}

function count(amount: number, unit: string): string {
  return `${amount} ${unit}${amount === 1 ? "" : "s"}`
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return count(Math.max(0, Math.round(seconds)), "second")
  if (seconds < 7200) return count(Math.round(seconds / 60), "minute")
  if (seconds < 172_800) return count(Math.round(seconds / 3600), "hour")
  return count(Math.round(seconds / 86_400), "day")
}

function sameNameDescription(matchingProfiles: number | undefined): string {
  if (!matchingProfiles) return "Has the same display name as accounts already confirmed as spam"
  return `Has the same display name as ${count(matchingProfiles, "account")} already confirmed as spam`
}

function profileTopics(target: Pick<User, "first_name" | "last_name">): CampaignTopic[] {
  return matchCampaignTopics(`${target.first_name} ${target.last_name ?? ""}`).topics.slice(0, 2)
}

function profileDescription(target: Pick<User, "first_name" | "last_name">): string {
  const topics = profileTopics(target)
  if (topics.length === 0) return "The display name looks like an advertisement"
  return `The display name is an advertisement. ${topics.map((topic) => TOPIC_DESCRIPTIONS[topic]).join(". ")}`
}

function describeReason(
  reason: CampaignSpamReason,
  review: CampaignSpamReviewDraft,
  evidence: CampaignReviewEvidence
): string {
  switch (reason) {
    case "auto_reply":
      return "Answers people within seconds, faster than anyone can type: probably an automatic reply"
    case "campaign_lure":
      return "Uses phrases typical of known spam campaigns"
    case "campaign_profile":
    case "risky_profile":
      return profileDescription(review.target)
    case "confirmed_profile":
    case "partial_profile":
      return sameNameDescription(evidence.matchingProfiles)
    case "confirmed_signature":
      return "Identical to a message already confirmed as spam"
    case "contact_card":
      return "Shares a contact card with a Chinese name"
    case "denied_user":
      return "This account was already confirmed as spam and came back"
    case "edited_into_spam":
      return "Posted a different message first, then edited it into this one"
    case "emoji_wall":
      return "Spells words with custom emoji so that filters cannot read them"
    case "external_link":
      return "Chinese text with a link"
    case "first_post":
      return "No message from this account has been accepted in this group yet"
    case "fresh_user":
      return "Joined one of our groups less than a day ago"
    case "global_burst":
    case "slow_flood":
      return "Several accounts are posting this text in several groups"
    case "han_with_mention": {
      const handles = [...new Set(evidence.message?.text.match(HANDLE_PATTERN) ?? [])].slice(0, MAX_LISTED_ITEMS)
      return `Chinese text that sends readers to another account${handles.length > 0 ? `: ${handles.join(", ")}` : ""}`
    }
    case "inline_keyboard":
      return "Has buttons attached, which people cannot add on their own"
    case "known_button_domain":
      return "Links to a website already known for spam"
    case "known_handle":
      return "Points to an account already known for spam"
    case "known_via_bot":
      return "Sent through a bot already known for spam"
    case "mixed_alphabets":
      return "Mixes Latin and Cyrillic lookalike letters inside words, which can also be a typing slip"
    case "obfuscated_amount":
      return "The whole message is an amount of money with letters in place of zeros"
    case "obfuscated_text":
      return "Hides words with invisible or lookalike characters to get past filters"
    case "via_bot":
      return "Sent through an inline bot"
  }
}

function formatTarget(target: CampaignSpamReviewDraft["target"]): FormattedString {
  const name = `${target.first_name} ${target.last_name ?? ""}`.trim() || "[no name]"
  const mention = new FormattedString(name, [{ type: "text_mention", offset: 0, length: name.length, user: target }])
  return fmt`👤 ${bold("Account:")} ${mention} [${code(target.id)}] · ${target.username ? `@${target.username}` : "no username"}`
}

function formatChat(chat: CampaignSpamReviewDraft["chat"], inviteLink: string | undefined): FormattedString {
  return fmt`💬 ${bold("Group:")} ${inviteLink ? link(chat.title, inviteLink) : chat.title} [${code(chat.id)}]`
}

function formatJoin(evidence: CampaignReviewEvidence): FormattedString | undefined {
  if (!evidence.joinedAt) return undefined
  const joinedAt = fmtDate(new Date(evidence.joinedAt))
  if (!evidence.message) return fmt`⏱ ${bold("Joined:")} ${joinedAt}`
  const secondsBeforeMessage = (evidence.message.sentAt - evidence.joinedAt) / 1000
  if (secondsBeforeMessage < 0) return fmt`⏱ ${bold("Joined:")} ${joinedAt}`
  return fmt`⏱ ${bold("Joined:")} ${joinedAt}, ${formatElapsed(secondsBeforeMessage)} before this message`
}

function formatMessage(
  message: NonNullable<CampaignReviewEvidence["message"]>,
  maxTranslation: number
): FormattedString[] {
  const lines: FormattedString[] = []
  if (message.edit) {
    lines.push(
      fmt`✏️ ${bold(`Edited ${formatElapsed(message.edit.secondsAfterPost)} after posting`)}`,
      message.edit.originalText === null
        ? fmt`The original text is not available.`
        : fmt`Before:\n${quote(message.edit.originalText, MAX_ORIGINAL_CHARACTERS)}`,
      fmt`After:`
    )
  } else {
    lines.push(fmt`📝 ${bold("Message:")}`)
  }
  // The translation says more to a moderator than the rest of a text they cannot read.
  lines.push(quote(message.text, message.translation ? MAX_ORIGINAL_CHARACTERS : MAX_MESSAGE_CHARACTERS))
  if (message.translation)
    lines.push(
      fmt`🌐 ${bold(`Translated from ${fmtLanguage(message.translation.from)}:`)}`,
      quote(message.translation.text, maxTranslation)
    )
  if (message.hiddenLinks.length > 0) {
    lines.push(fmt`🔗 ${bold("Hidden links and buttons:")}`)
    for (const url of message.hiddenLinks.slice(0, MAX_LISTED_ITEMS))
      lines.push(fmt`• ${code(truncate(url, MAX_LINK_CHARACTERS))}`)
  }
  return lines
}

function formatStatus(
  { message, mutedUntil, alreadyMuted, attempts, isEarlierCardMissing }: CampaignReviewEvidence,
  suspicion: CampaignSuspicion
): FormattedString[] {
  if (!message && suspicion === "low" && alreadyMuted)
    return [
      fmt`🔒 ${bold("Now:")} it was already muted${mutedUntil ? ` until ${fmtDate(mutedUntil)}` : ""}, and that mute stays. Any message it sends afterwards is checked until you decide. You are judging the profile alone.`,
    ]
  if (!message && suspicion === "low")
    return [
      fmt`👀 ${bold("Now:")} it can write text only, and every message is checked. This lasts until you decide or it sends something suspicious: then a mute takes over and a new card replaces this one. It has not written anything yet, so you are judging the profile alone.`,
    ]
  if (!message && attempts)
    return [
      fmt`🔒 ${bold("Now:")} it can read but not write until you decide. It joined again after sending something suspicious, ${isEarlierCardMissing ? "but the card about that message could not be delivered: look for a copy of the message in this topic" : "shown on the card that this one replaces"}.`,
    ]
  if (!message)
    return [
      fmt`🔒 ${bold("Now:")} it can read but not write until you decide. It has not written anything yet, so you are judging the profile alone.`,
    ]
  const mute = `the account is muted${mutedUntil ? ` until ${fmtDate(mutedUntil)}` : " with no end date, until you decide"}`
  if (!message.undeletedUrl) return [fmt`🔒 ${bold("Now:")} the message is deleted and ${mute}.`]
  return [
    fmt`🔒 ${bold("Now:")} ${mute}.`,
    fmt`⚠️ The bot could not delete the message; bots never can after 48 hours. ${link("Open it", message.undeletedUrl)} and, if it is still there, delete it by hand.`,
  ]
}

function joinLines(lines: readonly (FormattedString | string)[]): FormattedString {
  return fmt(lines.flatMap((line, index) => (index === 0 ? [line] : ["\n", line])))
}

/** What the guard concluded, in sentences for a moderator who reads no Chinese and does not know the detector. */
export function describeCampaignReview(
  review: CampaignSpamReviewDraft,
  evidence: CampaignReviewEvidence
): { suspicion: CampaignSuspicion; reasons: string[]; topics: string[] } {
  const { message, distinctAuthors, distinctChats } = evidence
  const reasons = new Set(review.reasons.map((reason) => describeReason(reason, review, evidence)))
  if (!message && profileTopics(review.target).length > 0) reasons.add(profileDescription(review.target))
  if (distinctAuthors && distinctAuthors > 1)
    reasons.add(
      `The same text came from ${count(distinctAuthors, "account")} in ${count(distinctChats ?? 1, "group")} in the last few hours`
    )
  return {
    suspicion:
      evidence.suspicion ??
      (message ? messageSuspicion(review.reasons, distinctAuthors) : joinSuspicion(review.reasons)),
    reasons: [...reasons],
    topics: (message?.topics ?? []).slice(0, MAX_LISTED_ITEMS).map((topic) => TOPIC_DESCRIPTIONS[topic]),
  }
}

/** Explains one review to a moderator who reads no Chinese and does not know the detector. */
export function campaignSpamReviewCard(
  review: CampaignSpamReviewDraft,
  evidence: CampaignReviewEvidence = {}
): FormattedString {
  if (!evidence.message?.translation) return layoutCard(review, evidence, 0)
  const room = MAX_TRANSLATED_CARD_CHARACTERS - layoutCard(review, evidence, 0).text.length
  return layoutCard(review, evidence, Math.min(room, MAX_TRANSLATION_CHARACTERS))
}

function layoutCard(
  review: CampaignSpamReviewDraft,
  evidence: CampaignReviewEvidence,
  maxTranslation: number
): FormattedString {
  const { message } = evidence
  const attempts = evidence.attempts ?? 1
  const { suspicion, reasons, topics } = describeCampaignReview(review, evidence)

  const sections: (FormattedString | string)[][] = [
    [
      bold(message ? "🕵️ Possible spam bot: decision needed" : "🕵️ Suspicious new member: decision needed"),
      SUSPICION_LABELS[suspicion],
      ...(attempts > 1
        ? [
            fmt`🔁 ${bold(`Attempt ${attempts}`)} in this group${evidence.firstAttemptAt ? ` since ${fmtDate(new Date(evidence.firstAttemptAt))}` : ""}`,
          ]
        : []),
    ],
    [
      formatTarget(review.target),
      formatChat(review.chat, evidence.chatInviteLink),
      ...[formatJoin(evidence)].filter((line) => line !== undefined),
    ],
  ]
  if (message) {
    sections.push(formatMessage(message, maxTranslation))
    if (topics.length > 0)
      sections.push([
        fmt`📖 ${bold("What it says")} (recognized from known slang):`,
        ...topics.map((topic) => `• ${topic}`),
      ])
  }
  sections.push([fmt`🚩 ${bold("Why it was flagged:")}`, ...reasons.map((reason) => `• ${reason}`)])
  sections.push(formatStatus(evidence, suspicion), [
    fmt`${bold("Confirm BanAll")}: bans the account from every group and teaches the filter to recognize it.`,
    fmt`${bold("Release")}: lifts the restrictions. Its next messages are still checked${message && !message.undeletedUrl ? "; the deleted one is not restored" : ""}.`,
  ])

  return joinLines(sections.flatMap((lines, index) => (index === 0 ? lines : ["", ...lines])))
}

/** Appends the decision to a delivered card, keeping the evidence readable afterwards. */
export function resolvedCampaignReviewCard(
  card: { text: string; entities?: MessageEntity[] },
  decision: { action: string; moderator: User; date: Date }
): FormattedString {
  const { moderator } = decision
  const name = `${moderator.first_name} ${moderator.last_name ?? ""}`.trim() || "[no name]"
  const mention = new FormattedString(name, [{ type: "text_mention", offset: 0, length: name.length, user: moderator }])
  return joinLines([
    new FormattedString(card.text, card.entities ?? []),
    "",
    fmt`☑️ ${bold(decision.action)} · ${mention}, ${fmtDate(decision.date)}`,
  ])
}

/** Builds a translation link for text a moderator may not read; nothing is sent until someone opens it. */
export function campaignTranslationUrl(text: string): string | undefined {
  const withoutHandles = text.replace(HANDLE_PATTERN, "").trim()
  if (!NON_LATIN_LETTER_PATTERN.test(withoutHandles)) return undefined
  const url = new URL("https://translate.google.com/?sl=auto&tl=it&op=translate")
  url.searchParams.set("text", [...withoutHandles.toWellFormed()].slice(0, MAX_TRANSLATED_CHARACTERS).join(""))
  return url.toString()
}
