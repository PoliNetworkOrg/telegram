import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type BanEvent = { chatId: number; userId: number; durationInSeconds?: number }
type Listener = (data: BanEvent, cb: (error: string | null) => void) => Promise<void>

const { listeners } = vi.hoisted(() => ({ listeners: new Map<string, unknown>() }))

vi.mock("socket.io-client", () => ({
  io: () => ({ on: (event: string, listener: unknown) => listeners.set(event, listener) }),
}))
vi.mock("@/backend", () => ({ serviceTokens: { getToken: vi.fn(), invalidate: vi.fn() } }))
vi.mock("@/env", () => ({ env: { BACKEND_URL: "backend" } }))
vi.mock("@/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/redis", () => ({ redis: {} }))
vi.mock("@/middlewares/message-user-storage", () => ({ MessageUserStorage: { getInstance: vi.fn() } }))

import { WebSocketClient } from "@/modules/websocket"

const NOW = new Date("2026-01-01T00:00:00Z")
const banChatMember = vi.fn()

async function ban(data: Pick<BanEvent, "durationInSeconds">) {
  const client = new WebSocketClient()
  Object.defineProperty(client, "shared", { value: { api: { banChatMember } } })
  const cb = vi.fn()
  await (listeners.get("ban") as Listener)({ chatId: -100, userId: 7, ...data }, cb)
  return cb
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  banChatMember.mockReset().mockResolvedValue(true)
})
afterEach(() => vi.useRealTimers())

describe("ban requested by the backend", () => {
  it("lasts for the requested number of seconds", async () => {
    const cb = await ban({ durationInSeconds: 3600 })

    expect(banChatMember).toHaveBeenCalledExactlyOnceWith(-100, 7, { until_date: NOW.getTime() / 1000 + 3600 })
    expect(cb).toHaveBeenCalledExactlyOnceWith(null)
  })

  it("is permanent without a duration", async () => {
    const cb = await ban({})

    expect(banChatMember).toHaveBeenCalledExactlyOnceWith(-100, 7, { until_date: undefined })
    expect(cb).toHaveBeenCalledExactlyOnceWith(null)
  })

  it("reports a refusal by Telegram", async () => {
    banChatMember.mockRejectedValue({ description: "not enough rights" })
    const cb = await ban({ durationInSeconds: 3600 })

    expect(cb).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ description: "not enough rights" }))
  })
})
