import type { Filter } from "grammy"
import type { Message } from "grammy/types"
import ssdeep from "ssdeep.js"
import { logger } from "@/logger"
import { modules } from "@/modules"
import { automaticModerator, Moderation } from "@/modules/moderation"
import { writeAgainNotice } from "@/modules/moderation/restriction"
import { measureForkDuration, type TelemetryContextFlavor, TrackedMiddleware } from "@/modules/telemetry"
import { redis } from "@/redis"
// import { defer } from "@/utils/deferred-middleware"
import { duration } from "@/utils/duration"
import { fmt, fmtUser } from "@/utils/format"
import { createFakeMessage, ephemeral, getText } from "@/utils/messages"
import { throttle } from "@/utils/throttle"
import type { Context } from "@/utils/types"
import { inspectMessageTrust } from "../message-trust"
import { MessageUserStorage } from "../message-user-storage"
// import { AIModeration } from "./ai-moderation"
import { MULTI_CHAT_SPAM } from "./constants"
import { checkForAllowedLinks } from "./functions"

/**
 * Adds a message to the recent ones of its author and renews their expiry, together: a connection lost in between would
 * leave a list that never expires. Not a `multi()`, which waits for Redis to come back instead of failing at once.
 */
const REMEMBER_MESSAGE_SCRIPT = `
local length = redis.call("rpush", KEYS[1], ARGV[1])
redis.call("expire", KEYS[1], ARGV[2])
return length
`

export type WhitelistType = {
  role: "creator" | "admin" | "user"
}

type ModerationFlavor<C extends Context> = C & {
  whitelisted?: WhitelistType
}
type ModerationContext<C extends Context> = Filter<ModerationFlavor<C>, "message" | "edited_message">

// grammY expands "::url" to message and channel_post only, so edits must be listed explicitly:
// otherwise a message can be edited to add a forbidden link after it passed the check (#105)
type LinkQuery = "::url" | "::text_link" | "edited_message::url" | "edited_message::text_link"
const LINK_QUERIES: LinkQuery[] = ["::url", "::text_link", "edited_message::url", "edited_message::text_link"]

const debouncedError = throttle((error: unknown, msg: string) => {
  logger.error({ error }, msg)
}, 1000 * 60)

/**
 * # Auto-Moderation stack
 * ## Handles automatic message moderation.
 *
 * This stack contains middlewares for various automatic message deletion policies.
 * Things like automatic URL detection, harmful content, spam, should all be handled here.
 *
 * ### current features:
 * - [x] Links handler
 * - [x] Harmful content handler
 * - [x] Multichat spam handler for similar messages
 * - [x] Avoid deletion for messages explicitly allowed by Direttivo or from privileged users
 */
export class AutoModerationStack<C extends TelemetryContextFlavor<Context>> extends TrackedMiddleware<
  ModerationFlavor<C>
