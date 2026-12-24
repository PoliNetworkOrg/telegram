import { EventEmitter } from "node:events"
import { describe, expect, it } from "vitest"
import { RedisFallbackAdapter } from "@/lib/redis-fallback-adapter"

/** The part of the Redis client the adapter uses, with a switch for the connection. */
class FakeRedis extends EventEmitter {
  isOpen = true
  isReady = true
  readonly stored = new Map<string, string>()
  /** How many changes to answer before the connection drops. */
  dropsAfter = Number.POSITIVE_INFINITY
  private answer() {
    if (this.dropsAfter-- > 0) return
    this.isReady = false
    throw new Error("Socket closed unexpectedly")
  }
  async set(key: string, value: string) {
    this.answer()
    this.stored.set(key, value)
  }
  async del(key: string) {
    this.answer()
    this.stored.delete(key)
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

function setup() {
  const redis = new FakeRedis()
  const adapter = new RedisFallbackAdapter<boolean>({ redis: redis as never, prefix: "test" })
  return { redis, adapter }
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

  it("still reports an error of a reachable Redis", async () => {
    const { redis, adapter } = setup()
    redis.set = async () => {
      throw new Error("OOM command not allowed")
    }
    await expect(adapter.write("key", true)).rejects.toThrow("OOM")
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
