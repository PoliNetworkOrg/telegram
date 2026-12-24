import { GrammyError } from "grammy"
import { KeyedQueue } from "@/utils/keyed-queue"
import type { ModuleShared } from "@/utils/types"

const members = new KeyedQueue()

/**
 * Runs the changes to the status of a user in a chat one at a time. Telegram keeps only the last one, so a change that
 * must respect the current status has to check it in here.
 */
export function changeMember<R>(chatId: number, userId: number, change: () => Promise<R>): Promise<R> {
  return members.run(`${chatId}:${userId}`, change)
}

/**
 * When the ban of a user ends, in Unix time: `Infinity` if never, `null` if the user is not banned.
 * A kick counts as well, since it is a short ban.
 */
export async function bannedUntil(
  api: Pick<ModuleShared["api"], "getChatMember">,
  chatId: number,
  userId: number
): Promise<number | null> {
  const member = await api.getChatMember(chatId, userId).catch((error: unknown) => {
    // Telegram does not know the user in this chat, so there is no ban
    if (error instanceof GrammyError && error.error_code === 400) return null
    throw error
  })
  if (member?.status !== "kicked") return null
  return member.until_date || Number.POSITIVE_INFINITY
}
