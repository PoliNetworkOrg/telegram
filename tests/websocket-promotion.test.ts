import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"
import type { PostPromotionAnswer } from "@/modules/post-promotion"

type Listener = (data: unknown, cb: (answer: PostPromotionAnswer) => void) => Promise<void>

const { listeners } = vi.hoisted(() => ({ listeners: new Map<string, unknown>() }))

vi.mock("socket.io-client", () => ({
  io: () => ({ on: (event: string, listener: unknown) => listeners.set(event, listener) }),
}))
vi.mock("@/backend", () => ({ serviceTokens: { getToken: vi.fn(), invalidate: vi.fn() } }))
vi.mock("@/env", () => ({ env: { BACKEND_URL: "backend" } }))
vi.mock("@/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/redis", () => ({ redis: { set: vi.fn(async () => "OK"), get: vi.fn() } }))
vi.mock("@/middlewares/message-user-storage", () => ({ MessageUserStorage: { getInstance: vi.fn() } }))

import { WebSocketClient } from "@/modules/websocket"

it("answers the backend's postPromotion with what happened", async () => {
  const chat = { id: -1001234567890, type: "supergroup", title: "Group" }
  const sendMessage = vi.fn(async () => ({ message_id: 55, chat }))
  const client = new WebSocketClient()
  Object.defineProperty(client, "shared", { value: { directApi: { sendMessage } } })
  const cb = vi.fn()
  const notAfter = new Date(Date.now() + 60_000).toISOString()
  await (listeners.get("postPromotion") as Listener)(
    { sendId: randomUUID(), chatId: chat.id, text: "Ciao", posterUrl: null, notAfter },
    cb
  )

  expect(sendMessage).toHaveBeenCalledOnce()
  expect(cb).toHaveBeenCalledExactlyOnceWith({
    status: "sent",
    messageId: 55,
    link: "https://t.me/c/1234567890/55",
  })
})
