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
}

/**
 * A storage adapter that uses Redis as primary storage, but falls back to in-memory
 * storage if Redis is not available, syncing the in-memory data to Redis once
 * the connection is re-established.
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
  // In-memory cache used when Redis is not available
  private memoryCache: Map<string, T> = new Map()
  // temporary store for keys that need to be deleted once redis is back (a later write takes the key out)
  private deletions: Set<string> = new Set()
  private redisClient: RedisClientType<M, F, S>
  private logger: Logger = defaultLogger

  constructor(private options: RedisFallbackAdapterOptions<T, M, F, S>) {
    const prefix = options.prefix ?? `redis-fb-adapter-${RedisFallbackAdapter.instanceCount++}`
    if (prefix.endsWith(":")) {
      prefix.slice(0, -1)
    }
    this.prefix = prefix
    if (options.redis instanceof EventEmitter) {
      // RedisClient extends event emitter :)
      this.redisClient = options.redis
    } else {
      this.redisClient = createClient(options.redis)
      void this.redisClient.connect()
    }

    this.redisClient.on("ready", () => {
      void this.flushMemoryCache()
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

  private stringify(obj: T): string {
    return JSON.stringify(obj)
  }

  private getKey(k: string): string {
    return `${this.prefix}:${k}`
  }

  /** Whether Redis is reachable. While it is not, entries stored in Redis read as missing. */
  ready(): boolean {
    return this.redisClient.isOpen && this.redisClient.isReady
  }

  /**
   * Flush the in-memory cache to Redis. Called automatically when the Redis
   * connection is re-established.
   */
  private async flushMemoryCache() {
    // Everything is sent now, ahead of any later command, and forgotten only once Redis has it: the connection can drop
    // again meanwhile, and what is left waits for the next one.
    const results = await Promise.allSettled([
      ...Array.from(this.memoryCache, async ([key, value]) => {
        await this._write(key, value)
        if (this.memoryCache.get(key) === value) this.memoryCache.delete(key)
      }),
      ...Array.from(this.deletions, async (key) => {
        await this._delete(key)
        this.deletions.delete(key)
      }),
    ])
    const failure = results.find((result) => result.status === "rejected")
    if (failure) this.logger.error({ err: failure.reason }, `[STORAGE_ADAPTER(${this.prefix})] sync incomplete`)
  }

  /**
   * Writes a value to Redis.
   *
   * Sets an expiry if ttl is set in options.
   * @param key The key to write to.
   * @param value The value to write.
   */
  private async _write(key: string, value: T) {
    const { ttl: option } = this.options
    const ttl = typeof option === "function" ? option(value) : option
    // One command: an entry never stays without its expiry
    await this.redisClient.set(this.getKey(key), this.stringify(value), ttl ? { EX: ttl } : undefined)
  }

  /**
   * Deletes a key from Redis.
   * @param key The key to delete.
   */
  private async _delete(key: string) {
    await this.redisClient.del(this.getKey(key))
  }

  async read(key: string): Promise<T | undefined> {
    if (this.ready()) {
      const v = await this.redisClient.get(this.getKey(key))
      return v ? this.parse(v) : undefined
    } else {
      return this.memoryCache.get(key)
    }
  }

  async write(key: string, value: T): Promise<void> {
    if (this.ready() && (await this.applied(key, () => this._write(key, value)))) return
    this.memoryCache.set(key, value)
    // Written again after a deletion: the reconnection must not delete it
    this.deletions.delete(key)
  }

  async delete(key: string): Promise<void> {
    if (this.ready() && (await this.applied(key, () => this._delete(key)))) return
    // Queued even when found in memory: Redis may hold an older value of the key
    this.memoryCache.delete(key)
    this.deletions.add(key)
  }

  /** Runs a change on Redis. Returns false when the connection drops before the answer. */
  private async applied(key: string, change: () => Promise<void>): Promise<boolean> {
    // Older than this change, if a sync left them behind
    this.memoryCache.delete(key)
    this.deletions.delete(key)
    try {
      await change()
      return true
    } catch (error) {
      if (this.ready()) throw error
      return false
    }
  }

  async has(key: string): Promise<boolean> {
    if (this.ready()) {
      return (await this.redisClient.exists(this.getKey(key))) > 0
    } else {
      return this.memoryCache.has(key)
    }
  }
}
