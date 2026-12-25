import { type Api, GrammyError } from "grammy"
import type { ChatMember } from "grammy/types"
import { KeyedQueue } from "@/utils/keyed-queue"

const members = new KeyedQueue()

/**
 * Runs the changes to the status of a user in a chat one at a time. Telegram keeps only the last one, so a change that
 * must respect the current status has to check it in here.
 */
export function changeMember<R>(chatId: number, userId: number, change: () => Promise<R>): Promise<R> {
  return members.run(`${chatId}:${userId}`, change)
}

/** Reads the status of a user in a chat; null if Telegram does not know them there. */
export async function readMember(
  api: Pick<Api, "getChatMember">,
  chatId: number,
  userId: number
): Promise<ChatMember | null> {
  return await api.getChatMember(chatId, userId).catch((error: unknown) => {
    if (error instanceof GrammyError && error.error_code === 400) return null
    throw error
  })
}

/**
 * When the ban of a user ends, in Unix time: `Infinity` if never, `null` if the user is not banned.
 * A kick counts as well, since it is a short ban.
 */
export async function bannedUntil(
  api: Pick<Api, "getChatMember">,
  chatId: number,
  userId: number
): Promise<number | null> {
  const member = await readMember(api, chatId, userId)
  if (member?.status !== "kicked") return null
  return member.until_date || Number.POSITIVE_INFINITY
}
