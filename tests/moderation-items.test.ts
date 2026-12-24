import { TRPCClientError } from "@trpc/client"
import type { Context } from "grammy"
import type { Message } from "grammy/types"
import { err, ok } from "neverthrow"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  entries: new Map<string, unknown>(),
  pending: new Set<string>(),
  redisReady: true,
  /** How many of the next reads, writes and saves of a pending id fail. */
  failing: { read: 0, write: 0, sAdd: 0 },
  sync: vi.fn(),
  ban: vi.fn(),
  authorizeAction: vi.fn(),
  storedUser: vi.fn(),
  items: null as unknown as import("@/modules/moderation-items").ModerationItems,
}))

vi.mock("@/env", () => ({ env: { BOT_TOKEN: "1:test-token" } }))
vi.mock("@/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/redis", () => ({
  redis: {
    sMembers: async () => [...mocks.pending],
    sAdd: async (_key: string, id: string) => {
      if (mocks.failing.sAdd-- > 0) throw new Error("redis error")
      return mocks.pending.add(id)
    },
    sRem: async (_key: string, id: string) => mocks.pending.delete(id),
  },
}))
vi.mock("@/backend", () => ({
  serviceBackend: { tg: { moderation: { sync: { mutate: mocks.sync } } } },
  backendFor: vi.fn(),
  backendAs: vi.fn(),
}))
vi.mock("@/access", () => ({ authorizeAction: mocks.authorizeAction, PERMISSION: {} }))
vi.mock("@/modules", () => ({ modules: { get: () => mocks.items } }))
vi.mock("@/modules/moderation", () => ({
  Moderation: { ban: mocks.ban },
  moderatorFor: (user: unknown) => ({ user, basis: "idp_permission" }),
}))
vi.mock("@/middlewares/message-user-storage", () => ({
  MessageUserStorage: { getInstance: () => ({ getStoredUser: mocks.storedUser }) },
}))
vi.mock("@/lib/redis-fallback-adapter", () => ({
  RedisFallbackAdapter: class {
    private prefix: string
    constructor(options: { prefix: string }) {
      this.prefix = options.prefix
    }
    ready = () => mocks.redisReady
    private fail(operation: "read" | "write") {
      if (this.prefix === "moderation-item" && mocks.failing[operation]-- > 0) throw new Error("redis error")
    }
    read = async (key: string) => {
      this.fail("read")
      return mocks.redisReady ? mocks.entries.get(`${this.prefix}:${key}`) : undefined
    }
    write = async (key: string, value: unknown) => {
      this.fail("write")
      mocks.entries.set(`${this.prefix}:${key}`, value)
    }
    delete = async (key: string) => void mocks.entries.delete(`${this.prefix}:${key}`)
  },
}))

import type { CallbackCtx } from "@/lib/menu"
import { newKeyboardId } from "@/lib/menu"
import { ModuleCoordinator } from "@/lib/modules"
import { ModerationItems } from "@/modules/moderation-items"
import type { ModerationItem } from "@/modules/moderation-items/contract"
import { applyChange, cut, grantedMessageItem, plainFeedback, reportItem } from "@/modules/moderation-items/item"
import { SyncQueue } from "@/modules/moderation-items/sync-queue"
import { reportMenu } from "@/modules/tg-logger/report"
import type { ModuleShared } from "@/utils/types"

const GROUP_ID = -1000000000099
const CARD_ID = 900
const report = {
  message: {
    message_id: 5,
    date: 1_700_000_000,
    chat: { id: -1001139229000, type: "supergroup" as const, title: "Group" },
    from: { id: 42, is_bot: false, first_name: "Spam", last_name: "Mer", username: "spammer" },
    text: "Guadagna 500€ al giorno",
  } as Message & { from: NonNullable<Message["from"]> },
  reporter: { id: 43, is_bot: false, first_name: "Reporter" },
}
const actor = { sub: "usr_1", telegramId: "77", displayName: "Ada" }

const api = {
  getChat: vi.fn(async () => ({})),
  editMessageText: vi.fn(async (_chat: number, _id: number, _text: string) => true),
  editMessageReplyMarkup: vi.fn(async () => true),
}
let items: ModerationItems

