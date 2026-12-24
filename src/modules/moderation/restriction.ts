import type { Api } from "grammy"
import type { ChatMember, ChatMemberRestricted } from "grammy/types"
import { logger } from "@/logger"
import { RestrictPermissions } from "@/utils/chat"
import { fmtDate } from "@/utils/format"
import { changeMember, readMember } from "./member-status"

/**
 * Telegram keeps a single restriction per member, whoever set it, so each new one replaces the last. What the bot
 * restricts on its own goes through here or through the holds of the campaign-spam guard. This check compares sending
 * permissions, excluding link previews and reactions. Invites and pins are outside its scope too. What a person decides
 * replaces the restriction, so it does not come through here.
 */

export type MemberApi = Pick<Api, "getChat" | "getChatMember" | "restrictChatMember">

export const SEND_PERMISSIONS = [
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

/** Telegram takes anything shorter than 30 seconds as forever. */
export const MIN_RESTRICTION_SECONDS = 60
/** Until when a mute is sent as asked: later, a slow request could reach Telegram with less than 30 seconds left. */
const SHORTEST_SAFE_SECONDS = 40
/** A mute that adds no more than this to the one in force is not worth a call. */
const NEGLIGIBLE_SECONDS = 5

export type Restriction = ChatMemberRestricted | "banned" | null

/** What was in force and stayed, so an automatic mute was not applied. */
export type KeptRestriction = {
  chatId: number
  /** `mute` leaves nothing of what the group lets everyone send, `limit` something. */
  kind: "ban" | "mute" | "limit"
  /** When it ends; null if never, or for a ban. */
  until: Date | null
}

export type AutomaticMuteOptions = {
  /**
   * For the campaign guard, whose mute is always full: a limit that ends later extends the mute to its own end instead
   * of staying, unless this recognizes it as a hold of the guard.
   */
  isOwnHold?: (limit: ChatMemberRestricted) => boolean
}

export type AutomaticMute = {
  /** What stays in force instead of the mute; null if the account is now muted. */
  kept: KeptRestriction | null
  /** When the mute applied ends, in Unix time; undefined if never. */
  until?: number
}

export const nowSeconds = () => Math.floor(Date.now() / 1000)
export const endOf = (restriction: ChatMemberRestricted) => restriction.until_date || Number.POSITIVE_INFINITY
const dateOf = (end: number) => (Number.isFinite(end) ? new Date(end * 1000) : null)

/** The restriction in a member status. An expired one counts as none. */
function restrictionOf(member: ChatMember | null): Restriction {
  if (member?.status === "kicked") return "banned"
  if (member?.status !== "restricted" || endOf(member) <= nowSeconds()) return null
  return member
}

/** Reads what is in force, also for accounts that left. */
export async function restrictionInForce(api: MemberApi, chatId: number, userId: number): Promise<Restriction> {
  return restrictionOf(await readMember(api, chatId, userId))
}

// An unmute does not give back link previews, so an account without them only is not restricted.
const LIMITING_PERMISSIONS = SEND_PERMISSIONS.filter((name) => name !== "can_add_web_page_previews")

/**
 * How much a restriction takes away of what the group lets everyone send. What the group denies to everyone does not
 * count: Telegram clients also save it in the restriction of a member, where it stays after an unmute.
 */
async function sendingLimit(
  api: MemberApi,
  chatId: number,
  restriction: ChatMemberRestricted
): Promise<"none" | "some" | "all" | "unknown"> {
  if (LIMITING_PERMISSIONS.every((name) => !restriction[name])) return "all"
  if (LIMITING_PERMISSIONS.every((name) => restriction[name])) return "none"

  // Only a partial limit depends on the group. Read each time, because the group can change it.
  const { permissions } = await api.getChat(chatId).catch((error: unknown) => {
    logger.warn({ error, chatId }, "[Moderation] cannot read what a group denies to everyone")
    return { permissions: undefined }
  })
  if (!permissions) return "unknown"
  const allowed = LIMITING_PERMISSIONS.filter((name) => permissions[name] ?? true)
  // A group-wide mute can be lifted while the member's own limit is still in force.
  if (allowed.length === 0) return "some"
  if (allowed.every((name) => restriction[name])) return "none"
  return allowed.some((name) => restriction[name]) ? "some" : "all"
}

/**
 * Mutes an account on the bot's own initiative, unless what is in force is stricter or lasts longer. Throws without
 * changing anything if that cannot be read, or if Telegram refuses the mute.
 *
 * @param until when the mute ends, in Unix time; undefined if never
 */
export async function muteAutomatically(
  api: MemberApi,
  chatId: number,
  userId: number,
  until: number | undefined,
  { isOwnHold }: AutomaticMuteOptions = {}
): Promise<AutomaticMute> {
  return changeMember(chatId, userId, async () => {
    // Not `restrictionInForce`: whatever the error, a mute must not replace a restriction that nobody could read.
    const current = restrictionOf(await api.getChatMember(chatId, userId))
    if (current === "banned") return { kept: { chatId, kind: "ban", until: null } }

    let end = until ?? Number.POSITIVE_INFINITY
    if (current && !isOwnHold?.(current)) {
      const limit = await sendingLimit(api, chatId, current)
      const currentEnd = endOf(current)
      if (limit === "all" && currentEnd + NEGLIGIBLE_SECONDS >= end)
        return { kept: { chatId, kind: "mute", until: dateOf(currentEnd) } }
      if ((limit === "some" || limit === "unknown") && currentEnd > end) {
        if (!isOwnHold) return { kept: { chatId, kind: "limit", until: dateOf(currentEnd) } }
        if (limit === "some") end = currentEnd
      }
    }

    // Waiting for the queue or for Telegram may have used up most of a short mute.
    if (end < nowSeconds() + SHORTEST_SAFE_SECONDS) end = nowSeconds() + MIN_RESTRICTION_SECONDS
    const until_date = Number.isFinite(end) ? end : undefined
    await api.restrictChatMember(chatId, userId, RestrictPermissions.mute, { until_date })
    return { kept: null, until: until_date }
  })
}

/**
 * Tells an account when it can write again after an automatic mute.
 *
 * @param kept what stayed instead of the mute, if anything
 * @param retry what to say when the mute was applied
 */
export function writeAgainNotice(kept: KeptRestriction | null | undefined, retry: string): string | undefined {
  if (!kept) return retry
  if (kept.kind !== "mute") return undefined
  return `You were already muted in this group${kept.until ? ` until ${fmtDate(kept.until)}` : ""}.`
}
