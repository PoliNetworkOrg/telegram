import { Point } from "@influxdata/influxdb-client"
import { TRPCClientError } from "@trpc/client"
import { Context as GrammyContext } from "grammy"
import type { MessageEntity, Update, User } from "grammy/types"
import { SuperJSON } from "superjson"
import { backendFor, serviceBackend } from "@/backend"
import { type CallbackCtx, MenuGenerator } from "@/lib/menu"
import { Module } from "@/lib/modules"
import { RedisFallbackAdapter } from "@/lib/redis-fallback-adapter"
import { logger } from "@/logger"
import { MessageUserStorage } from "@/middlewares/message-user-storage"
import { redis } from "@/redis"
import { stripChatId } from "@/utils/chat"
import { KeyedQueue } from "@/utils/keyed-queue"
import { seal, unseal } from "@/utils/seal"
import type { Context, ModuleShared } from "@/utils/types"
import type { InfluxClient } from "../telemetry/influxdb"
import type { TgLogger } from "../tg-logger"
import { ITEM_MENU, type ModerationItem, type PressAnswer, type PressRequest } from "./contract"
import { applyChange, type ItemChange, type NewItem, plainFeedback } from "./item"
import { SyncQueue } from "./sync-queue"

export type { ItemChange, NewItem } from "./item"

/** The card in the log group. `text` is needed only where the buttons append their outcome to it. */
type Card = { messageId: number; text?: string; entities?: MessageEntity[] }
type ItemRecord = { item: ModerationItem; card: Card }
/** As kept in Redis: sealed, because it holds names and messages. */
type StoredRecord = { keepUntil: number; sealed: string }
type Who = Parameters<typeof applyChange>[2]
/** A change not recorded yet; `misses` counts the times its item was not there. */
type WaitingChange = { change: ItemChange; who: Who; at: Date; misses: number }

const SEAL_PURPOSE = "moderation-item"
const PENDING_KEY = "moderation-item-sync:pending"
/** An ended item stays only as long as it may take to tell the backend. */
const ENDED_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** A record missing right after a Redis outage may still be on its way there from memory. */
const MISSING_RECORD_ATTEMPTS = 3
const RETRY_INTERVAL_MS = 5_000
/** About a minute: a button can be pressed before its card is recorded, but a card older than this module never is. */
const MISSING_ITEM_ATTEMPTS = 12

class MissingRecordError extends Error {}

/** Not in the published types yet, see `contract.ts`. */
const itemsBackend = serviceBackend as unknown as {
  tg: { moderation: { sync: { mutate(item: ModerationItem): Promise<{ stored: boolean }> } } }
}

function givesUp(error: unknown, attempts: number): boolean {
  if (error instanceof MissingRecordError) return attempts >= MISSING_RECORD_ATTEMPTS
  if (!(error instanceof TRPCClientError)) return false
  const code: unknown = error.data?.code
  // Refused for what it is. A backend that does not know the procedure yet answers NOT_FOUND, and is worth waiting for.
  return code === "BAD_REQUEST" || code === "PARSE_ERROR"
}

/** The contexts made by {@link ModerationItems.press}, to tell them from real button presses. */
const dashboardPresses = new WeakSet<object>()

/**
 * The cards waiting for a moderator, shared with the dashboard. The menus stay in charge of what a button does: this
 * keeps what the dashboard shows about each card, sends it to the backend whenever it changes, and presses the card's
 * buttons for moderators who are there. A card posted before this existed has no item, and works as it always did.
 */
export class ModerationItems extends Module<ModuleShared, { tgLogger: TgLogger; influx: InfluxClient }> {
  private records = new RedisFallbackAdapter<StoredRecord>({
    redis,
    logger,
    prefix: "moderation-item",
    ttl: ({ keepUntil }) => Math.max(60, Math.ceil((keepUntil - Date.now()) / 1000)),
  })
  /** One change at a time on each item. */
  private changes = new KeyedQueue()
  /** What the buttons changed and is still to record, by item: the action has run, so it must not be lost. */
  private waiting = new Map<string, WaitingChange[]>()
  private retryTimer: ReturnType<typeof setInterval> | null = null
  private sync = new SyncQueue({
    send: (id) => this.send(id),
    givesUp,
    saved: {
      load: () => redis.sMembers(PENDING_KEY),
      add: (id) => redis.sAdd(PENDING_KEY, id),
      remove: (id) => redis.sRem(PENDING_KEY, id),
    },
    logger,
  })

