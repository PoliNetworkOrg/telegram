import { sequentialize } from "@grammyjs/runner"
import { Bot } from "grammy"
import type { ChatPermissions, Contact, MessageEntity, Update, User } from "grammy/types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { NewItem } from "@/modules/moderation-items"
import type { Context } from "@/utils/types"
import { MemoryRedis } from "./fixtures/memory-redis"

type Status = { status: string; until_date?: number } & ChatPermissions
type Call = {
  method: string
  chat_id: number
  user_id: number
  message_ids: number[]
  permissions: ChatPermissions
  until_date?: number
}

const mocks = vi.hoisted(() => ({
  shared: {} as { api: unknown; botInfo: { id: number } },
  redis: { current: null as unknown },
  tgLogger: {
    preserveEvidence: vi.fn(
      async (message: { message_id: number }): Promise<number | null> => message.message_id + 500
    ),
    logUnforwardedEvidence: vi.fn(
      async (_message: { message_id: number }, _reason: string, _text: string | null) => {}
    ),
    logUndeletedMessage: vi.fn(async (_message: { message_id: number }, _reason: string) => {}),
    discardEvidence: vi.fn(async (_id: number) => {}),
    actionRequired: vi.fn(async (_card: { text: string }): Promise<number | null> => 71),
    supersedeActionRequired: vi.fn(async (_old: number, _new: number) => {}),
    preDelete: vi.fn(async (messages: unknown[]) => ({ count: messages.length, logMessageIds: [] })),
    moderationAction: vi.fn(async () => ""),
    banAll: vi.fn(async () => ({ started: true, message: "" })),
  },
  openItem: vi.fn(async (_item: NewItem) => {}),
}))

vi.mock("@/env", () => ({ env: { BOT_TOKEN: "test-token-for-campaign-fingerprints-123456" } }))
vi.mock("@/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock("@/backend", () => {
  const client = {
    tg: {
      access: { resolve: { query: async () => ({}) } },
      messages: { getLastByUser: { query: async () => ({ error: "NOT_FOUND" }) } },
      auditLog: { getById: { query: async () => [] } },
    },
  }
  return { serviceBackend: client, backendFor: () => client }
})
vi.mock("@/modules", () => ({
  modules: {
    shared: mocks.shared,
    get: (name: string) =>
      ({
        tgLogger: mocks.tgLogger,
        moderationItems: { open: mocks.openItem },
        audit: { record: async () => {} },
        influx: { writePoint: () => {} },
      })[name],
  },
}))
vi.mock("@/modules/telemetry", async () => import("@/modules/telemetry/middleware"))
vi.mock("@/middlewares/message-user-storage", () => ({
  MessageUserStorage: { getInstance: () => ({ get: async () => null, syncMessages: async () => {} }) },
}))
vi.mock("@/middlewares/campaign-spam/review", () => ({ campaignSpamReviewKeyboard: vi.fn() }))
// The real leases and state, on a Redis in memory.
vi.mock("@/middlewares/campaign-spam/service", async () => {
  const { CampaignReputation } = await import("@/middlewares/campaign-spam/reputation")
  const { campaignSpamConfig } = await import("@/middlewares/campaign-spam/runtime-config")
  const client = new Proxy(
    {},
    { get: (_, name) => Reflect.get(mocks.redis.current as object, name).bind(mocks.redis.current) }
  )
  return { campaignSpamReputation: new CampaignReputation(client as never, campaignSpamConfig, () => Date.now()) }
})

import { serviceBackend } from "@/backend"
import { logger } from "@/logger"
import { CampaignSpamGuard } from "@/middlewares/campaign-spam"
import { campaignIndicatorHash, extractCampaignSignals } from "@/middlewares/campaign-spam/classifier"
import {
  CAMPAIGN_REPUTATION_KEY_PREFIX,
  CampaignActorOperationBusyError,
  campaignActorFromUser,
} from "@/middlewares/campaign-spam/reputation"
import { campaignSpamConfig } from "@/middlewares/campaign-spam/runtime-config"
import { campaignSpamReputation as reputation } from "@/middlewares/campaign-spam/service"
import { Moderation } from "@/modules/moderation"
import { telemetry } from "@/modules/telemetry/middleware"
import { getUpdateConcurrencyKeys } from "@/utils/bot-resilience"

