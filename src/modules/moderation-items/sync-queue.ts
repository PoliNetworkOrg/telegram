import type { Logger } from "pino"

const BASE_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 5 * 60_000
const FLUSH_INTERVAL_MS = 5_000

export type SyncQueueOptions = {
  /** Sends the item's state as it is now, not as it was when it was added. */
  send: (id: string) => Promise<void>
  /** Whether to stop trying, given how many times it failed. */
  givesUp: (error: unknown, attempts: number) => boolean
  /** The ids still to send, kept for the next start of the bot. */
  saved: {
    load: () => Promise<string[]>
    add: (id: string) => Promise<unknown>
    remove: (id: string) => Promise<unknown>
  }
  logger: Pick<Logger, "warn" | "error">
  now?: () => number
}

type Pending = { attempts: number; dueAt: number }

/**
 * Tells the backend which items changed, retrying with backoff until it knows. Only ids wait here: an item that changes
 * twice during an outage is sent once, in its last state. It lives in memory, because a single instance of the bot
 * runs, and in Redis only so that a restart does not forget it.
 */
export class SyncQueue {
  private readonly now: () => number
  private readonly pending = new Map<string, Pending>()
  /** The pending ids that could not be saved, to save again with the next attempt to send them. */
  private readonly unsaved = new Set<string>()
  private loaded = false
  private stopped = false
  private flushing: Promise<void> | null = null
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly options: SyncQueueOptions) {
    this.now = options.now ?? Date.now
  }

  add(id: string): void {
    this.pending.set(id, { attempts: 0, dueAt: this.now() })
    this.remember(id)
    void this.flush()
  }

  /** Saves the id for the next start of the bot, without sending the item yet. */
  remember(id: string): void {
    this.options.saved.add(id).then(
      () => this.unsaved.delete(id),
      (error: unknown) => {
        if (this.pending.has(id)) this.unsaved.add(id)
        this.options.logger.warn({ err: error, id }, "[ModerationItems] Cannot save a pending update")
      }
    )
  }

  /** Sends what is due; concurrent calls share one run, which also picks up what is added meanwhile. */
  flush(): Promise<void> {
    this.flushing ??= this.sendDue().finally(() => {
      this.flushing = null
    })
    return this.flushing
  }

  private async sendDue(): Promise<void> {
    if (!this.loaded) await this.load()
    for (let next = this.nextDue(); next && !this.stopped; next = this.nextDue()) await this.sendOne(...next)
  }

  private nextDue(): [string, Pending] | undefined {
    const now = this.now()
    return this.pending.entries().find(([, { dueAt }]) => dueAt <= now)
  }

  private async load(): Promise<void> {
    try {
      for (const id of await this.options.saved.load())
        if (!this.pending.has(id)) this.pending.set(id, { attempts: 0, dueAt: this.now() })
      this.loaded = true
    } catch (error) {
      this.options.logger.warn({ err: error }, "[ModerationItems] Cannot load the pending updates, retrying")
    }
  }

  private async sendOne(id: string, entry: Pending): Promise<void> {
    try {
      await this.options.send(id)
    } catch (error) {
      const attempts = entry.attempts + 1
      if (!this.options.givesUp(error, attempts)) {
        this.options.logger.warn({ err: error, id, attempts }, "[ModerationItems] Cannot send an update, retrying")
        const dueAt = this.now() + Math.min(BASE_BACKOFF_MS * 2 ** (attempts - 1), MAX_BACKOFF_MS)
        if (this.pending.get(id) === entry) this.pending.set(id, { attempts, dueAt })
        if (this.unsaved.has(id)) this.remember(id)
        return
      }
      this.options.logger.error({ err: error, id, attempts }, "[ModerationItems] Gave up sending an update")
    }
    // Added again while it was being sent: the state that was sent may be the older one.
    if (this.pending.get(id) !== entry) return
    this.pending.delete(id)
    this.unsaved.delete(id)
    await this.options.saved.remove(id).catch((error: unknown) => {
      this.options.logger.warn({ err: error, id }, "[ModerationItems] Cannot forget a sent update")
    })
  }

  start(): void {
    this.stopped = false
    this.timer ??= setInterval(() => void this.flush(), FLUSH_INTERVAL_MS)
    void this.flush()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    await this.flushing
  }
}
