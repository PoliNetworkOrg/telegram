import { EventEmitter } from "node:events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RedisFallbackAdapter } from "@/lib/redis-fallback-adapter"

/** The part of the Redis client the adapter uses, with a switch for the connection. */
class FakeRedis extends EventEmitter {
  isOpen = true
  isReady = true
  readonly stored = new Map<string, string>()
  /** How many changes to answer before the connection drops. */
  dropsAfter = Number.POSITIVE_INFINITY
  /** Set while Redis answers every command with an error, e.g. while it loads its data. */
  refuses: Error | null = null
  readonly expiries = new Map<string, number | undefined>()
  private answer() {
    if (this.refuses) throw this.refuses
    if (this.dropsAfter-- > 0) return
    this.isReady = false
    throw new Error("Socket closed unexpectedly")
  }
  async set(key: string, value: string, options?: { EX?: number }) {
    this.answer()
    this.expiries.set(key, options?.EX)
    this.stored.set(key, value)
  }
  async del(key: string) {
    this.answer()
    this.stored.delete(key)
  }
  async get(key: string) {
    this.answer()
    return this.stored.get(key) ?? null
  }
  async exists(key: string) {
    return this.stored.has(key) ? 1 : 0
  }
  /** Resolves once the adapter has synced what changed meanwhile. */
  async reconnect(dropsAfter = Number.POSITIVE_INFINITY) {
    this.dropsAfter = dropsAfter
    this.isReady = true
    this.emit("ready")
    await new Promise((resolve) => setImmediate(resolve))
  }
}

function setup(ttl?: number) {
  const redis = new FakeRedis()
  const logger = { info: vi.fn(), error: vi.fn() }
  const adapter = new RedisFallbackAdapter<boolean>({ redis: redis as never, prefix: "test", ttl, logger })
  return { redis, adapter, logger }
}

describe("RedisFallbackAdapter while Redis is down", () => {
  it("keeps a key written again after its deletion", async () => {
    const { redis, adapter } = setup()
    await adapter.write("report", true)
    redis.isReady = false
    await adapter.delete("report")
    await adapter.write("report", true)
    await redis.reconnect()
    expect(await adapter.has("report")).toBe(true)
  })

  it("deletes a key whose last change was a deletion, even if it was written in between", async () => {
    const { redis, adapter } = setup()
    await adapter.write("report", true)
    redis.isReady = false
    await adapter.delete("report")
    await adapter.write("report", true)
    await adapter.delete("report")
    expect(await adapter.has("report")).toBe(false)
    await redis.reconnect()
    expect(await adapter.has("report")).toBe(false)
  })

  it("deletes a key on reconnection when nothing wrote it again", async () => {
    const { redis, adapter } = setup()
    await adapter.write("report", true)
    redis.isReady = false
    await adapter.delete("report")
    await redis.reconnect()
    expect(await adapter.has("report")).toBe(false)
  })
})

describe("RedisFallbackAdapter when the connection drops during a change", () => {
  it("keeps the change in memory and saves it on reconnection", async () => {
    const { redis, adapter } = setup()
    await adapter.write("deleted", true)
    redis.dropsAfter = 0
    await adapter.write("written", true)
    expect(await adapter.has("written")).toBe(true)
    await redis.reconnect()
    redis.dropsAfter = 0
    await adapter.delete("deleted")
    await redis.reconnect()
    expect([...redis.stored.keys()]).toEqual(["test:written"])
  })

  it("resumes an interrupted sync without undoing what changed since", async () => {
    const { redis, adapter } = setup()
    redis.isReady = false
    await adapter.write("first", true)
    await adapter.write("second", false)
    await adapter.write("third", false)
    await redis.reconnect(1)
    expect([...redis.stored.keys()]).toEqual(["test:first"])

    // Back, but the sync fails again: the adapter still holds the old values when newer ones are written.
    await redis.reconnect(0)
    redis.isReady = true
    redis.dropsAfter = Number.POSITIVE_INFINITY
    await adapter.write("second", true)
    await redis.reconnect()
    expect(Object.fromEntries(redis.stored)).toEqual({
      "test:first": "true",
      "test:second": "true",
      "test:third": "false",
    })
  })
})

describe("RedisFallbackAdapter while Redis answers with errors", () => {
  const LOADING = new Error("LOADING Redis is loading the dataset in memory")
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  /** An entry written during an outage, and a Redis that is back but still loading. */
  async function loading() {
    const context = setup()
    context.redis.isReady = false
    await context.adapter.write("offline", true)
    context.redis.refuses = LOADING
    context.redis.isReady = true
    context.redis.emit("ready")
    await vi.advanceTimersByTimeAsync(0)
    return context
  }

  it("keeps its entries readable and syncs them once Redis accepts them", async () => {
    const { redis, adapter, logger } = await loading()
    await adapter.write("meanwhile", false)
    expect(await adapter.read("offline")).toBe(true)
    expect(await adapter.has("offline")).toBe(true)
    expect(await adapter.read("meanwhile")).toBe(false)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(redis.stored.size).toBe(0)
    expect(logger.error).toHaveBeenCalledOnce()

    redis.refuses = null
    await vi.advanceTimersByTimeAsync(5_000)
    expect(Object.fromEntries(redis.stored)).toEqual({ "test:offline": "true", "test:meanwhile": "false" })

    // Nothing is left: Redis has the last word again, and no timer is running.
    redis.stored.set("test:offline", "false")
    expect(await adapter.read("offline")).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("lets the latest change win", async () => {
    const { redis, adapter } = await loading()
    redis.stored.set("test:deleted", "true")
    await adapter.delete("deleted")
    await adapter.write("offline", false)
    expect(await adapter.has("deleted")).toBe(false)
    expect(await adapter.read("offline")).toBe(false)
    redis.refuses = null
    await adapter.delete("offline")
    await vi.advanceTimersByTimeAsync(10_000)
    expect(redis.stored.size).toBe(0)
  })

  it("does not start a sync while another one waits for its answers", async () => {
    const { redis } = await loading()
    redis.refuses = null
    const answers: (() => void)[] = []
    redis.set = () => new Promise<void>((resolve) => answers.push(resolve))
    await vi.advanceTimersByTimeAsync(5_000)
    redis.emit("ready")
    await vi.advanceTimersByTimeAsync(20_000)
    expect(answers).toHaveLength(1)
    answers[0]?.()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(answers).toHaveLength(1)
  })

  it("stops retrying when the client is closed", async () => {
    const { redis } = await loading()
    expect(vi.getTimerCount()).toBe(1)
    redis.isOpen = redis.isReady = false
    redis.emit("end")
    expect(vi.getTimerCount()).toBe(0)
  })

  it("counts the time spent in memory in the life of an entry", async () => {
    const { redis, adapter } = setup(900)
    await adapter.write("short", true)
    expect(redis.expiries.get("test:short")).toBe(900)
    redis.isReady = false
    await adapter.write("short", true)
    await vi.advanceTimersByTimeAsync(600_000)
    await adapter.write("long", true)
    await vi.advanceTimersByTimeAsync(400_000)
    expect(await adapter.has("short")).toBe(false)
    expect(await adapter.read("short")).toBeUndefined()

    redis.isReady = true
    redis.emit("ready")
    await vi.advanceTimersByTimeAsync(0)
    expect([...redis.stored.keys()]).toEqual(["test:long"])
    expect(redis.expiries.get("test:long")).toBe(500)
  })
})