const user: User = { id: 42, is_bot: false, first_name: "Member" }
const admin: User = { id: 9, is_bot: false, first_name: "Admin" }
const A = -1001
const B = -1002
const C = -1003
const SPAM = "来收米"
const WAIT_MS = 10_000
const MINUTE = 60
const HOUR = 3600
const now = () => Math.floor(Date.now() / 1000)
const leaseKey = `${CAMPAIGN_REPUTATION_KEY_PREFIX}:actor-operation:${campaignIndicatorHash("user_id", "42", campaignSpamConfig.fingerprintSecret)}`

let redis: MemoryRedis
let statuses: Map<string, Status>
let calls: Call[]
/** Messages that Telegram refuses to delete. */
let undeletable: Set<number>
let nextId = 0

/** A Telegram that keeps the last restriction of each member, and takes some time to answer. */
function createBot() {
  const botInfo = { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" } as never
  const bot = new Bot<Context>("1:test", { botInfo })
  bot.api.config.use(async (_prev, method, payload) => {
    const call = { ...payload, method } as unknown as Call
    calls.push(call)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const member = `${call.chat_id}:${call.user_id}`
    const ok = (result: unknown) => ({ ok: true, result }) as never
    if (method === "getChatMember") return ok({ user, status: "member", ...statuses.get(member) })
    if (method === "getChat") return ok({})
    if (method === "deleteMessages" && call.message_ids.some((id) => undeletable.has(id)))
      return { ok: false, error_code: 400, description: "Bad Request: message can't be deleted" } as never
    if (method === "banChatMember") statuses.set(member, { status: "kicked", until_date: 0 })
    if (method === "restrictChatMember") {
      const { permissions, until_date } = call
      const isLifted = permissions.can_send_messages && permissions.can_send_photos
      statuses.set(member, isLifted ? { status: "member" } : { status: "restricted", ...permissions, until_date })
    }
    return ok(true)
  })
  Object.assign(mocks.shared, { api: bot.api, botInfo })
  return bot
}

/** Wired like the real bot, or without its queue, so that updates of the same account overlap. */
function start(updates: "in line" | "overlapping" = "in line") {
  const bot = createBot()
  if (updates === "in line") bot.use(sequentialize(getUpdateConcurrencyKeys))
  bot.use(telemetry())
  bot.use(async (ctx, next) => {
    ctx.backend = serviceBackend
    await next()
  })
  bot.use(new CampaignSpamGuard())

  const receive = (update: object) => {
    const done = bot.handleUpdate({ update_id: ++nextId, ...update } as Update)
    return { id: nextId, done }
  }
  const chat = (id: number) => ({ id, type: "supergroup", title: "Group" })
  return {
    send: (text: string, chatId = A, from = user, entities: MessageEntity[] = []) =>
      receive({ message: { message_id: nextId + 1, date: now(), chat: chat(chatId), from, text, entities } }),
    sendContact: (contact: Contact) =>
      receive({ message: { message_id: nextId + 1, date: now(), chat: chat(A), from: user, contact } }),
    /** Someone else adds the account, so this update does not wait for those the account sends. */
    join: (chatId: number) =>
      receive({
        chat_member: {
          chat: chat(chatId),
          from: admin,
          date: now(),
          old_chat_member: { user, status: "left" },
          new_chat_member: { user, status: "member" },
        },
      }),
    requestToJoin: (chatId: number) =>
      receive({ chat_join_request: { chat: chat(chatId), from: user, date: now(), user_chat_id: user.id } }),
  }
}

const settle = async (updates: { done: Promise<void> }[], ms = 2 * WAIT_MS) => {
  await Promise.all([vi.advanceTimersByTimeAsync(ms), ...updates.map(({ done }) => done)])
}
const ids = (updates: { id: number }[]) => updates.map(({ id }) => id).toSorted((a, b) => a - b)
const deleted = () =>
  calls
    .filter(({ method }) => method === "deleteMessages")
    .flatMap(({ message_ids }) => message_ids)
    .toSorted((a, b) => a - b)
const copied = () => mocks.tgLogger.preserveEvidence.mock.calls.map(([message]) => message.message_id)
/** The chat and the length of each mute, in the order they were applied. */
const mutes = () => {
  const applied = calls.filter(
    ({ method, permissions }) => method === "restrictChatMember" && !permissions.can_send_photos
  )
  return applied.map(({ chat_id, until_date }) => [
    chat_id,
    Math.round(((until_date ?? 0) - startedAt) / MINUTE) * MINUTE,
  ])
}
const cards = () => mocks.tgLogger.actionRequired.mock.calls.map(([card]) => card.text)
const status = (chatId = A) => statuses.get(`${chatId}:${user.id}`)?.status ?? "member"
const actor = campaignActorFromUser(user)
const openReview = () => reputation.runActorOperation(actor, (mutations) => mutations.openReview(A))
let startedAt: number

/** Holds the account as a moderator's decision does, for some time. */
const decide = (ms: number, decision: () => Promise<unknown> = async () => {}) =>
  reputation.runActorOperation(actor, async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
    await decision()
  })

