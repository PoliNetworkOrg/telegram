import { type Api, GrammyError } from "grammy"
import type { ChatMemberRestricted, ChatPermissions } from "grammy/types"
import { changeMember } from "@/modules/moderation/member-status"
import { RestrictPermissions } from "@/utils/chat"

/**
 * Telegram keeps a single restriction per member, whoever set it. The guard may replace the one in force only with a
 * stricter or longer one, and may lift only a hold it can recognize as its own. When the restriction in force cannot be
 * read, these functions change nothing and throw.
 */

type MemberApi = Pick<Api, "getChatMember" | "restrictChatMember">

/** `review` is read-only, `supervised` text-only. */
export type MemberHold = "review" | "supervised"

const SEND_PERMISSIONS = [
  "can_send_messages",
  "can_send_audios",
  "can_send_documents",
  "can_send_photos",
  "can_send_videos",
  "can_send_video_notes",
  "can_send_voice_notes",
  "can_send_polls",
  "can_send_other_messages",
  "can_add_web_page_previews",
] as const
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

/** Telegram takes anything shorter than 30 seconds as forever. */
const MIN_RESTRICTION_SECONDS = 60
/** Tolerance when comparing the end of a restriction with the one the guard asked for. */
const END_TOLERANCE_SECONDS = 60

type Restriction = ChatMemberRestricted | "banned" | null

export type HoldOutcome = {
  /** What the hold replaced, or what stays when it was not applied. */
  before: Restriction
  /** The hold now in force; null when the restriction already there was kept. */
  applied: { permissions: SendPermissions; untilDate: number } | null
}

const nowSeconds = () => Math.floor(Date.now() / 1000)
const endOf = (restriction: ChatMemberRestricted) => restriction.until_date || Number.POSITIVE_INFINITY

/** Reads what is in force, also for accounts that left. An expired restriction counts as none. */
async function restrictionInForce(api: MemberApi, chatId: number, userId: number): Promise<Restriction> {
  const member = await api.getChatMember(chatId, userId).catch((error: unknown) => {
    // Telegram does not know the user in this chat.
    if (error instanceof GrammyError && error.error_code === 400) return null
    throw error
  })
  if (member?.status === "kicked") return "banned"
  if (member?.status !== "restricted" || endOf(member) <= nowSeconds()) return null
  return member
}

function hasPermissions(restriction: ChatMemberRestricted, permissions: SendPermissions): boolean {
  return SEND_PERMISSIONS.every((name) => restriction[name] === permissions[name])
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
    if (!hasPermissions(current, TEXT_ONLY_PERMISSIONS)) return
    if (endOf(current) > nowSeconds() + maxSeconds + END_TOLERANCE_SECONDS) return
    await api.restrictChatMember(chatId, userId, RestrictPermissions.unmute)
  })
}

/** When the mute in force ends, in Unix time: `Infinity` if never, null if the account can write. */
export async function mutedUntil(api: MemberApi, chatId: number, userId: number): Promise<number | null> {
  const current = await restrictionInForce(api, chatId, userId)
  return current === null ? null : muteEnd(current)
}

export function muteEnd(restriction: Restriction): number | null {
  if (restriction === null || restriction === "banned" || restriction.can_send_messages) return null
  return endOf(restriction)
}
