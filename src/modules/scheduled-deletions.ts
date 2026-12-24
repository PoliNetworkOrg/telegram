import { GrammyError } from "grammy"
import { Module } from "@/lib/modules"
import { logger } from "@/logger"
import { redis } from "@/redis"
import type { ModuleShared } from "@/utils/types"
import { withTimeout } from "@/utils/wait"

/** Sorted set of `chatId:messageId`, scored by the time (ms) the message is due for deletion. */
const KEY = "scheduled-deletions"
const POLL_INTERVAL_MS = 1_000
const RETRY_DELAY_MS = 30_000
const STORE_TIMEOUT_MS = 2_000
const BATCH_SIZE = 50

type DeletionsRedis = {
  zAdd(key: string, member: { score: number; value: string }): Promise<unknown>
  zRangeByScore(
    key: string,
    min: number,
    max: number,
    options: { LIMIT: { offset: number; count: number } }
  ): Promise<string[]>
  zRem(key: string, member: string): Promise<unknown>
}

/**
 * Deletes the bot's temporary messages when they expire. Deadlines live in Redis, so messages that
 * expire while the bot is down are deleted when it starts again.
 */
export class ScheduledDeletions extends Module<ModuleShared> {
  private timer: ReturnType<typeof setInterval> | null = null
  private flushing: Promise<void> | null = null
  private storeAvailable = true

  constructor(private readonly store: DeletionsRedis = redis) {
    super()
  }

  /** Never throws: without Redis the deletion is kept in memory and is lost if the bot restarts. */
  async schedule(chatId: number, messageId: number, delayMs: number): Promise<void> {
    const value = `${chatId}:${messageId}`
    try {
      await withTimeout(this.store.zAdd(KEY, { score: Date.now() + delayMs, value }), STORE_TIMEOUT_MS)
    } catch (error) {
      logger.warn({ error, chatId, messageId }, "[ScheduledDeletions] cannot store deletion, keeping it in memory")
      setTimeout(() => {
        void this.delete(chatId, messageId).then((done) => {
          if (!done) return this.schedule(chatId, messageId, RETRY_DELAY_MS)
        })
      }, delayMs).unref()
    }
  }

  override start() {
    this.timer ??= setInterval(() => void this.flush(), POLL_INTERVAL_MS)
    void this.flush()
  }

  override async stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.flushing
  }

  /** Concurrent calls share one run. */
  private flush(): Promise<void> {
    this.flushing ??= this.deleteDue().finally(() => {
      this.flushing = null
    })
    return this.flushing
  }

  private async deleteDue(): Promise<void> {
    try {
      const due = await withTimeout(
        this.store.zRangeByScore(KEY, 0, Date.now(), { LIMIT: { offset: 0, count: BATCH_SIZE } }),
        STORE_TIMEOUT_MS
      )
      for (const value of due) {
        const [chatId, messageId] = value.split(":").map(Number)
        const done = await this.delete(chatId, messageId)
        await withTimeout(
          done ? this.store.zRem(KEY, value) : this.store.zAdd(KEY, { score: Date.now() + RETRY_DELAY_MS, value }),
          STORE_TIMEOUT_MS
        )
      }
      this.storeAvailable = true
    } catch (error) {
      // Polling is frequent: report an outage once, not on every tick.
      if (this.storeAvailable) logger.warn({ error }, "[ScheduledDeletions] Redis unavailable, deletions are delayed")
      this.storeAvailable = false
    }
  }

  /** Returns false when the deletion should be tried again later. */
  private async delete(chatId: number, messageId: number): Promise<boolean> {
    try {
      await this.shared.api.deleteMessage(chatId, messageId)
      return true
    } catch (error) {
      if (
        error instanceof GrammyError &&
        error.error_code >= 400 &&
        error.error_code < 500 &&
        error.error_code !== 429
      ) {
        // A moderator may have deleted it first.
        if (error.description.includes("message to delete not found")) return true
        logger.error({ error, chatId, messageId }, "[ScheduledDeletions] Telegram refused to delete the message")
        return true
      }
      logger.warn({ error, chatId, messageId }, "[ScheduledDeletions] deletion failed, retrying later")
      return false
    }
  }
}