beforeEach(() => {
  vi.useFakeTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  redis = new MemoryRedis(() => Date.now())
  mocks.redis.current = redis
  statuses = new Map()
  calls = []
  // Telegram cannot forward a message that is already deleted.
  mocks.tgLogger.preserveEvidence.mockImplementation(async ({ message_id }) =>
    deleted().includes(message_id) && !undeletable.has(message_id) ? null : message_id + 500
  )
  undeletable = new Set()
  startedAt = now()
  const inspect = reputation.inspectAndRecord.bind(reputation)
  vi.spyOn(reputation, "inspectAndRecord").mockImplementation(async (signals, actorId, chatId) => ({
    ...(await inspect(signals, actorId, chatId)),
    globalBurst: signals.signatureHash === signatureOf(CONFIRMED),
    slowDistinctAuthors: signals.signatureHash === signatureOf(WORSE) ? 2 : 1,
  }))
})
afterEach(() => vi.useRealTimers())

/** Spam sent by several accounts, which is rated high, and a campaign that leads to a BanAll. */
const WORSE = "来收米 日入9K"
const CONFIRMED = "上车吃肉🧧"
const signatureOf = (text: string) =>
  extractCampaignSignals({ text }, campaignSpamConfig.fingerprintSecret).signatureHash

describe.each(["in line", "overlapping"] as const)("messages of an account sent together, %s", (updates) => {
  it("are one attempt in a chat: all deleted, with one mute and one card", async () => {
    const { send } = start(updates)
    const sent = [send(SPAM), send(SPAM), send(SPAM)]
    await settle(sent)

    expect(deleted()).toEqual(ids(sent))
    expect(copied().toSorted((a, b) => a - b)).toEqual(ids(sent))
    expect(mocks.tgLogger.discardEvidence).not.toHaveBeenCalled()
    expect(mutes()).toEqual([[A, 15 * MINUTE]])
    expect(cards()).toHaveLength(1)
    expect(await openReview()).toMatchObject({ attempts: 1, suspicion: "medium" })
  })

  it("are handled in every chat, with a review for each", async () => {
    const { send } = start(updates)
    const sent = [send(SPAM, A), send(SPAM, B), send(SPAM, C)]
    await settle(sent)

    expect(deleted()).toEqual(ids(sent))
    expect(mutes().toSorted()).toEqual([A, B, C].map((chatId) => [chatId, 15 * MINUTE]).toSorted())
    expect(cards()).toHaveLength(3)
  })

  it.each([
    { order: "allowed first", texts: ["Buongiorno a tutti", SPAM] },
    { order: "allowed last", texts: [SPAM, "Buongiorno a tutti"] },
  ])("are each handled when only one is allowed ($order)", async ({ texts }) => {
    await reputation.markPending(A, user.id, "unrestricted")
    const { send } = start(updates)
    const sent = texts.map((text) => send(text))
    await settle(sent)

    expect(deleted()).toEqual([sent[texts.indexOf(SPAM)]?.id])
    expect(status()).toBe("restricted")
    expect(await reputation.pendingState(A, user.id)).toBeNull()
  })

  it("are handled next to a join in another chat", async () => {
    const { send, join } = start(updates)
    const sent = [join(B), send(SPAM), join(C)]
    await settle(sent)

    expect(deleted()).toEqual([sent[1]?.id])
    expect(status()).toBe("restricted")
    for (const chatId of [B, C]) expect(await reputation.pendingState(chatId, user.id)).toBe("unrestricted")
  })

  it("lead to a single BanAll next to a quarantine", async () => {
    const { send } = start(updates)
    const sent = [send(SPAM, A), send(SPAM, A), send(CONFIRMED, B), send(CONFIRMED, C)]
    await settle(sent)

    expect(deleted()).toEqual(ids(sent))
    expect([A, B, C].map(status)).toEqual(["restricted", "kicked", "kicked"])
    expect(mocks.tgLogger.banAll).toHaveBeenCalledOnce()
  })
})

