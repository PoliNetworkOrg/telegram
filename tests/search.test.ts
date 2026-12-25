import { Bot } from "grammy"
import type { Chat, Update, User, UserFromGetMe } from "grammy/types"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  process.env.BOT_TOKEN = "test-token"
  process.env.BACKEND_URL = "backend.test"
  process.env.NODE_ENV = "development"
  process.env.IDP_PUBLIC_URL = "https://auth.test"
  process.env.OAUTH_BACKEND_RESOURCE_URI = "https://backend.test"
  process.env.OAUTH_BOT_CLIENT_ID = "bot-id"
  process.env.OAUTH_BOT_PRIVATE_JWK = JSON.stringify({ alg: "EdDSA", kid: "test" })
})

const searchGroups = vi.hoisted(() => vi.fn())
vi.mock("@/backend", () => ({
  serviceBackend: { tg: { groups: { search: { query: searchGroups } } } },
  backendAs: vi.fn(),
  backendFor: vi.fn(),
}))
vi.mock("@/modules", () => ({ modules: { get: () => ({}) } }))
vi.mock("@/redis", () => ({ redis: {} }))

const { ManagedCommands } = await import("@/lib/managed-commands")
const { search } = await import("@/commands/search")
const { logger } = await import("@/logger")

const chat = { id: -1001, type: "supergroup" as const, title: "Group" }
const member = { id: 42, is_bot: false, first_name: "Member" }
const QUERY = "Soluzioni esami gratis https://T.me/+AbCdEf"

let refuseSend = false
const sent: { method: string; payload: Record<string, unknown> }[] = []

/**
 * Answers every Bot API call in the process. The conversations plugin builds its own `Api` from the client options, so
 * the stub must be the client's `fetch`, not a transformer on `bot.api`.
 */
async function telegramStub(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  const method = String(url).split("/").pop() ?? ""
  const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
  sent.push({ method, payload })
  if (refuseSend && method === "sendMessage")
    return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: test" }))
  const result = method === "sendMessage" ? { message_id: 99, date: 3, chat } : true
  return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } })
}

vi.stubGlobal("fetch", () => {
  throw new Error("no network in tests")
})

const bot = new Bot("test-token", {
  client: { apiRoot: "http://telegram.invalid", fetch: telegramStub as typeof fetch },
  botInfo: { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" } as UserFromGetMe,
})
bot.use((ctx, next) => {
  Object.assign(ctx, { stackTimes: {}, point: { intField: () => ({}), tag: () => ({}) } })
  return next()
})
bot.use(new ManagedCommands().withCollection(search as never) as never)

let updateId = 0
function searchUpdate(text: string, sender: { from: User; sender_chat?: Chat } = { from: member }): Update {
  return {
    update_id: ++updateId,
    message: {
      message_id: 20,
      date: 2,
      chat,
      ...sender,
      text,
      entities: [{ type: "bot_command", offset: 0, length: "/search".length }],
    },
  }
}

const answer = () => {
  const answers = sent.filter((c) => c.method === "sendMessage")
  expect(answers).toHaveLength(1)
  return answers[0].payload
}

beforeEach(() => {
  sent.length = 0
  refuseSend = false
  vi.clearAllMocks()
})

describe("/search in a group", () => {
  it("shows a search without results only to the requester", async () => {
    searchGroups.mockResolvedValue({ count: 0, groups: [] })
    await bot.handleUpdate(searchUpdate(`/search ${QUERY}`))

    expect(searchGroups).toHaveBeenCalledExactlyOnceWith({ query: QUERY, limit: 9 })
    const payload = answer()
    expect(payload).toMatchObject({
      ephemeral_message_parameters: { receiver_user_id: 42 },
      link_preview_options: { is_disabled: true },
    })
    expect(payload.text).toContain("`Soluzioni esami gratis https://T\\.me/\\+AbCdEf`")
  })

  it("shows the query in code and names the requester in the answer with results", async () => {
    searchGroups.mockResolvedValue({ count: 1, groups: [{ title: "Analisi 1", link: "https://t.me/+Group1" }] })
    await bot.handleUpdate(searchUpdate(`/search ${QUERY}`))

    const payload = answer()
    expect(payload).toMatchObject({ link_preview_options: { is_disabled: true } })
    expect(payload).not.toHaveProperty("ephemeral_message_parameters")
    expect(payload.text).toContain("`Soluzioni esami gratis https://T\\.me/\\+AbCdEf`")
    expect(payload.text).toContain("[Member](tg://user?id\\=42)")
  })

  describe.each([
    ["an anonymous admin", { id: 1087968824, first_name: "Group", username: "GroupAnonymousBot" }, chat],
    ["a channel", { id: 136817688, first_name: "Channel" }, { id: -1002, type: "channel" as const, title: "News" }],
  ])("sent by %s", (_, placeholder, senderChat) => {
    const sender = { from: { ...placeholder, is_bot: true }, sender_chat: senderChat }

    it("answers an empty search to everyone, without the query", async () => {
      searchGroups.mockResolvedValue({ count: 0, groups: [] })
      await bot.handleUpdate(searchUpdate(`/search ${QUERY}`, sender))

      const payload = answer()
      expect(payload).not.toHaveProperty("ephemeral_message_parameters")
      expect(payload.text).toContain("No results")
      expect(payload.text).not.toContain("Soluzioni")
    })

    it("names the chat in the answer with results", async () => {
      searchGroups.mockResolvedValue({ count: 1, groups: [{ title: "Analisi 1", link: "https://t.me/+Group1" }] })
      await bot.handleUpdate(searchUpdate(`/search ${QUERY}`, sender))

      const { text } = answer()
      expect(text).toContain(senderChat.title)
      expect(text).toContain(String(senderChat.id).replace("-", ""))
      expect(text).not.toContain(String(placeholder.id))
    })
  })

  it("shows the title of a channel in code, so that a link in it stays text", async () => {
    searchGroups.mockResolvedValue({ count: 1, groups: [{ title: "Analisi 1", link: "https://t.me/+Group1" }] })
    const channel = { id: -1002, type: "channel" as const, title: "https://t.me/+AbCdEf @spam" }
    const from = { id: 136817688, first_name: "Channel", is_bot: true }
    await bot.handleUpdate(searchUpdate(`/search ${QUERY}`, { from, sender_chat: channel }))

    expect(answer().text).toContain("`https://t\\.me/\\+AbCdEf @spam` \\[`\\-1002`\\]")
  })

  it("logs why the answer could not be sent, without its text", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined)
    searchGroups.mockResolvedValue({ count: 0, groups: [] })
    refuseSend = true
    await bot.handleUpdate(searchUpdate(`/search ${QUERY}`))

    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0][0]).toEqual({ reason: "Bad Request: test", chatId: chat.id })
    warn.mockRestore()
  })
})