  /** Records a card just posted. Never throws: the card works without its item. */
  async open(item: NewItem, card: Card): Promise<void> {
    try {
      const cardUrl = `https://t.me/c/${stripChatId(this.getModule("tgLogger").groupId)}/${card.messageId}`
      const opened: ItemRecord = { item: { ...item, version: 1, cardUrl, done: [], resolution: null }, card }
      // The card is already in the group: someone may have pressed a button before this.
      await this.changes.run(item.id, () => this.applyWaiting(item.id, opened, true))
    } catch (error) {
      logger.error({ err: error, kind: item.kind }, "[ModerationItems] Cannot record a card for the dashboard")
    }
  }

  /** Records what a button changed; `ctx` says who pressed it, and from where. Never throws: it retries on its own. */
  async settle(id: string, change: ItemChange, ctx: { from: User }): Promise<void> {
    await this.change(id, change, { by: ctx.from, via: dashboardPresses.has(ctx) ? "dashboard" : "telegram" })
  }

  /** Presses a card's button for a moderator in the dashboard: the same code, checks and queue as in Telegram. */
  async press({ itemId, action, actor }: PressRequest): Promise<PressAnswer> {
    const record = await this.read(itemId)
    if (!record) return { status: this.records.ready() ? "gone" : "unavailable", message: null, item: null }
    const from = await moderatorUser(actor)
    if (!from) return { status: "refused", message: "Connect your Telegram account first", item: record.item }

    const ctx = this.dashboardContext(record, from)
    const startedAt = Date.now()
    try {
      const { kind } = record.item
      const outcome = await MenuGenerator.getInstance<Context>().pressButton(ITEM_MENU[kind], itemId, action, ctx)
      if (outcome.status === "gone") {
        // Decided by an earlier press, and most likely recorded with it.
        await ctx.editMessageReplyMarkup().catch(() => {})
        await this.change(itemId, { outcome: "handled" }, { by: null, via: "telegram" })
      }
      const answer = {
        status: outcome.status === "done" && !outcome.changed ? "refused" : outcome.status,
        message: outcome.status === "done" ? plainFeedback(outcome.feedback) : null,
        item: await this.itemAfterPress(itemId),
      } satisfies PressAnswer
      logger.info(
        { itemId, kind, action, moderatorId: from.id, status: answer.status },
        "[ModerationItems] Button pressed from the dashboard"
      )
      return answer
    } catch (error) {
      logger.error({ err: error, itemId, action }, "[ModerationItems] A button pressed from the dashboard failed")
      return { status: "refused", message: "Something went wrong, try again", item: record.item }
    } finally {
      ctx.point.intField("duration", Date.now() - startedAt)
      this.getModule("influx").writePoint(ctx.point)
    }
  }

  override start() {
    this.sync.start()
    this.retryTimer ??= setInterval(() => {
      for (const id of this.waiting.keys()) void this.changes.run(id, () => this.recordWaiting(id))
    }, RETRY_INTERVAL_MS)
  }

  override async stop() {
    if (this.retryTimer) clearInterval(this.retryTimer)
    this.retryTimer = null
    await this.sync.stop()
  }

  /** The button has run, whatever happens here: without the item, the backend learns the outcome from its own update. */
  private async itemAfterPress(id: string): Promise<ModerationItem | null> {
    try {
      return (await this.read(id))?.item ?? null
    } catch (error) {
      logger.warn({ err: error, id }, "[ModerationItems] Cannot read an item after a press")
      return null
    }
  }

  private async change(id: string, change: ItemChange, who: Who): Promise<void> {
    const waiting = this.waiting.get(id) ?? []
    this.waiting.set(id, [...waiting, { change, who, at: new Date(), misses: 0 }])
    await this.changes.run(id, () => this.recordWaiting(id))
  }

