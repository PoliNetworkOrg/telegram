import type { ChatMemberRestricted, ChatPermissions } from "grammy/types"
import { changeMember } from "@/modules/moderation/member-status"
import {
  endOf,
  limitsSending,
  type MemberApi,
  MIN_RESTRICTION_SECONDS,
  nowSeconds,
  type Restriction,
  restrictionInForce,
  SEND_PERMISSIONS,
} from "@/modules/moderation/restriction"
import { RestrictPermissions } from "@/utils/chat"

/**
 * Telegram keeps a single restriction per member, whoever set it. The guard may replace the one in force only with a
 * stricter or longer one, and may lift only a hold it can recognize as its own. When the restriction in force cannot be
 * read, these functions change nothing and throw.
 */

/** `review` is read-only, `supervised` text-only. */
export type MemberHold = "review" | "supervised"

const OTHER_PERMISSIONS = [
  "can_react_to_messages",
  "can_change_info",
  "can_invite_users",
  "can_edit_tag",
  "can_pin_messages",
  "can_manage_topics",
] as const

type SendPermissions = Record<(typeof SEND_PERMISSIONS)[number], boolean>

const REVIEW_PERMISSIONS: SendPermissions = {
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
}
const TEXT_ONLY_PERMISSIONS: SendPermissions = { ...REVIEW_PERMISSIONS, can_send_messages: true }

/** Tolerance when comparing the end of a restriction with the one the guard asked for. */
const END_TOLERANCE_SECONDS = 60

export type HoldOutcome = {
  /** What the hold replaced, or what stays when it was not applied. */
  before: Restriction
  /** The hold now in force; null when the restriction already there was kept. */
  applied: { permissions: SendPermissions; untilDate: number } | null
}

function hasPermissions(restriction: ChatMemberRestricted, permissions: SendPermissions): boolean {
  return SEND_PERMISSIONS.every((name) => restriction[name] === permissions[name])
}

/**
 * Whether a limit looks like a text-only hold of the guard that lasts at most `maxSeconds`. Telegram does not say who
 * set it, so the caller must also know from the stored state that the account has one.
 */
export function isTextOnlyHold(limit: ChatMemberRestricted, maxSeconds: number): boolean {
  return (
    hasPermissions(limit, TEXT_ONLY_PERMISSIONS) && endOf(limit) <= nowSeconds() + maxSeconds + END_TOLERANCE_SECONDS
  )
}

/** Whether a hold neither gives back a permission nor merely ends earlier than the same restriction. */
function mayReplace(restriction: ChatMemberRestricted, permissions: SendPermissions, untilDate: number): boolean {
  if (SEND_PERMISSIONS.some((name) => permissions[name] && !restriction[name])) return false
  return !hasPermissions(restriction, permissions) || endOf(restriction) < untilDate
}

/** Puts back what a hold replaced, unless someone changed the restriction since. Runs inside `changeMember`. */
async function putBack(api: MemberApi, chatId: number, userId: number, { before, applied }: HoldOutcome) {
  if (!applied || before === "banned") return
  const current = await restrictionInForce(api, chatId, userId)
  if (current === null || current === "banned") return
  if (!hasPermissions(current, applied.permissions)) return
  if (Math.abs(endOf(current) - applied.untilDate) > END_TOLERANCE_SECONDS) return

  if (before === null) {
    await api.restrictChatMember(chatId, userId, RestrictPermissions.unmute)
    return
  }
  const permissions: ChatPermissions = Object.fromEntries(
    [...SEND_PERMISSIONS, ...OTHER_PERMISSIONS].map((name) => [name, before[name]])
  )
  await api.restrictChatMember(chatId, userId, permissions, {
    until_date: before.until_date && Math.max(before.until_date, nowSeconds() + MIN_RESTRICTION_SECONDS),
    use_independent_chat_permissions: true,
  })
}

/** Restricts an account under review, unless that would loosen or shorten the restriction already in force. */
export async function applyHold(
  api: MemberApi,
  chatId: number,
  userId: number,
  hold: MemberHold,
  seconds: number
): Promise<HoldOutcome> {
  return changeMember(chatId, userId, async () => {
    const before = await restrictionInForce(api, chatId, userId)
    const permissions = hold === "review" ? REVIEW_PERMISSIONS : TEXT_ONLY_PERMISSIONS
    const untilDate = nowSeconds() + seconds
    if (before === "banned" || (before && !mayReplace(before, permissions, untilDate))) return { before, applied: null }

    const outcome = { before, applied: { permissions, untilDate } }
    try {
      await api.restrictChatMember(chatId, userId, permissions, {
        until_date: untilDate,
        use_independent_chat_permissions: true,
      })
    } catch (error) {
      // Telegram may have applied it before failing.
      await putBack(api, chatId, userId, outcome).catch(() => {})
      throw error
    }
    return outcome
  })
}

/** Undoes a hold whose review could not be opened. */
export async function undoHold(api: MemberApi, chatId: number, userId: number, outcome: HoldOutcome): Promise<void> {
  if (outcome.applied) await changeMember(chatId, userId, () => putBack(api, chatId, userId, outcome))
}

/** Lifts the temporary text-only hold that older versions gave to every new member, and nothing else. */
export async function liftFirstPostHold(
  api: MemberApi,
  chatId: number,
  userId: number,
  maxSeconds: number
): Promise<void> {
  await changeMember(chatId, userId, async () => {
    const current = await restrictionInForce(api, chatId, userId)
    if (current === null || current === "banned") return
    if (!isTextOnlyHold(current, maxSeconds)) return
    await api.restrictChatMember(chatId, userId, RestrictPermissions.unmute)
  })
}

/**
 * When the restriction that a quarantine must not shorten ends, in Unix time: `Infinity` if never, null if there is none.
 * A text-only hold of the guard, which lasts at most `holdSeconds`, does not count.
 */
export async function restrictedUntil(
  api: MemberApi,
  chatId: number,
  userId: number,
  holdSeconds: number
): Promise<number | null> {
  const current = await restrictionInForce(api, chatId, userId)
  if (current === null || current === "banned" || !limitsSending(current)) return null
  return isTextOnlyHold(current, holdSeconds) ? null : endOf(current)
}

export function muteEnd(restriction: Restriction): number | null {
  if (restriction === null || restriction === "banned" || restriction.can_send_messages) return null
  return endOf(restriction)
}