describe("a message sent together with a quarantined one", () => {
  it("replaces the card and the mute when it is more suspicious, as the same attempt", async () => {
    const { send } = start()
    mocks.tgLogger.actionRequired.mockResolvedValueOnce(71).mockResolvedValueOnce(72)
    await settle([send(SPAM), send(WORSE), send(SPAM)])

    expect(mutes()).toEqual([
      [A, 15 * MINUTE],
      [A, 6 * HOUR],
    ])
    expect(cards()).toHaveLength(2)
    expect(cards()[1]).toContain("High suspicion")
    expect(cards()[1]).not.toContain("Attempt")
    expect(mocks.tgLogger.supersedeActionRequired).toHaveBeenCalledExactlyOnceWith(71, 72)
  })

  it.each([
    { review: "no review", before: undefined },
    { review: "a review opened by a join", before: { cardMessageId: 60, attempts: 0, firstAttemptAt: 1000 } },
  ])("sends the card that could not be delivered, with $review", async ({ before }) => {
    if (before)
      await reputation.runActorOperation(actor, (mutations) => mutations.markCurrentReview(A, "join-review", before))
    const { send } = start()
    mocks.tgLogger.actionRequired.mockResolvedValueOnce(null)
    const sent = [send(SPAM), send(SPAM), send(SPAM)]
    await settle(sent)

    expect(deleted()).toEqual(ids(sent))
    expect(cards()).toHaveLength(2)
    expect(cards()[1]).not.toContain("Attempt")
    for (const [, seconds] of mutes()) expect(seconds).toBe(15 * MINUTE)
    expect(await openReview()).toMatchObject({ cardMessageId: 71, attempts: 1 })
  })

  it("counts as an attempt after the mute ended, even if the first card could not be delivered", async () => {
    const { send } = start()
    mocks.tgLogger.actionRequired.mockResolvedValueOnce(null)
    await settle([send(WORSE)])
    expect(await openReview()).toMatchObject({ cardMessageId: null, attempts: 1, suspicion: "high" })
    await vi.advanceTimersByTimeAsync(7 * HOUR * 1000)
    startedAt = now()
    await settle([send(SPAM)])

    expect(mutes().at(-1)).toEqual([A, 48 * HOUR])
    expect(cards()[1]).toContain("Attempt 2")
    expect(cards()[1]).toContain("High suspicion")
    expect(await openReview()).toMatchObject({ cardMessageId: 71, attempts: 2 })
    expect(mocks.tgLogger.supersedeActionRequired).not.toHaveBeenCalled()
  })

  it("does not leave a later join without a card when its own could not be delivered", async () => {
    const { send, join } = start()
    mocks.tgLogger.actionRequired.mockResolvedValueOnce(null)
    await settle([send(SPAM)])
    vi.spyOn(reputation, "inspectJoin").mockResolvedValue({
      deniedUser: false,
      confirmedProfile: false,
      profileAuthors: 1,
      riskyProfile: false,
    })
    await settle([join(A)])

    expect(cards()).toHaveLength(2)
    expect(cards()[1]).toContain("Medium suspicion")
    expect(cards()[1]).toContain("the card about that message could not be delivered")
    expect(await reputation.pendingState(A, user.id)).toBe("review")
    expect(statuses.get(`${A}:${user.id}`)).toMatchObject({ status: "restricted", can_send_messages: false })
    expect(await openReview()).toMatchObject({ cardMessageId: 71, attempts: 1, suspicion: "medium" })
    expect(mocks.tgLogger.supersedeActionRequired).not.toHaveBeenCalled()
  })

  it("is not confused with one sent after the mute ended", async () => {
    const { send } = start()
    await settle([send(SPAM), send(SPAM)])
    await vi.advanceTimersByTimeAsync(16 * MINUTE * 1000)
    startedAt = now()
    await settle([send(SPAM), send(SPAM)])

    expect(mutes().at(-1)).toEqual([A, 2 * HOUR])
    expect(mutes()).toHaveLength(2)
    expect(cards()).toHaveLength(2)
    expect(cards()[1]).toContain("Attempt 2")
  })

  it("goes by the time of an edit, not of the original message", async () => {
    const { send } = start()
    const { id, done } = send("Buongiorno")
    await settle([{ done }, send(SPAM)])
    await vi.advanceTimersByTimeAsync(16 * MINUTE * 1000)

    const bot = createBot()
    bot.use(telemetry(), async (ctx, next) => {
      ctx.backend = serviceBackend
      await next()
    })
    bot.use(new CampaignSpamGuard())
    const chat = { id: A, type: "supergroup", title: "Group" }
    const edited_message = { message_id: id, date: startedAt, edit_date: now(), chat, from: user, text: SPAM }
    await settle([{ done: bot.handleUpdate({ update_id: ++nextId, edited_message } as Update) }])
    expect(cards().at(-1)).toContain("Attempt 2")
  })
})