> {
  // AI moderation instance
  // private aiModeration: AIModeration<C> = new AIModeration<C>()

  constructor() {
    super("auto_moderation_stack")
    const filtered = this.composer
      .on(["message", "edited_message"])
      .fork() // fork the processing, this stack executes in parallel to the rest of the bot
      .use(measureForkDuration("auto_moderation_total_duration")) // track total duration of the stack
      .filter(async (ctx) => {
        if (ctx.from.id === ctx.me.id) return false // skip messages from the bot itself
        const whitelistType = await this.isWhitelisted(ctx)
        if (whitelistType) {
          // creators can skip moderation entirely
          if (whitelistType.role === "creator") return false
          ctx.whitelisted = whitelistType
        }
        return true
      }) // skip if the message is whitelisted

    // register all middlewares
    filtered
      .on(LINK_QUERIES)
      .fork()
      .use(measureForkDuration("auto_moderation_link_duration"))
      .use((ctx) => this.linkHandler(ctx))
    filtered
      .on(["message:text", "message:media"])
      .fork()
      .use(measureForkDuration("auto_moderation_multichat_duration"))
      .use((ctx) => this.multichatSpamHandler(ctx))
  }

  /**
   * Checks if the message should be ignored by the moderation stack.
   *
   * TODO: implement a proper whitelist system
   * - [x] check if the user is privileged (admin, mod, etc)
   * - [x] check if the message is explicitly allowed by Direttivo (e.g. via a command)
   * - [ ] check if the chat allows specific types of content (?)
   *
   * @param ctx The context of the message
   * @returns WT {@link WhitelistType} if there is a whitelisted user, `null` otherwise
   */
  private async isWhitelisted(ctx: ModerationContext<C>): Promise<WhitelistType | null> {
    const trust = await inspectMessageTrust(ctx)
    if (trust.status === "unavailable") {
      debouncedError(trust.error, "Error checking whitelist status in auto-moderation")
      return null
    }
    return trust.status === "trusted" ? { role: trust.role } : null
  }

  /**
   * Handles messages containing links.
   * If a link is not allowed, deletes the message and mutes the user for 1 minute, unless a stricter or longer
   * restriction is in force.
   */
  private async linkHandler(ctx: Filter<ModerationContext<C>, LinkQuery>) {
    const message = ctx.msg
    // extract all links from the message, might be inside entities, or inside the message text body.
    // `url` entities are part of the text, but on their own they are read whole, as Telegram opens them
    const links = ctx
      .entities(["text_link", "url"])
      .map((e) => (e.type === "text_link" ? e.url : e.text))
      .concat([getText(message).text])

    const allowed = await checkForAllowedLinks(links)
    if (allowed) return

    if (ctx.whitelisted) {
      // no mod action
      if (ctx.whitelisted.role === "user") {
        // log the grant usage
        await modules.get("tgLogger").grants({
          action: "USAGE",
          from: ctx.from,
          chat: ctx.chat,
          message,
        })
      }
      return
    }

    const res = await Moderation.mute(
      ctx.from,
      ctx.chat,
      automaticModerator(ctx.me),
      duration.zod.parse("1m"), // 1 minute
      [message],
      "Shared link not allowed"
    )

    void ephemeral(
      ctx,
      res.isOk()
        ? fmt(({ b }) => [
            b`${fmtUser(ctx.from)}`,
            "The link you shared is not allowed.",
            "Please refrain from sharing links that could be considered spam",
          ])
        : res.error.fmtError
    )
  }

  /**
   * Handles messages sent to multiple chats with similar content: deletes them and mutes the user in each chat, unless a
   * stricter or longer restriction is in force there.
   */
  private async multichatSpamHandler(ctx: Filter<ModerationContext<C>, "message:text" | "message:media">) {
    if (ctx.from.is_bot || ctx.whitelisted) return
    const { text } = getText(ctx.message)
    if (text === null) return
    if (text.length < MULTI_CHAT_SPAM.LENGTH_THR) return // skip because too short
    const key = `moderation:multichatspam:${ctx.from.id}` // the key is unique for each user
    const hash = ssdeep.digest(text) // hash to compute message similarity
    let range: string[] = []
    try {
      const length = await redis.eval(REMEMBER_MESSAGE_SCRIPT, {
        keys: [key],
        arguments: [`${hash}|${ctx.chat.id}|${ctx.message.message_id}`, String(MULTI_CHAT_SPAM.EXPIRY)],
      })
      // triggered when more than 3 messages have been sent within EXPIRY seconds of each other
      if (Number(length) >= 3) range = await redis.lRange(key, 0, -2) // get all but the last
    } catch (error) {
      debouncedError(error, "Multichat spam check skipped, Redis is unavailable")
      return
    }

    if (range.length > 0) {
      const similarMessages: Message[] = await Promise.all(
        range
          .map((r) => r.split("|"))
          .map(([hash, chatId, messageId]) => ({
            hash,
            chatId: Number(chatId),
            messageId: Number(messageId),
          }))
          .filter((v) => ssdeep.similarity(v.hash, hash) > MULTI_CHAT_SPAM.SIMILARITY_THR)
          .map(async (v) => {
            const msg = await MessageUserStorage.getInstance().get(v.chatId, v.messageId)
            const message = createFakeMessage(v.chatId, v.messageId, ctx.from, msg?.timestamp)
            return message
          })
      )

      if (similarMessages.length === 0) return
      similarMessages.push(ctx.message)

      const muteDuration = duration.zod.parse(MULTI_CHAT_SPAM.MUTE_DURATION)

      const res = await Moderation.multiChatSpam(ctx.from, similarMessages, muteDuration)
      if (res.isErr()) {
        logger.error({ error: res.error }, "Cannot execute moderation action for MULTI_CHAT_SPAM")
        return
      }

      const kept = res.value.kept.find(({ chatId }) => chatId === ctx.chat.id)
      const writeAgain = writeAgainNotice(kept, "Try again in 5 minutes.")
      void ephemeral(
        ctx,
        fmt(
          ({ i, b, n }) => [
            i`Message for ${fmtUser(ctx.from)}.`,
            b`⚠️ Your message was detected as potential spam and has been deleted.`,
            n`Please avoid sending similar messages to multiple groups/topics in a short period of time.${writeAgain ? ` ${writeAgain}` : ""}`,
          ],
          { sep: "\n" }
        )
      )
    }
  }
}