async function start() {
  const module = new ModerationItems()
  const coordinator = new ModuleCoordinator(
    {
      moderationItems: module,
      tgLogger: { groupId: GROUP_ID } as never,
      influx: { writePoint: vi.fn() } as never,
    },
    async () =>
      ({ api, botInfo: { id: 7, is_bot: true, first_name: "Bot", username: "bot" } }) as unknown as ModuleShared
  )
  await coordinator.ready()
  mocks.items = module
  return module
}

/** Posts a report card and waits until the backend knows it. */
async function openReport() {
  const id = newKeyboardId()
  await reportMenu(report, id)
  await items.open(reportItem(id, report), { messageId: CARD_ID })
  await vi.waitFor(() => expect(mocks.pending.size).toBe(0))
  return id
}
const telegramPress = { from: { id: 77, is_bot: false, first_name: "Ada" } } as CallbackCtx<Context>
const lastSync = () => mocks.sync.mock.calls.at(-1)?.[0] as ModerationItem

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.entries.clear()
  mocks.pending.clear()
  mocks.redisReady = true
  mocks.failing = { read: 0, write: 0, sAdd: 0 }
  mocks.sync.mockReset().mockResolvedValue({ stored: true })
  mocks.ban.mockReset().mockResolvedValue(ok({ messagesDeleted: true, kept: [] }))
  mocks.authorizeAction.mockReset().mockResolvedValue({ allowed: true, basis: "idp_permission" })
  mocks.storedUser.mockResolvedValue({ id: 77, is_bot: false, first_name: "Ada", last_name: "Lovelace" })
  items = await start()
  return () => items.stop()
})