describe("a message that gets no card of its own", () => {
  it("gets one with its link when it cannot be deleted", async () => {
    const { send } = start()
    const first = send(SPAM)
    const second = send(SPAM)
    undeletable.add(second.id)
    await settle([first, second])

    expect(cards()).toHaveLength(2)
    expect(cards()[1]).toContain("could not delete the message")
    expect(cards()[1]).not.toContain("Attempt")
    expect(copied()).toEqual([first.id, second.id])
    expect(mocks.tgLogger.discardEvidence).not.toHaveBeenCalled()
  })

  it("gets one with its text when it cannot be copied", async () => {
    const { send } = start()
    mocks.tgLogger.preserveEvidence.mockResolvedValueOnce(501).mockResolvedValueOnce(null)
    const sent = [send(SPAM), send(SPAM)]
    await settle(sent)

    expect(deleted()).toEqual(ids(sent))
    expect(cards()).toHaveLength(2)
    expect(cards()[1]).toContain(SPAM)
    expect(cards()[1]).not.toContain("Attempt")
  })
})

describe("a failure of Redis", () => {
  it.each([{ text: SPAM }, { text: CONFIRMED }])("does not keep a suspicious message in the chat: $text", async ({
    text,
  }) => {
    void decide(1000)
    const message = start().send(text)
    await vi.advanceTimersByTimeAsync(500)
    vi.spyOn(redis, "set").mockRejectedValue(new Error("Redis unavailable"))
    await settle([message])

    expect(deleted()).toEqual([message.id])
    expect(copied()).toEqual([message.id])
    expect(status()).toBe("member")
  })
})