  /** Records the changes waiting for an item, or leaves them for the next attempt. Runs in the item's queue. */
  private async recordWaiting(id: string): Promise<void> {
    if (!this.waiting.has(id)) return
    try {
      const record = await this.read(id)
      if (record) await this.applyWaiting(id, record)
      else if (this.records.ready())
        this.keepWaiting(id, (entry) => {
          entry.misses += 1
          return entry.misses < MISSING_ITEM_ATTEMPTS
        })
    } catch (error) {
      logger.error({ err: error, id }, "[ModerationItems] Cannot record what a button changed, retrying")
    }
  }

  private async applyWaiting(id: string, record: ItemRecord, isNew = false): Promise<void> {
    const applied = new Set(this.waiting.get(id))
    let { item } = record
    for (const { change, who, at } of applied) item = applyChange(item, change, who, at) ?? item
    if (isNew || item !== record.item) await this.save({ ...record, item })
    this.keepWaiting(id, (entry) => !applied.has(entry))
  }

  private keepWaiting(id: string, keep: (entry: WaitingChange) => boolean): void {
    const kept = (this.waiting.get(id) ?? []).filter(keep)
    if (kept.length > 0) this.waiting.set(id, kept)
    else this.waiting.delete(id)
  }

  private async save(record: ItemRecord): Promise<void> {
    const { item } = record
    // Before the record too: a bot that stops between the two must still send it at its next start.
    this.sync.remember(item.id)
    await this.records.write(item.id, {
      keepUntil: item.resolution ? Date.now() + ENDED_TTL_MS : item.expiresAt.getTime(),
      sealed: seal(SEAL_PURPOSE, SuperJSON.stringify(record)),
    })
    this.sync.add(item.id)
  }

  private async read(id: string): Promise<ItemRecord | null> {
    const stored = await this.records.read(id)
    if (!stored) return null
    try {
      return SuperJSON.parse<ItemRecord>(unseal(SEAL_PURPOSE, stored.sealed))
    } catch (error) {
      // Sealed with an earlier bot token: it can never be read again, so the item counts as lost.
      logger.error({ err: error, id }, "[ModerationItems] Cannot open a record, forgetting it")
      await this.records.delete(id)
      return null
    }
  }

  private async send(id: string): Promise<void> {
    const record = await this.read(id)
    if (record) await itemsBackend.tg.moderation.sync.mutate(record.item)
    else if (this.records.ready()) throw new MissingRecordError(`Item ${id} has no record`)
    else throw new Error("Redis is not ready")
  }

  /** The update Telegram would send if `from` had pressed a button of the card. */
  private dashboardContext({ item, card }: ItemRecord, from: User): CallbackCtx<Context> {
    const { api, botInfo } = this.shared
    const update: Update = {
      update_id: 0,
      callback_query: {
        id: "dashboard",
        chat_instance: "dashboard",
        from,
        data: "dashboard",
        message: {
          message_id: card.messageId,
          date: Math.floor(item.openedAt.getTime() / 1000),
          chat: { id: this.getModule("tgLogger").groupId, type: "supergroup", title: "" },
          from: botInfo,
          text: card.text ?? "",
          entities: card.entities,
        },
      },
    }
    const ctx = new GrammyContext(update, api, botInfo) as unknown as CallbackCtx<Context>
    ctx.backend = backendFor(from)
    ctx.point = new Point("tg_update").timestamp(new Date()).tag("update_type", "dashboard_press")
    ctx.stackTimes = {}
    dashboardPresses.add(ctx)
    return ctx
  }
}

/** The moderator as Telegram knows them: every action runs, and is logged, as theirs. */
async function moderatorUser({ telegramId, displayName }: PressRequest["actor"]): Promise<User | null> {
  const id = Number(telegramId)
  if (telegramId === null || !Number.isSafeInteger(id) || id <= 0) return null
  const stored = await MessageUserStorage.getInstance().getStoredUser(id)
  return stored ?? { id, is_bot: false, first_name: displayName }
}
