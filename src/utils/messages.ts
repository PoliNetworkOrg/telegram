import { type Context, GrammyError } from "grammy"
import type { Message, User } from "grammy/types"
import { logger } from "@/logger"
import { modules } from "@/modules"
import type { MaybePromise, PartialMessage } from "./types"
import { wait } from "./wait"

type TextReturn<M extends Message> = M extends { text: string }
  ? { text: string; type: "TEXT" }
  : M extends { caption: string }
    ? { text: string; type: "CAPTION" }
    : { text: string; type: "TEXT" | "CAPTION" } | { text: null; type: "OTHER" } // cannot infer

type ReplyParams = Parameters<Context["reply"]>

export function getText<M extends Message>(message: M): TextReturn<M> {
  if ("text" in message && message.text) return { text: message.text, type: "TEXT" } as TextReturn<M>
  if ("caption" in message && message.caption) return { text: message.caption, type: "CAPTION" } as TextReturn<M>

  return { text: null, type: "OTHER" } as TextReturn<M>
}
/**
 * Wraps message metadata into a fake message object compatible with grammy's Message type.
 * @param chatId The ID of the chat the message belongs to.
 * @param messageId The ID of the message.
 * @param from The user who sent the message.
 * @param date The date the message was sent.
 * @returns A fake message object with the specified metadata.
 */
export function createFakeMessage(chatId: number, messageId: number, from: User, date?: Date): Message {
  return {
    from,
    message_id: messageId,
    date: date ? date.getTime() / 1000 : Date.now(),
    chat: {
      id: chatId,
      type: "supergroup",
      title: "NO_TITLE",
    },
  }
}

/**
 * Deletes a sent message after a specified timeout. Useful for sending ephemeral
 * messages that should disappear after a while.
 *
 * Fails silently if the message cannot be deleted (e.g. due to missing permissions),
 * so it can be used without awaiting it.
 *
 * @param message The message to delete or its promise
 * @param timeout Timeout in ms, defaults to 20 seconds
 * @returns a void promise that resolves after the message is deleted (or if the deletion fails)
 */
export async function scheduleDelete(message: MaybePromise<PartialMessage>, timeout = 20000): Promise<void> {
  const msg = await Promise.resolve(message).catch(() => null)
  if (!msg) return
  await wait(timeout)
    .then(() => modules.shared.api.deleteMessage(msg.chat.id, msg.message_id))
    .catch(() => {})
}

export async function ephemeral(ctx: Context, ...args: ReplyParams): Promise<Message | null> {
  const [msg, other, signal] = args

  if (!ctx.from) return null

  const isGroup = ctx.chat?.type === "group" || ctx.chat?.type === "supergroup"
  const options = isGroup
    ? {
        ...other,
        ephemeral_message_parameters: {
          receiver_user_id: ctx.from.id,
        },
      }
    : other

  return await ctx.reply(msg, options, signal).catch((error: unknown) => {
    // the description only: a GrammyError also carries the message
    const reason = error instanceof GrammyError ? error.description : error instanceof Error ? error.name : "unknown"
    logger.warn({ reason, chatId: ctx.chat?.id }, "Could not send an ephemeral message")
    return null
  })
}