describe("moderation items", () => {
  it("sends a new card to the backend, and keeps it sealed in Redis", async () => {
    const id = await openReport()

    expect(lastSync()).toMatchObject({
      id,
      kind: "report",
      version: 1,
      target: { id: 42, name: "Spam Mer", username: "spammer" },
      reporter: { id: 43, name: "Reporter", username: null },
      chat: { id: -1001139229000, title: "Group" },
      cardUrl: `https://t.me/c/99/${CARD_ID}`,
      message: { text: "Guadagna 500€ al giorno", media: null, url: "https://t.me/c/1139229000/5" },
      done: [],
      resolution: null,
    })
    const stored = JSON.stringify(mocks.entries.get(`moderation-item:${id}`))
    expect(stored).toContain("sealed")
    expect(stored).not.toContain("Guadagna")
  })

  it("runs a dashboard press as the moderator, and records it as theirs", async () => {
    const id = await openReport()
    const answer = await items.press({ itemId: id, action: "ban", actor })

    expect(mocks.ban.mock.calls[0][2]).toMatchObject({ user: { id: 77, first_name: "Ada" } })
    expect(mocks.authorizeAction).toHaveBeenCalledWith(expect.objectContaining({ actorId: 77 }))
    const [chatId, messageId, text] = api.editMessageText.mock.calls[0]
    expect([chatId, messageId]).toEqual([GROUP_ID, CARD_ID])
    expect(text).toContain("Ada")
    expect(answer).toMatchObject({
      status: "done",
      item: { version: 2, resolution: { outcome: "banned", via: "dashboard", by: { id: 77, name: "Ada Lovelace" } } },
    })
    await vi.waitFor(() => expect(lastSync().resolution?.outcome).toBe("banned"))
  })

  it("explains a refusal and leaves the card open", async () => {
    const id = await openReport()
    mocks.ban.mockResolvedValueOnce(
      err({ code: "CANNOT_MOD_GROUPADMIN", strError: "You cannot moderate a group admin" })
    )
    expect(await items.press({ itemId: id, action: "ban", actor })).toMatchObject({
      status: "refused",
      message: "You cannot moderate a group admin",
      item: { version: 1, resolution: null },
    })

    mocks.authorizeAction.mockResolvedValueOnce({ allowed: false })
    expect(await items.press({ itemId: id, action: "ban", actor })).toMatchObject({
      status: "refused",
      message: "You don't have enough permissions",
    })
    mocks.ban.mockRejectedValueOnce(new Error("boom"))
    expect(await items.press({ itemId: id, action: "ban", actor })).toMatchObject({ status: "refused" })
    expect(await items.press({ itemId: id, action: "ban", actor: { ...actor, telegramId: null } })).toMatchObject({
      status: "refused",
    })
  })

  it("acts once when Telegram and the dashboard press together", async () => {
    const id = await openReport()
    const [first, second] = await Promise.all([
      items.press({ itemId: id, action: "ban", actor }),
      items.press({ itemId: id, action: "ban", actor: { ...actor, telegramId: "78" } }),
    ])
    expect(mocks.ban).toHaveBeenCalledOnce()
    expect([first.status, second.status]).toEqual(["done", "refused"])
    expect(second.item?.resolution?.outcome).toBe("banned")
  })

  it("closes a card whose buttons no longer work, and does not know one it never had", async () => {
    const id = await openReport()
    for (const key of mocks.entries.keys()) if (key.startsWith("menu-data")) mocks.entries.delete(key)
    expect(await items.press({ itemId: id, action: "ban", actor })).toMatchObject({
      status: "gone",
      item: { resolution: { outcome: "handled", by: null } },
    })
    expect(api.editMessageReplyMarkup).toHaveBeenCalled()

    expect(await items.press({ itemId: "unknown", action: "ban", actor })).toEqual({
      status: "gone",
      message: null,
      item: null,
    })
    mocks.redisReady = false
    expect((await items.press({ itemId: id, action: "ban", actor })).status).toBe("unavailable")
  })

  it("ignores the buttons of a card posted before items existed", async () => {
    await items.settle("older-card", { outcome: "banned" }, telegramPress)
    expect(mocks.sync).not.toHaveBeenCalled()
  })

  it("keeps a decision taken before the card was recorded", async () => {
    const id = newKeyboardId()
    await reportMenu(report, id)
    await items.settle(id, { outcome: "ignored" }, telegramPress)
    expect(mocks.sync).not.toHaveBeenCalled()
    await items.open(reportItem(id, report), { messageId: CARD_ID })
    await vi.waitFor(() => expect(mocks.pending.size).toBe(0))
    expect(mocks.sync).toHaveBeenCalledOnce()
    expect(lastSync()).toMatchObject({ resolution: { outcome: "ignored", via: "telegram", by: { id: 77 } } })
  })

  it.each(["read", "write"] as const)("records a decision later when the %s fails", async (operation) => {
    await items.stop()
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    try {
      items = await start()
      const id = await openReport()
      mocks.failing[operation] = 1
      await items.settle(id, { outcome: "banned" }, telegramPress)
      expect(lastSync().resolution).toBeNull()
      vi.advanceTimersByTime(5_000)
      await vi.waitFor(() => expect(lastSync()).toMatchObject({ version: 2, resolution: { outcome: "banned" } }))
    } finally {
      await items.stop()
      vi.useRealTimers()
    }
  })

  it("does not call an action refused when only reading the item back fails", async () => {
    const id = await openReport()
    mocks.ban.mockImplementationOnce(async () => {
      // the next read records the outcome, the one after it is the answer's
      const settle = items.settle.bind(items)
      vi.spyOn(items, "settle").mockImplementationOnce(async (...args) => {
        await settle(...args)
        mocks.failing.read = 1
      })
      return ok({ messagesDeleted: true, kept: [] })
    })
    expect(await items.press({ itemId: id, action: "ban", actor })).toMatchObject({ status: "done", item: null })
    await vi.waitFor(() => expect(lastSync().resolution?.outcome).toBe("banned"))
  })

  it("forgets a record it can no longer open, so the card ends in the dashboard", async () => {
    const id = await openReport()
    mocks.entries.set(`moderation-item:${id}`, { keepUntil: Date.now() + 60_000, sealed: "sealed-with-another-token" })
    expect(await items.press({ itemId: id, action: "ban", actor })).toEqual({
      status: "gone",
      message: null,
      item: null,
    })
    expect(mocks.ban).not.toHaveBeenCalled()
    expect(mocks.entries.has(`moderation-item:${id}`)).toBe(false)
  })

  it("drops an update the backend refuses, and keeps one for a backend that does not know it yet", async () => {
    const refusal = (code: string) =>
      new TRPCClientError(code, { result: { error: { message: code, code: -1, data: { code } } } as never })
    mocks.sync.mockRejectedValueOnce(refusal("BAD_REQUEST"))
    await openReport()
    expect(mocks.sync).toHaveBeenCalledOnce()

    mocks.sync.mockRejectedValue(refusal("NOT_FOUND"))
    const id = newKeyboardId()
    await reportMenu(report, id)
    await items.open(reportItem(id, report), { messageId: CARD_ID })
    await vi.waitFor(() => expect(mocks.sync.mock.calls.length).toBeGreaterThan(1))
    await items.stop()
    expect([...mocks.pending]).toEqual([id])
  })

  it("delivers after a restart what the backend had not received", async () => {
    mocks.sync.mockRejectedValue(new Error("backend down"))
    const id = newKeyboardId()
    await reportMenu(report, id)
    await items.open(reportItem(id, report), { messageId: CARD_ID })
    await vi.waitFor(() => expect(mocks.sync).toHaveBeenCalled())
    await items.stop()
    expect([...mocks.pending]).toEqual([id])

    mocks.sync.mockReset().mockResolvedValue({ stored: true })
    items = await start()
    await vi.waitFor(() => expect(mocks.pending.size).toBe(0))
    expect(lastSync()).toMatchObject({ id, version: 1 })
  })
})

