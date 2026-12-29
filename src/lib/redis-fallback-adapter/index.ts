import { EventEmitter } from "node:events"
import type { StorageAdapter } from "grammy"
import type { LogFn } from "pino"
import type { RedisClientOptions, RedisClientType, RedisFunctions, RedisModules, RedisScripts } from "redis"
import { createClient } from "redis"
import sjs from "secure-json-parse"
import type { ZodType } from "zod"

interface Logger {
  info: LogFn
  error: LogFn
}
const defaultLogger: Logger = {
  info: console.log,
  error: console.error,
}

/**
 * Options for RedisFallbackAdapter
 */
interface RedisFallbackAdapterOptions<T, M extends RedisModules, F extends RedisFunctions, S extends RedisScripts> {
  /** Redis client instance, or options to create one */
  redis: RedisClientType<M, F, S> | RedisClientOptions<M, F, S>
  /** Time to live for each entry in seconds, or how to tell it from the entry; uses redis' EX option */
  ttl?: number | ((value: T) => number)
  /**
   * Prefix for each key stored in redis, to avoid collisions, if not provided a
   * default one will be used to ensure uniqueness across multiple instances
   */
  prefix?: string
  /** Optional zod schema to validate data read from redis */
  zType?: ZodType<T>
  /** Optional custom logger, compatible with defaults to console */
  logger?: Logger
  /** Fail reads during an outage when a missing value would have a different meaning. */
  requireRedisForRead?: boolean
}

/** A value to store until `expiresAt`, in ms, or a deletion: a change that expired from the start. */
type Change = { json: string; expiresAt: number }
const SYNC_RETRY_DELAY_MS = 5000

/**
 * A storage adapter that uses Redis as primary storage, but falls back to in-memory
 * storage if Redis is not available or refuses a change (e.g. it is still loading its data), syncing the in-memory
 * data to Redis as soon as it accepts it.
 *
 * _Compatible with grammy's StorageAdapter interface_
 */
export class RedisFallbackAdapter<
  T,
  M extends RedisModules = RedisModules,
  F extends RedisFunctions = RedisFunctions,
  S extends RedisScripts = RedisScripts,
> implements StorageAdapter<T>
{
  private static instanceCount = 0
  private prefix: string
  /** The latest change of each key that Redis does not have yet. Empty while all is well. */
  private pending: Map<string, Change> = new Map()
  private syncing = false
  /** Whether the last sync left something behind, to report it only once. */
  private syncFailed = false
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private redisClient: RedisClientType<M, F, S>
  private logger: Logger

  constructor(private options: RedisFallbackAdapterOptions<T, M, F, S>) {
    const prefix = options.prefix ?? `redis-fb-adapter-${RedisFallbackAdapter.instanceCount++}`
    if (prefix.endsWith(":")) {
      prefix.slice(0, -1)
    }
    this.prefix = prefix
    this.logger = options.logger ?? defaultLogger
    if (options.redis instanceof EventEmitter) {
      // RedisClient extends event emitter :)
      this.redisClient = options.redis
    } else {
      this.redisClient = createClient(options.redis)
      void this.redisClient.connect()
    }

    this.redisClient.on("ready", () => {
      void this.sync()
    })
    this.redisClient.on("end", () => {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    })
  }

  private parse(str: string): T | undefined {
    try {
      const parsed = sjs.parse(str) as T
      if (this.options.zType) {
        return this.options.zType.parse(parsed)
      }
      return parsed
    } catch (err) {
      this.logger.error({ err }, `[STORAGE_ADAPTER(${this.prefix})] error while parsing read`)
      return undefined
    }
  }

  private getKey(k: string): string {
    return `${this.prefix}:${k}`
  }

  /** Whether Redis is reachable. While it is not, only the entries still in memory are found. */
  ready(): boolean {
    return this.redisClient.isOpen && this.redisClient.isReady
  }

  /**
   * Sends all pending changes to Redis: when the connection is established, and again later if some were refused.
   * Commands keep their order on the connection, so a change made meanwhile always lands after the ones sent here.
   */
  private async sync() {
    if (this.syncing || this.pending.size === 0 || !this.ready()) return
    this.syncing = true
    const results = await Promise.allSettled(Array.from(this.pending, ([key, change]) => this.send(key, change)))
    this.syncing = false

    const failure = results.find((result) => result.status === "rejected")
    if (failure && !this.syncFailed)
      this.logger.error({ err: failure.reason }, `[STORAGE_ADAPTER(${this.prefix})] sync incomplete, retrying`)
    this.syncFailed = failure !== undefined
    if (this.pending.size > 0) this.syncLater()
  }

  private syncLater() {
    // Without a connection there is nothing to wait for: the next one starts a sync
    if (this.retryTimer || !this.ready()) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      void this.sync()
    }, SYNC_RETRY_DELAY_MS)
    this.retryTimer.unref()
  }

  /** Sends a change to Redis, which is pending until Redis has it or a newer one replaces it. */
  private async send(key: string, change: Change) {
    const ttl = Math.ceil((change.expiresAt - Date.now()) / 1000)
    if (ttl <= 0) await this.redisClient.del(this.getKey(key))
    // One command: an entry never stays without its expiry
    else await this.redisClient.set(this.getKey(key), change.json, Number.isFinite(ttl) ? { EX: ttl } : undefined)
    if (this.pending.get(key) === change) this.pending.delete(key)
  }

  private async apply(key: string, change: Change) {
    this.pending.set(key, change)
    if (!this.ready()) return
    // Whatever the reason, the change is safe in memory
    await this.send(key, change).catch(() => this.syncLater())
  }

  /** The pending value of a key, null if it is pending deletion or expired, undefined if Redis has the last word. */
  private readPending(key: string): string | null | undefined {
    const change = this.pending.get(key)
    return change && (change.expiresAt > Date.now() ? change.json : null)
  }

  async read(key: string): Promise<T | undefined> {
    const ready = this.ready()
    if (!ready && this.options.requireRedisForRead) throw new Error(`Redis storage ${this.prefix} is unavailable`)
    let json = this.readPending(key)
    if (json === undefined && ready) json = await this.redisClient.get(this.getKey(key))
    return json ? this.parse(json) : undefined
  }

  async write(key: string, value: T): Promise<void> {
    const { ttl: option } = this.options
    const ttl = typeof option === "function" ? option(value) : option
    // The time spent in memory counts too
    const expiresAt = ttl ? Date.now() + ttl * 1000 : Number.POSITIVE_INFINITY
    await this.apply(key, { json: JSON.stringify(value), expiresAt })
  }

  async delete(key: string): Promise<void> {
    await this.apply(key, { json: "", expiresAt: 0 })
  }

  async has(key: string): Promise<boolean> {
    const json = this.readPending(key)
    if (json !== undefined) return json !== null
    return this.ready() && (await this.redisClient.exists(this.getKey(key))) > 0
  }
}
