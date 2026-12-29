import type { Context } from "grammy"
import type { ChatPermissions, Message } from "grammy/types"

export function padChatId(chatId: number): number {
  if (chatId < 0) return chatId

  const str = chatId.toString()
  if (str.length === 13) return -chatId

  const padding = `1${"0".repeat(12 - str.length)}`

  // Prepend the padding to the input string
  return parseInt(`-${padding}${chatId}`, 10)
}

export function stripChatId(chatId: number): number {
  if (chatId > 0) return chatId
  const positive = -chatId

  const str = positive.toString()
  if (str.length < 13) return positive
  return parseInt(str.slice(1), 10)
}

export const RestrictPermissions: Record<string, ChatPermissions> = {
  mute: {
    can_send_messages: false,
    can_send_audios: false,
    can_send_documents: false,
    can_send_photos: false,
    can_send_videos: false,
    can_send_video_notes: false,
    can_send_voice_notes: false,
    can_send_polls: false,
    can_send_other_messages: false,
  },
  unmute: {
    can_send_messages: true,
    can_send_audios: true,
    can_send_documents: true,
    can_send_photos: true,
    can_send_videos: true,
    can_send_video_notes: true,
    can_send_voice_notes: true,
    can_send_polls: true,
    can_send_other_messages: true,
  },
}

export function groupMessagesByChat(messages: Message[]): Map<number, number[]> {
  const chatsMap = new Map<number, number[]>()
  messages.forEach((msg) => {
    const ids = chatsMap.get(msg.chat.id) ?? []
    ids.push(msg.message_id)
    chatsMap.set(msg.chat.id, ids)
  })

  return chatsMap
}

/**
 * Checks if an update is from a private chat.
 * If chat is undefined (the update is not related to a chat) it returns false
 * @param ctx - the context of the update
 * @returns true if the message is from a private chat, false otherwise
 */
export function isFromPrivateChat(ctx: Context): boolean {
  return ctx.chat?.type === "private"
}

/**
 * Checks if an update is from a group or supergroup chat.
 * * If chat is undefined (the update is not related to a chat) it returns false
 * @param ctx - the context of the update
 * @returns true if the message is from a group or supergroup chat, false otherwise
 */
export function isFromGroupChat(ctx: Context): boolean {
  return ctx.chat?.type === "group" || ctx.chat?.type === "supergroup"
}

/**
 * The message that `msg` explicitly replies to, if any.
 * In a forum topic, Telegram sets `reply_to_message` to the topic's creation message on every message that does not
 * reply to another one: that is not a reply.
 */
export function explicitReply(msg: Message): Message["reply_to_message"] {
  const repliedTo = msg.reply_to_message
  return repliedTo?.forum_topic_created ? undefined : repliedTo
}

/** The link to a message of a supergroup, which only its members can open. */
export function messageUrl(message: Pick<Message, "chat" | "message_id">): string {
  return `https://t.me/c/${stripChatId(message.chat.id)}/${message.message_id}`
}