describe("an operation that fails halfway", () => {
  /** Makes the next write of the open review fail, after everything the moderators see is done. */
  const failReview = () => {
    const evaluate = redis.eval.bind(redis)
    vi.spyOn(redis, "eval").mockImplementation(async (script, options) => {
      if (script.includes("campaign-mark-current-review") || script.includes("campaign-record-"))
        throw new Error("Redis unavailable")
      return evaluate(script, options)
    })
  }

  it.each([
    { text: SPAM, copies: 1, status: "restricted" },
    { text: CONFIRMED, copies: 0, status: "kicked" },
  ])("does not handle again a message already deleted: $text", async ({ text, copies, status: expected }) => {
    failReview()
    const message = start().send(text)
    await settle([message])

    expect(deleted()).toEqual([message.id])
    expect(copied()).toHaveLength(copies)
    expect(status()).toBe(expected)
    expect(mocks.tgLogger.logUnforwardedEvidence).not.toHaveBeenCalled()
  })

  it("does not handle again a message when only the lease cannot be released", async () => {
    const evaluate = redis.eval.bind(redis)
    vi.spyOn(redis, "eval").mockImplementation(async (script, options) => {
      if (script.includes('"del", KEYS[1]') && !script.includes("campaign-")) throw new Error("Redis unavailable")
      return evaluate(script, options)
    })
    const message = start().send(SPAM)
    undeletable.add(message.id)
    await settle([message])

    expect(logger.error).toHaveBeenCalled()
    expect(cards()).toHaveLength(1)
    expect(copied()).toEqual([message.id])
    expect(mocks.tgLogger.logUndeletedMessage).not.toHaveBeenCalled()
  })

  it("reuses the copy made before the failure", async () => {
    const { send } = start()
    mocks.tgLogger.preserveEvidence.mockImplementationOnce(async ({ message_id }) => {
      await redis.set(leaseKey, "another process")
      return message_id + 500
    })
    const message = send(SPAM)
    await settle([message])

    expect(copied()).toEqual([message.id])
    expect(deleted()).toEqual([message.id])
    expect(status()).toBe("member")
    expect(mocks.tgLogger.logUnforwardedEvidence).not.toHaveBeenCalled()
  })

  it("asks for a deletion by hand when the bot cannot delete the message", async () => {
    await redis.set(leaseKey, "another process")
    const message = start().send(SPAM)
    undeletable.add(message.id)
    await settle([message])

    expect(copied()).toEqual([message.id])
    expect(mocks.tgLogger.logUndeletedMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message_id: message.id }),
      expect.stringContaining("Campaign spam")
    )
  })
})

describe("a message that cannot be forwarded", () => {
  it("leaves its hidden links in the topic when it gets no card", async () => {
    mocks.tgLogger.preserveEvidence.mockResolvedValueOnce(null)
    vi.spyOn(redis, "set").mockRejectedValue(new Error("Redis unavailable"))
    const entities = [{ type: "text_link" as const, offset: 0, length: SPAM.length, url: "https://spam.example/" }]
    await settle([start().send(SPAM, A, user, entities)])

    expect(mocks.tgLogger.logUnforwardedEvidence).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.anything(),
      `${SPAM}\nhttps://spam.example/`
    )
  })
})

describe("a contact that cannot be forwarded", () => {
  it("leaves its name and number in the topic when it gets no card", async () => {
    mocks.tgLogger.preserveEvidence.mockResolvedValueOnce(null)
    vi.spyOn(redis, "set").mockRejectedValue(new Error("Redis unavailable"))
    const message = start().sendContact({ first_name: SPAM, last_name: "Wang", phone_number: "+39123" })
    await settle([message])

    expect(mocks.tgLogger.logUnforwardedEvidence).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message_id: message.id }),
      expect.stringContaining("Campaign spam"),
      `${SPAM} Wang +39123`
    )
    expect(deleted()).toEqual([message.id])
  })
})

