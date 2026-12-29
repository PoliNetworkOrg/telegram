import type { Message, User } from "grammy/types"
import { stripChatId } from "@/utils/chat"
import { getText } from "@/utils/messages"
import { ITEM_ACTIONS, type ItemAction, type ItemOutcome, type ModerationItem, type Translation } from "./contract"

const DAY_MS = 24 * 60 * 60 * 1000
/** As long as the buttons of a report work. */
const REPORT_TTL_MS = 30 * DAY_MS
/** Bots cannot delete older messages, which is the point of the card. */
const GRANTED_MESSAGE_TTL_MS = 2 * DAY_MS

/** The backend's limits. */
const MAX_NAME = 256
const MAX_TEXT = 4096

/** What the buttons of a card changed: how it ended, or one more action taken on a card that stays open. */
export type ItemChange = { outcome: ItemOutcome } | { done: ItemAction }

/** An item about to be opened: the rest follows from the card. */
export type NewItem = Omit<ModerationItem, "version" | "cardUrl" | "done" | "resolution">

/** Cuts at `max` UTF-16 units, as the backend counts them, without halving an emoji. */
export function cut(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max).replace(/[\ud800-\udbff]$/, "")
}

export function personOf(user: User): ModerationItem["target"] {
  const name = `${user.first_name} ${user.last_name ?? ""}`.trim() || "[no name]"
  return { id: user.id, name: cut(name, MAX_NAME), username: user.username ?? null }
}

export function chatOf(chat: { id: number; title?: string }): ModerationItem["chat"] {
  return { id: chat.id, title: cut(chat.title ?? "", MAX_NAME) }
}

/** An animation is also a document: the more telling name comes first. */
const MEDIA = [
  "photo",
  "video",
  "animation",
  "document",
  "sticker",
  "voice",
  "video_note",
  "audio",
  "contact",
  "poll",
  "location",
  "story",
] as const

function messageOf(message: Message, translation?: Translation): ModerationItem["message"] {
  const { text } = getText(message)
  return {
    text: text === null ? null : cut(text, MAX_TEXT),
    ...(translation === undefined ? {} : { translation }),
    media: MEDIA.find((kind) => kind in message) ?? null,
    sentAt: new Date(message.date * 1000),
    url: `https://t.me/c/${stripChatId(message.chat.id)}/${message.message_id}`,
  }
}

export function reportItem(
  id: string,
  report: { message: Message & { from: User }; reporter: User; translation?: Translation }
): NewItem {
  const now = Date.now()
  return {
    id,
    kind: "report",
    openedAt: new Date(now),
    expiresAt: new Date(now + REPORT_TTL_MS),
    target: personOf(report.message.from),
    chat: chatOf(report.message.chat),
    reporter: personOf(report.reporter),
    message: messageOf(report.message, report.translation),
    review: null,
  }
}

export function grantedMessageItem(id: string, message: Message, from: User): NewItem {
  return {
    id,
    kind: "granted_message",
    openedAt: new Date(),
    expiresAt: new Date(message.date * 1000 + GRANTED_MESSAGE_TTL_MS),
    target: personOf(from),
    chat: chatOf(message.chat),
    reporter: null,
    message: messageOf(message),
    review: null,
  }
}

/** The item after a change, or null when there is nothing to change. */
export function applyChange(
  item: ModerationItem,
  change: ItemChange,
  { by, via }: { by: User | null; via: "telegram" | "dashboard" },
  now = new Date()
): ModerationItem | null {
  const ended = (outcome: ItemOutcome) => ({
    outcome,
    at: now,
    via,
    by: by && { id: by.id, name: personOf(by).name },
  })
  const version = item.version + 1
  if ("done" in change) {
    if (item.done.includes(change.done)) return null
    const done = [...item.done, change.done]
    const finished = ITEM_ACTIONS[item.kind].every((action) => done.includes(action))
    return { ...item, version, done, resolution: finished ? ended("handled") : item.resolution }
  }
  // A press that finds the card already decided does not know how: the first decision stays. A stronger action, instead,
  // replaces a weaker one.
  if (item.resolution && (change.outcome === "handled" || change.outcome === "superseded")) return null
  return { ...item, version, resolution: ended(change.outcome) }
}

const MARKDOWN_LINK = /\[([^\]]+)\]\([^)]*\)/g
const MARKDOWN_BOLD = /(?<!\\)\*/g
const MARKDOWN_ESCAPE = /\\([_*[\]()~`>#+\-=|{}.!\\])/g

/** A button's feedback as plain text: without the leading emoji, and without the MarkdownV2 of the log messages. */
export function plainFeedback(feedback: string | undefined): string | null {
  const text = feedback
    ?.replace(MARKDOWN_LINK, "$1")
    .replace(MARKDOWN_BOLD, "")
    .replace(MARKDOWN_ESCAPE, "$1")
    .replace(/^[^\p{L}\p{N}"“'(]+/u, "")
    .trim()
  return text || null
}
