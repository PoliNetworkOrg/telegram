import { beforeEach, describe, expect, it, vi } from "vitest"

/** A connected Redis that keeps keys and their expiry in memory (an EventEmitter, as the adapter expects of a client). */
const { fakeRedis } = vi.hoisted(() => {
  const { EventEmitter } = require("node:events") as typeof import("node:events")
  const store = new Map<string, string>()
  const expiry = new Map<string, number>()
  const client = Object.assign(new EventEmitter(), {
    isOpen: true,
    isReady: true,
    store,
    expiry,
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string) => {
      store.set(key, value)
      expiry.delete(key)
    },
    expire: async (key: string, seconds: number) => {
      expiry.set(key, seconds)
    },
    del: async (key: string) => {
      store.delete(key)
      expiry.delete(key)
    },
    exists: async (key: string) => (store.has(key) ? 1 : 0),
  })
  return { fakeRedis: client }
})

vi.mock("@/redis", () => ({ redis: fakeRedis }))
vi.mock("@/logger", () => ({ logger: { info: vi.fn(), error: vi.fn() } }))

import { getTelegramId, normalizeUsername, setTelegramId, USERNAME_CACHE_TTL } from "@/utils/telegram-id"

beforeEach(() => {
  fakeRedis.store.clear()
  fakeRedis.expiry.clear()
})

describe("username → id cache", () => {
  it("reads a name however it was written, with or without @ and in any case", async () => {
    await setTelegramId("@Anna_Now", 202)
    for (const name of ["anna_now", "@anna_now", "ANNA_NOW", " @Anna_Now "]) {
      expect(await getTelegramId(name)).toBe(202)
    }
    expect([...fakeRedis.store.keys()].sort()).toEqual(["id:202:username", "username:anna_now:id"])
    expect(normalizeUsername("@@name")).toBe("@name")
  })

  it("forgets a user's old name when they rename, so it can't resolve to them", async () => {
    await setTelegramId("old_name", 202)
    await setTelegramId("new_name", 202)
    expect(await getTelegramId("old_name")).toBeNull()
    expect(await getTelegramId("new_name")).toBe(202)
  })

  it("leaves a name alone once someone else has taken it", async () => {
    await setTelegramId("shared", 202)
    await setTelegramId("shared", 303)
    await setTelegramId("anna", 202)
    expect(await getTelegramId("shared")).toBe(303)
  })

  it("lets every key expire", async () => {
    await setTelegramId("anna", 202)
    expect(USERNAME_CACHE_TTL).toBe(60 * 60 * 24 * 30)
    expect(Object.fromEntries(fakeRedis.expiry)).toEqual({
      "username:anna:id": USERNAME_CACHE_TTL,
      "id:202:username": USERNAME_CACHE_TTL,
    })
  })
})
