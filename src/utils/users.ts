import type { Context } from "grammy"
import type { Message, User } from "grammy/types"
import { Err, Ok, type Result } from "neverthrow"
import { MessageUserStorage } from "@/middlewares/message-user-storage"
import { fmt } from "./format"
import { getTelegramId } from "./telegram-id"

export async function getUser<C extends Context>(userId: number, ctx: C | null): Promise<User | null> {
  // TODO: check if this works correctly
  const chatUser = ctx ? await ctx.getChatMember(userId).catch(() => null) : null
  return chatUser?.user ?? MessageUserStorage.getInstance().getStoredUser(userId)
}

/**
 * Formats a user's username and ID for logging.
 * @param user grammY User object
 * @returns formatted username (if available) and user_id
 */
export function printUsername(user: User): string {
  return `@${user.username ?? "<unset>"} [${user.id}]`
}

/**
 * Formats the context's `from` user information for logging.
 * @param ctx grammY Context object
 * @returns formatted username and user_id of the context's `from` user, or "<N/A>" if not available
 */
export function printCtxFrom<C extends Context = Context>(ctx: C): string {
  if (!ctx.from) return "<N/A>"
  return printUsername(ctx.from)
}

type OverloadUserError = {
  /** What went wrong, for the logs */
  message: string
  /** What to tell the moderator, already formatted */
  reply: string
}

function overloadError(message: string, reply: string): Err<never, OverloadUserError> {
  return new Err({ message: `[getOverloadUser] ${message}`, reply: fmt(({ n }) => n`${reply}`) })
}

/**
 * Finds who a moderation command targets: the author of the replied message, or without a reply the `@username` or
 * numeric user id given as the first argument.
 *
 * Fails instead of guessing when the target is not clear: a bare word without a reply is more likely a reason or a
 * display name than a username, and a reply that starts with someone else's `@username` names two people.
 */
export async function getOverloadUser<C extends Context>(
  context: C,
  repliedTo: Message | null,
  firstArg?: string | number,
  secondArg?: string
): Promise<Result<{ user: User; reason?: string }, OverloadUserError>> {
  if (repliedTo) {
    if (!repliedTo.from) {
      return overloadError("no repliedTo.from field (the msg was sent in a channel)", "There was an error")
    }
    // as a reply both arguments are the reason, kept as typed (e.g. "0 warnings", "007")
    const reason = [firstArg, secondArg].filter((arg) => arg !== undefined && arg !== "").join(" ")

    const named = /^\s*@(\w+)/.exec(reason)?.[1]
    if (named && named.toLowerCase() !== repliedTo.from.username?.toLowerCase()) {
      return overloadError(
        "the reply and the named user do not match",
        `You replied to a message that is not from @${named}. To target its author, do not start the reason with another @username. To target @${named}, send the command without replying`
      )
    }
    return new Ok({ user: repliedTo.from, reason })
  }

  const target = String(firstArg ?? "")
  const isId = /^\d+$/.test(target)
  if (!isId && !/^@\w+$/.test(target)) {
    return overloadError(
      "without a reply the first argument must be an @username or a user id",
      "Reply to a message of the user, or give their @username or user id"
    )
  }

  const notFound = "Target user not found, please try replying to their message"
  const userId = isId ? Number(target) : await getTelegramId(target).catch(() => null)
  if (!userId) return overloadError("Cannot retrieve the userId from arg or redis", notFound)

  const user = await getUser(userId, context).catch(() => null)
  if (!user) return overloadError("Cannot retrieve the User from chatMember or storage", notFound)

  return new Ok({
    user,
    reason: secondArg,
  })
}
