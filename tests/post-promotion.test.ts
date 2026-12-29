import { randomUUID } from "node:crypto"
import { createServer, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { parseMode } from "@grammyjs/parse-mode"
import { Api } from "grammy"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { logger } = vi.hoisted(() => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/logger", () => ({ logger }))

import {
  type PostPromotionPayload,
  PromotionPoster,
  type PromotionPosterOptions,
  PromotionSends,
} from "@/modules/post-promotion"

const CHAT = -1001234567890
const STORAGE = "https://storage.example/file-blobs/"
const POSTER = `${STORAGE}abcdefghijklmnopqrstu.png`
const TEXT = "Festa_di *Natale* [qui](ora) `ok`. Vieni!\nhttps://example.org/a_b"
const NOT_NOW = { status: "refused", reason: "rate_limited", retryable: true }

type Call = { method: string; body: string }
type Reply = (res: ServerResponse, call: Call) => void

let server: Server
let api: Api
let calls: Call[]
/** What the fake Telegram does with each call; the last one repeats. */
let replies: Reply[]

const json = (res: ServerResponse, value: unknown) => {
  res.setHeader("content-type", "application/json")
  res.end(JSON.stringify(value))
}
const posted =
  (chat: object = { id: CHAT, type: "supergroup", title: "Group" }): Reply =>
  (res, { method }) =>
    json(res, {
      ok: true,
      result: {
        message_id: 55,
        date: 1,
        chat,
        ...(method === "sendPhoto" ? { photo: [{ file_id: "small" }, { file_id: "big" }] } : {}),
      },
    })
const failed =
  (error_code: number, description: string, parameters = {}): Reply =>
  (res) =>
    json(res, { ok: false, error_code, description, parameters })
const dropped: Reply = (res) => res.socket?.destroy()

/** Redis as the module uses it; it outlives a restart of the bot. */
function fakeRedis() {
  const data = new Map<string, string>()
  return {
    data,
    set: vi.fn(async (key: string, value: string, options: { EX: number; NX?: true }) => {
      if (options.NX && data.has(key)) return null
      data.set(key, value)
      return "OK"
    }),
    get: vi.fn(async (key: string) => data.get(key) ?? null),
  }
}

let redis: ReturnType<typeof fakeRedis>
const fetchPoster = vi.fn<typeof fetch>()
const sleep = vi.fn(async (_ms: number) => {})

const startBot = (options: Partial<PromotionPosterOptions> = {}) =>
  new PromotionPoster({
    sends: new PromotionSends(redis),
    posterBaseUrl: STORAGE,
    fetch: fetchPoster,
    sleep,
    ...options,
  })

const command = (data: Partial<PostPromotionPayload> = {}): PostPromotionPayload => ({
  sendId: randomUUID(),
  chatId: CHAT,
  text: TEXT,
  posterUrl: null,
  notAfter: new Date(Date.now() + 3_600_000).toISOString(),
  ...data,
})

beforeEach(async () => {
  vi.clearAllMocks()
  calls = []
  replies = [posted()]
  redis = fakeRedis()
  fetchPoster.mockImplementation(async () => new Response("PNG-BYTES"))
  server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const call = { method: req.url?.split("/").at(-1) ?? "", body }
    calls.push(call)
    const reply = replies.length > 1 ? replies.shift() : replies[0]
    reply?.(res, call)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  api = new Api("1:test", { apiRoot: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
  // The bot's `directApi` has no parse mode: here it has one, to check that a default could not break the text.
  api.config.use(parseMode("MarkdownV2"))
})
afterEach(() => {
  server.closeAllConnections()
  server.close()
})

describe("the message", () => {
  it("is posted as written, without a parse mode", async () => {
    const answer = await startBot().post(api, command())

    expect(calls.map((call) => ({ ...call, body: JSON.parse(call.body) }))).toEqual([
      { method: "sendMessage", body: { chat_id: CHAT, text: TEXT } },
    ])
    expect(answer).toEqual({ status: "sent", messageId: 55, link: "https://t.me/c/1234567890/55" })
  })

  it("is the caption of the poster as written, without a parse mode", async () => {
    const answer = await startBot().post(api, command({ posterUrl: POSTER }))

    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe("sendPhoto")
    expect(calls[0].body.replaceAll("\r\n", "\n")).toContain(TEXT)
    expect(calls[0].body).toContain("PNG-BYTES")
    expect(calls[0].body).not.toContain("parse_mode")
    expect(answer).toMatchObject({ status: "sent", messageId: 55 })
  })

  it.each([
    [{ id: CHAT, type: "supergroup", title: "G", username: "polimi" }, "https://t.me/polimi/55"],
    [{ id: -123, type: "group", title: "G" }, null],
  ])("has the link its group allows", async (chat, link) => {
    replies = [posted(chat)]
    expect(await startBot().post(api, command())).toMatchObject({ status: "sent", link })
  })
})

describe("the same sendId", () => {
  it("posts once and gets the saved answer, also after a restart", async () => {
    const data = command()
    const first = await startBot().post(api, data)
    // By now it would also be too late: the answer is still the first one.
    const second = await startBot({ now: () => Date.now() + 7_200_000 }).post(api, data)

    expect(first.status).toBe("sent")
    expect(second).toEqual(first)
    expect(calls).toHaveLength(1)
  })

  it("posts once when two copies arrive together", async () => {
    const data = command()
    const answers = await Promise.all([startBot().post(api, data), startBot().post(api, data)])

    expect(calls).toHaveLength(1)
    expect(answers.map((answer) => answer.status).sort()).toEqual(["sent", "unknown"])
  })

  it("is `unknown` when the bot stopped before saving the answer", async () => {
    const data = command()
    await new PromotionSends(redis).claim(data.sendId)

    expect(await startBot().post(api, data)).toEqual({ status: "unknown" })
    expect(calls).toHaveLength(0)
  })

  it("is recorded before the send, with an expiry", async () => {
    const data = command()
    let recorded: string | undefined
    replies = [
      (res, call) => {
        recorded = redis.data.get(`promotion-send:${data.sendId}`)
        posted()(res, call)
      },
    ]
    await startBot().post(api, data)

    expect(recorded).toBe("")
    for (const [, , options] of redis.set.mock.calls) expect(options.EX).toBeGreaterThan(0)
  })
})

describe("Redis away", () => {
  it("sends nothing and says so", async () => {
    redis.set.mockRejectedValue(new Error("The client is closed"))

    expect(await startBot().post(api, command())).toEqual(NOT_NOW)
    expect(calls).toHaveLength(0)
  })

  it("only while saving the answer: the message is still `sent`, and never sent again", async () => {
    const data = command()
    redis.set.mockImplementationOnce(async (key, value) => {
      redis.data.set(key, value)
      return "OK"
    })
    redis.set.mockRejectedValueOnce(new Error("The client is closed"))

    expect(await startBot().post(api, data)).toMatchObject({ status: "sent" })
    expect(await startBot().post(api, data)).toEqual({ status: "unknown" })
    expect(calls).toHaveLength(1)
  })
})

describe("a failed send", () => {
  it.each([
    ["a dropped connection", dropped],
    ["a 5xx", failed(502, "Bad Gateway")],
    ["an answer that isn't Telegram's", (res: ServerResponse) => json(res, { message: "gateway" })],
  ])("is `unknown` and not repeated after %s", async (_, reply) => {
    replies = [reply]
    for (const posterUrl of [null, POSTER]) {
      calls = []
      expect(await startBot().post(api, command({ posterUrl }))).toEqual({ status: "unknown" })
      expect(calls).toHaveLength(1)
    }
  })

  it("is `unknown` when Telegram doesn't answer in time", async () => {
    replies = [() => {}]
    const answer = await startBot({ budgetMs: 150, minSendMs: 10 }).post(api, command())

    expect(answer).toEqual({ status: "unknown" })
    expect(calls).toHaveLength(1)
  })

  it.each([
    [403, "Forbidden: bot was kicked from the supergroup chat", "not_in_group"],
    [403, "Forbidden: bot is not a member of the supergroup chat", "not_in_group"],
    [403, "Forbidden: the group chat was deleted", "not_in_group"],
    [400, "Bad Request: chat not found", "not_in_group"],
    [400, "Bad Request: not enough rights to send text messages to the chat", "no_rights"],
    [400, "Bad Request: have no rights to send a message", "no_rights"],
    [400, "Bad Request: CHAT_WRITE_FORBIDDEN", "no_rights"],
    [400, "Bad Request: USER_BANNED_IN_CHANNEL", "no_rights"],
    [400, "Bad Request: message is too long", "invalid"],
  ])("is refused for good on %i %s", async (code, description, reason) => {
    replies = [failed(code, description)]

    expect(await startBot().post(api, command())).toEqual({ status: "refused", reason, retryable: false })
    expect(calls).toHaveLength(1)
  })

  it("can be retried when the group has become a supergroup", async () => {
    replies = [
      failed(400, "Bad Request: group chat was upgraded to a supergroup chat", { migrate_to_chat_id: -1009876543210 }),
    ]
    expect(await startBot().post(api, command())).toEqual({
      status: "refused",
      reason: "not_in_group",
      retryable: true,
    })
  })
})

describe("a rate limit", () => {
  it("is waited out", async () => {
    replies = [failed(429, "Too Many Requests", { retry_after: 7 }), posted()]

    expect(await startBot().post(api, command())).toMatchObject({ status: "sent" })
    expect(sleep).toHaveBeenCalledExactlyOnceWith(7_000)
    expect(calls).toHaveLength(2)
  })

  it("is waited out with a poster too, uploading it whole again", async () => {
    replies = [failed(429, "Too Many Requests", { retry_after: 1 }), posted()]

    expect(await startBot().post(api, command({ posterUrl: POSTER }))).toMatchObject({ status: "sent" })
    expect(sleep).toHaveBeenCalledExactlyOnceWith(1_000)
    expect(calls).toHaveLength(2)
    for (const call of calls) expect(call.body).toContain("PNG-BYTES")
  })

  it("is refused when the wait doesn't fit in the backend's timeout", async () => {
    replies = [failed(429, "Too Many Requests", { retry_after: 31 })]

    expect(await startBot().post(api, command())).toEqual(NOT_NOW)
    expect(sleep).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  it("counts the time Telegram took to answer, not only the waits", async () => {
    let now = Date.now()
    replies = [
      (res, call) => {
        now += 25_000
        failed(429, "Too Many Requests", { retry_after: 10 })(res, call)
      },
      posted(),
    ]

    expect(await startBot({ now: () => now }).post(api, command())).toEqual(NOT_NOW)
    expect(sleep).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  it("is not tried again when a slow answer makes the promotion late", async () => {
    let now = Date.now()
    replies = [
      (res, call) => {
        now += 10_000
        failed(429, "Too Many Requests", { retry_after: 1 })(res, call)
      },
      posted(),
    ]
    const notAfter = new Date(now + 1_000).toISOString()

    expect(await startBot({ now: () => now }).post(api, command({ notAfter }))).toMatchObject({ reason: "late" })
    expect(calls).toHaveLength(1)
  })

  it("does not wait when the promotion would be late afterwards", async () => {
    replies = [failed(429, "Too Many Requests", { retry_after: 7 }), posted()]
    const notAfter = new Date(Date.now() + 5_000).toISOString()

    expect(await startBot().post(api, command({ notAfter }))).toEqual({
      status: "refused",
      reason: "late",
      retryable: false,
    })
    expect(sleep).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  it("stops when the wait lasts longer than planned and the promotion becomes late", async () => {
    let now = Date.now()
    sleep.mockImplementationOnce(async (ms) => {
      now += ms + 5_000
    })
    replies = [failed(429, "Too Many Requests", { retry_after: 3 }), posted()]
    const answer = await startBot({ now: () => now }).post(
      api,
      command({ notAfter: new Date(now + 5_000).toISOString() })
    )

    expect(answer).toEqual({ status: "refused", reason: "late", retryable: false })
    expect(sleep).toHaveBeenCalledOnce()
    expect(calls).toHaveLength(1)
  })
})

describe("before sending", () => {
  it("refuses a late command", async () => {
    const answer = await startBot().post(api, command({ notAfter: new Date(Date.now() - 1).toISOString() }))
    expect(answer).toEqual({ status: "refused", reason: "late", retryable: false })
    expect(calls).toHaveLength(0)
  })

  it("checks the time again after the download of the poster", async () => {
    let now = Date.now()
    fetchPoster.mockImplementationOnce(async () => {
      now += 5_000
      return new Response("PNG-BYTES")
    })
    const answer = await startBot({ now: () => now }).post(
      api,
      command({ posterUrl: POSTER, notAfter: new Date(now + 1_000).toISOString() })
    )
    expect(answer).toMatchObject({ status: "refused", reason: "late" })
    expect(calls).toHaveLength(0)
  })

  it.each([
    ["a person's chat", { chatId: 42 }],
    ["a blank text", { text: " \n" }],
    ["a sendId that is not a UUID", { sendId: "1" }],
    ["a time that is not a date", { notAfter: "tomorrow" }],
  ])("refuses %s", async (_, data) => {
    const answer = await startBot().post(api, command(data))
    expect(answer).toEqual({ status: "refused", reason: "invalid", retryable: false })
    expect(calls).toHaveLength(0)
  })

  it("refuses a missing payload", async () => {
    expect(await startBot().post(api, undefined)).toMatchObject({ status: "refused", reason: "invalid" })
  })
})

describe("the poster", () => {
  it("is downloaded and uploaded once for all the groups", async () => {
    const bot = startBot()
    await bot.post(api, command({ posterUrl: POSTER }))
    await bot.post(api, command({ posterUrl: POSTER, chatId: CHAT - 1 }))

    expect(fetchPoster).toHaveBeenCalledOnce()
    expect(JSON.parse(calls[1].body)).toEqual({ chat_id: CHAT - 1, photo: "big", caption: TEXT })
  })

  it("is uploaded again at the next attempt when its file id is refused", async () => {
    const bot = startBot()
    replies = [posted(), failed(400, "Bad Request: wrong file identifier/HTTP URL specified"), posted()]
    await bot.post(api, command({ posterUrl: POSTER }))

    expect(await bot.post(api, command({ posterUrl: POSTER }))).toEqual({
      status: "refused",
      reason: "invalid",
      retryable: true,
    })
    expect(await bot.post(api, command({ posterUrl: POSTER }))).toMatchObject({ status: "sent" })
    expect(fetchPoster).toHaveBeenCalledTimes(2)
  })

  it.each([
    "https://evil.example/file-blobs/a.png",
    "https://storage.example@evil.example/file-blobs/a.png",
    "https://storage.example.evil.example/file-blobs/a.png",
    "http://storage.example/file-blobs/a.png",
    `${STORAGE}../private/a.png`,
    `${STORAGE}a.png?url=https://evil.example`,
    `${STORAGE}a.svg`,
    "not a url",
  ])("is not downloaded from %s", async (posterUrl) => {
    const answer = await startBot().post(api, command({ posterUrl }))
    expect(answer).toEqual({ status: "refused", reason: "invalid", retryable: false })
    expect(fetchPoster).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
  })

  it("doesn't follow redirects", async () => {
    fetchPoster.mockResolvedValue(new Response(null, { status: 302, headers: { location: "http://10.0.0.1/" } }))

    expect(await startBot().post(api, command({ posterUrl: POSTER }))).toMatchObject({ reason: "invalid" })
    expect(fetchPoster).toHaveBeenCalledExactlyOnceWith(POSTER, expect.objectContaining({ redirect: "manual" }))
    expect(calls).toHaveLength(0)
  })

  it("has a size limit, whatever the storage declares", async () => {
    let sent = 0
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        sent += 1024 * 1024
        controller.enqueue(new Uint8Array(1024 * 1024))
      },
    })
    fetchPoster.mockResolvedValue(new Response(endless))

    const answer = await startBot().post(api, command({ posterUrl: POSTER }))
    expect(answer).toEqual({ status: "refused", reason: "invalid", retryable: false })
    expect(sent).toBeLessThan(15 * 1024 * 1024)
    expect(calls).toHaveLength(0)
  })

  it.each([
    ["is missing", async () => new Response(null, { status: 404 }), "invalid", false],
    ["has a storage error", async () => new Response(null, { status: 503 }), "rate_limited", true],
    ["cannot be reached", async () => Promise.reject(new TypeError("fetch failed")), "rate_limited", true],
  ])("sends nothing when it %s", async (_, respond, reason, retryable) => {
    fetchPoster.mockImplementation(respond)
    expect(await startBot().post(api, command({ posterUrl: POSTER }))).toEqual({ status: "refused", reason, retryable })
    expect(calls).toHaveLength(0)
  })
})

describe("the logs", () => {
  it.each([
    ["sent", posted()],
    ["refused", failed(400, "Bad Request: message is too long")],
    ["unknown", dropped],
  ])("have the send and the outcome of a %s message, never its text", async (status, reply) => {
    replies = [reply]
    const data = command()
    await startBot().post(api, data)

    const logged = [logger.info, logger.warn, logger.error].flatMap((log) => log.mock.calls)
    expect(logged).toHaveLength(1)
    expect(logged[0][0]).toMatchObject({ sendId: data.sendId, answer: { status } })
    expect(JSON.stringify(logged)).not.toContain("Natale")
  })
})