describe("an account that is busy", () => {
  it("is muted as soon as the operation in progress ends", async () => {
    const { send } = start()
    const decision = decide(3000)
    const message = send(SPAM)
    await vi.advanceTimersByTimeAsync(2900)
    expect(deleted()).toEqual([])
    await vi.advanceTimersByTimeAsync(600)
    await Promise.all([decision, message.done])
    expect(deleted()).toEqual([message.id])
    expect(status()).toBe("restricted")
  })

  it("does not hold up other accounts in other chats", async () => {
    const { send } = start()
    void decide(5000)
    const waiting = send(SPAM)
    const other = send(SPAM, B, { ...user, id: 43 })
    await vi.advanceTimersByTimeAsync(200)
    await other.done
    expect(deleted()).toEqual([other.id])
    await settle([waiting])
  })

  it.each([
    { operation: "campaign quarantine", text: SPAM },
    { operation: "confirmed campaign enforcement", text: CONFIRMED },
  ])("still has its message deleted after the wait: $operation", async ({ operation, text }) => {
    await redis.set(leaseKey, "another process")
    const { send } = start()
    const message = send(text)
    await vi.advanceTimersByTimeAsync(WAIT_MS - 1000)
    expect(deleted()).toEqual([])
    await settle([message], 2000)

    expect(deleted()).toEqual([message.id])
    expect(copied()).toEqual([message.id])
    expect(status()).toBe("member")
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      { actorId: user.id, chatId: A, operation },
      "[CampaignSpam] Account still busy; operation skipped"
    )
  })

  it("has every message deleted, however many are waiting", async () => {
    const { send } = start("overlapping")
    const sent = Array.from({ length: 80 }, () => send(SPAM))
    await settle(sent, 3 * WAIT_MS)
    expect(deleted()).toEqual(ids(sent))
    expect(cards()).toHaveLength(1)
  })

  it("goes through its admission checks after the wait, and a failure is reported", async () => {
    const { join, requestToJoin, send } = start()
    void decide(2000)
    await settle([join(A), requestToJoin(B)])
    for (const chatId of [A, B]) expect(await reputation.pendingState(chatId, user.id)).toBe("unrestricted")

    await redis.set(leaseKey, "another process")
    await settle([join(C)])
    await settle([requestToJoin(C)])
    await settle([send("Buongiorno")])
    expect(vi.mocked(logger.error).mock.calls.map(([details]) => details)).toEqual([
      { actorId: user.id, chatId: C, operation: "direct-join admission state" },
      { actorId: user.id, chatId: C, operation: "join admission state" },
      { actorId: user.id, chatId: A, operation: "first-post check completion" },
    ])
    expect(calls.filter(({ method }) => method === "approveChatJoinRequest")).toHaveLength(2)
  })

  it("makes a moderator's decision fail at once", async () => {
    void decide(1000)
    await expect(decide(0)).rejects.toThrow(CampaignActorOperationBusyError)
    await expect(reputation.releaseConfirmedIfCurrent(actor, 0, undefined, async () => true)).rejects.toThrow(
      CampaignActorOperationBusyError
    )
    await vi.advanceTimersByTimeAsync(1000)
  })
})

