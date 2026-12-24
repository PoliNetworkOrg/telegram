import type { Api } from "grammy"
import type { ChatMember, ChatMemberRestricted } from "grammy/types"
import { logger } from "@/logger"
import { RestrictPermissions } from "@/utils/chat"
import { fmtDate } from "@/utils/format"
import { changeMember, readMember } from "./member-status"

/**
 * Telegram keeps a single restriction per member, whoever set it, so each new one replaces the last. What the bot
 * restricts on its own goes through here or through the holds of the campaign-spam guard, and never loosens or shortens
 * the one in force. What a person decides replaces it, so it does not come through here.
 */

export type MemberApi = Pick<Api, "getChatMember" | "restrictChatMember">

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
  /** `limit` still lets the account write text. */
  kind: "ban" | "mute" | "limit"
  /** When it ends; null if never, or for a ban. */
  until: Date | null
}

export type AutomaticMuteOptions = {
  /** Whether the mute replaces a limit that lets the account write text even if it ends later. */
  replacesLimit?: (limit: ChatMemberRestricted) => boolean
  /** An earlier status of the member, for when it cannot be read again; undefined if there is none. */
  lastKnown?: ChatMember | null
}

export const nowSeconds = () => Math.floor(Date.now() / 1000)
export const endOf = (restriction: ChatMemberRestricted) => restriction.until_date || Number.POSITIVE_INFINITY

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

/** Whether a restriction takes away anything that an unmute gives back. */
export function limitsSending(restriction: ChatMemberRestricted): boolean {
  return LIMITING_PERMISSIONS.some((name) => !restriction[name])
}

/** Whether a full mute until `end` neither loosens nor shortens the restriction in force. */
function mayMute(
  current: ChatMemberRestricted,
  end: number,
  replacesLimit: AutomaticMuteOptions["replacesLimit"]
): boolean {
  if (!limitsSending(current)) return true
  if (current.can_send_messages && replacesLimit?.(current)) return true
  if (LIMITING_PERMISSIONS.some((name) => current[name])) return endOf(current) <= end
  return endOf(current) + NEGLIGIBLE_SECONDS < end
}

/**
 * Mutes an account on the bot's own initiative, unless what is in force is stricter or lasts longer. If that cannot be
 * read, it goes by the last known status, and mutes when there is none. Throws if Telegram refuses the mute.
 *
 * @param until when the mute ends, in Unix time; undefined if never
 * @returns the restriction that stays, or null if the account is now muted as asked
 */
export async function muteAutomatically(
  api: MemberApi,
  chatId: number,
  userId: number,
  until: number | undefined,
  { replacesLimit, lastKnown }: AutomaticMuteOptions = {}
): Promise<KeptRestriction | null> {
  return changeMember(chatId, userId, async () => {
    const member = await readMember(api, chatId, userId).catch((error: unknown) => {
      logger.warn({ error, chatId, userId }, "[Moderation] cannot read the restriction in force before a mute")
      return lastKnown ?? null
    })
    const current = restrictionOf(member)
    if (current === "banned") return { chatId, kind: "ban", until: null }
    if (current && !mayMute(current, until ?? Number.POSITIVE_INFINITY, replacesLimit)) {
      return {
        chatId,
        kind: current.can_send_messages ? "limit" : "mute",
        until: current.until_date ? new Date(current.until_date * 1000) : null,
      }
    }

    // Waiting for the queue or for Telegram may have used up most of a short mute.
    const isTooShort = until !== undefined && until < nowSeconds() + SHORTEST_SAFE_SECONDS
    await api.restrictChatMember(chatId, userId, RestrictPermissions.mute, {
      until_date: isTooShort ? nowSeconds() + MIN_RESTRICTION_SECONDS : until,
    })
    return null
  })
}

/**
 * Tells an account when it can write again after an automatic mute.
 *
 * @param retry what to say when the mute was applied
 */
export function writeAgainNotice(kept: KeptRestriction | null | undefined, retry: string): string | undefined {
  if (!kept) return retry
  if (kept.kind !== "mute") return undefined
  return `You were already muted in this group${kept.until ? ` until ${fmtDate(kept.until)}` : ""}.`
}
