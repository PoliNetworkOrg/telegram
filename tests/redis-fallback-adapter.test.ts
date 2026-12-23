import { EventEmitter } from "node:events"
import { describe, expect, it } from "vitest"
import { RedisFallbackAdapter } from "@/lib/redis-fallback-adapter"

/** The part of the Redis client the adapter uses, with a switch for the connection. */
class FakeRedis extends EventEmitter {
  isOpen = true
  isReady = true
  readonly stored = new Map<string, string>()
  async set(key: string, value: string) {
    this.stored.set(key, value)
  }
  async del(key: string) {
    this.stored.delete(key)
  }
  async exists(key: string) {
    return this.stored.has(key) ? 1 : 0
  }
  /** Resolves once the adapter has synced what changed meanwhile. */
  async reconnect() {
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