describe("a message waiting for a moderator's decision", () => {
  const moderator = { user: admin, basis: "idp_permission" as const }
  const chat = { id: A, type: "supergroup" as const, title: "Group" }
  const review = { cardMessageId: 60, attempts: 1, firstAttemptAt: 1000, suspicion: "medium" as const }

  it.each([{ text: SPAM }, { text: CONFIRMED }])("is only deleted when the account is released: $text", async ({
    text,
  }) => {
    await reputation.runActorOperation(actor, (mutations) => mutations.markCurrentReview(A, "review", review))
    const release = reputation.releaseConfirmedIfCurrent(actor, 0, { chatId: A, reviewId: "review" }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return (await Moderation.unmute(user, chat, moderator)).isOk()
    })
    const message = start().send(text)
    await settle([message])

    await expect(release).resolves.toBe("released")
    expect(deleted()).toEqual([message.id])
    expect(copied()).toEqual([message.id])
    expect(status()).toBe("member")
    expect(cards()).toEqual([])
    expect(mocks.tgLogger.banAll).not.toHaveBeenCalled()
  })

  it("is only deleted, like all those written before the release", async () => {
    const { send } = start()
    const sent = [send(SPAM), send(SPAM), send(SPAM), send(SPAM), send(SPAM, B)]
    const release = () =>
      reputation
        .releaseConfirmedIfCurrent(actor, 0, undefined, async () =>
          (await Moderation.unmute(user, chat, moderator)).isOk()
        )
        .catch(() => "busy")
    while (cards().length === 0) await vi.advanceTimersByTimeAsync(1)
    // The moderator presses again until the account is not busy.
    let outcome = "busy"
    while (outcome === "busy") [outcome] = await Promise.all([release(), vi.advanceTimersByTimeAsync(20)])
    expect(outcome).toBe("released")
    expect(deleted().length).toBeLessThan(sent.length)
    await settle(sent)

    expect(deleted()).toEqual(ids(sent))
    expect(copied()).toEqual(ids(sent))
    expect([A, B].map(status)).toEqual(["member", "member"])
    expect(cards()).toHaveLength(1)
  })

  it("logs the text before deleting a message that cannot be forwarded after release", async () => {
    mocks.tgLogger.preserveEvidence.mockResolvedValueOnce(null)
    const deleteMessages = vi.spyOn(Moderation, "deleteMessages")
    const release = reputation.releaseConfirmedIfCurrent(actor, 0, undefined, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return true
    })
    const message = start().send(SPAM)
    await settle([message])

    await expect(release).resolves.toBe("released")
    expect(mocks.tgLogger.logUnforwardedEvidence).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message_id: message.id }),
      expect.stringContaining("Campaign spam"),
      SPAM
    )
    expect(mocks.tgLogger.logUnforwardedEvidence).toHaveBeenCalledBefore(deleteMessages)
    expect(deleted()).toEqual([message.id])
    expect(cards()).toEqual([])
  })

  it("does not protect what the account writes after the release", async () => {
    await reputation.clearConfirmed(actor)
    await vi.advanceTimersByTimeAsync(2000)
    await settle([start().send(SPAM)])
    expect(status()).toBe("restricted")
    expect(cards()).toHaveLength(1)
  })

  it("is deleted when the account is banned, and the ban stays", async () => {
    await reputation.runActorOperation(actor, (mutations) => mutations.markCurrentReview(A, "review", review))
    const { send } = start()
    const confirmation = reputation.runActorOperation(actor, async (mutations) => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      await Moderation.ban(user, chat, moderator, null)
      await mutations.recordDeniedActor()
      await mutations.clearCurrentReview(A, "review")
    })
    const message = send(SPAM)
    await settle([message])
    await confirmation

    expect(deleted()).toEqual([message.id])
    expect(status()).toBe("kicked")
    expect(cards()).toEqual([])
  })

  it("is deleted without a mute or a new review when another chat confirms the account", async () => {
    const confirmation = reputation.runActorOperation(actor, async (mutations) => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      await mutations.recordDeniedActor()
    })
    const message = start().send(SPAM, B)
    await settle([message])
    await confirmation

    expect(deleted()).toEqual([message.id])
    expect(copied()).toEqual([message.id])
    expect(mutes()).toEqual([])
    expect(cards()).toEqual([])
  })
})

describe("a direct join waiting for a moderator's decision", () => {
  it("is not held for the denial that a release removed", async () => {
    await reputation.recordDeniedUser(user.id)
    const release = reputation.releaseConfirmedIfCurrent(actor, Date.now() + 1, undefined, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return true
    })
    await settle([start().join(A)])

    await expect(release).resolves.toBe("released")
    expect(status()).toBe("member")
    expect(await reputation.pendingState(A, user.id)).toBe("unrestricted")
    expect(cards()).toEqual([])
  })

  it("is held when the account was confirmed in the meantime", async () => {
    const confirmation = reputation.runActorOperation(actor, async (mutations) => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      await mutations.recordDeniedActor()
    })
    await settle([start().join(A)])
    await confirmation

    expect(status()).toBe("restricted")
    expect(await reputation.pendingState(A, user.id)).toBe("review")
    expect(cards()).toHaveLength(1)
  })
})

describe("a join request waiting for a moderator's decision", () => {
  it("is declined when the account was confirmed in the meantime", async () => {
    const confirmation = reputation.runActorOperation(actor, async (mutations) => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      await mutations.recordDeniedActor()
    })
    await settle([start().requestToJoin(A)])
    await confirmation

    const answers = calls.map(({ method }) => method).filter((method) => method.endsWith("JoinRequest"))
    expect(answers).toEqual(["declineChatJoinRequest"])
    expect(await reputation.pendingState(A, user.id)).toBeNull()
  })
})