describe("sync queue", () => {
  it("saves again a pending id that could not be saved", async () => {
    let now = 0
    const saved = new Set<string>()
    const add = vi.fn(async (id: string) => saved.add(id)).mockRejectedValueOnce(new Error("redis error"))
    const send = vi.fn(async () => {}).mockRejectedValue(new Error("backend down"))
    const queue = new SyncQueue({
      send,
      givesUp: () => false,
      saved: { load: async () => [], add, remove: async (id) => saved.delete(id) },
      logger: { warn: vi.fn(), error: vi.fn() },
      now: () => now,
    })
    queue.add("item")
    await queue.flush()
    now += 1_000
    await queue.flush()
    expect([...saved]).toEqual(["item"])

    send.mockResolvedValue(undefined)
    now += 10_000
    await queue.flush()
    expect(saved.size).toBe(0)
  })
})

describe("item changes", () => {
  const base: ModerationItem = {
    ...reportItem("item", report),
    version: 1,
    cardUrl: null,
    done: [],
    resolution: null,
  }
  const ada = { by: { id: 77, is_bot: false, first_name: "Ada" }, via: "telegram" as const }

  it("lets a stronger action replace an outcome, and an unknown decision never", () => {
    const deleted = applyChange(base, { outcome: "deleted" }, ada)
    expect(deleted).toMatchObject({ version: 2, resolution: { outcome: "deleted" } })
    if (!deleted) throw new Error("unreachable")
    expect(applyChange(deleted, { outcome: "banned" }, ada)).toMatchObject({
      version: 3,
      resolution: { outcome: "banned" },
    })
    expect(applyChange(deleted, { outcome: "handled" }, ada)).toBeNull()
  })

  it("keeps a granted message open until both its actions are taken", () => {
    const item = { ...base, ...grantedMessageItem("item", report.message, report.message.from) }
    const first = applyChange(item, { done: "delete" }, ada)
    expect(first).toMatchObject({ done: ["delete"], resolution: null })
    if (!first) throw new Error("unreachable")
    expect(applyChange(first, { done: "delete" }, ada)).toBeNull()
    expect(applyChange(first, { done: "interrupt" }, ada)).toMatchObject({ resolution: { outcome: "handled" } })
  })

  it("turns the buttons' feedback into plain text", () => {
    expect(plainFeedback("❌ You don't have enough permissions")).toBe("You don't have enough permissions")
    expect(plainFeedback("This user has special roles so cannot be banned\\.")).toBe(
      "This user has special roles so cannot be banned."
    )
    expect(plainFeedback("Check [here](https://t.me/c/1/2)")).toBe("Check here")
    expect(plainFeedback("*BAN All ERROR\\!* 5 \\* 3")).toBe("BAN All ERROR! 5 * 3")
    expect(plainFeedback("☑️")).toBeNull()
    expect(plainFeedback(undefined)).toBeNull()
  })

  it("cuts a text without halving an emoji", () => {
    expect(cut("ab😀", 3)).toBe("ab")
    expect(cut("ab😀", 4)).toBe("ab😀")
  })

  it("names what a message without text carries", () => {
    const animation = {
      ...report.message,
      text: undefined,
      animation: {},
      document: {},
    } as unknown as typeof report.message
    expect(reportItem("item", { ...report, message: animation }).message).toMatchObject({
      text: null,
      media: "animation",
    })
  })
})
