import { GrammyError } from "grammy"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ModuleCoordinator } from "@/lib/modules"
import type { ModuleShared } from "@/utils/types"

const state = vi.hoisted(() => ({
  history: vi.fn(),
  groups: vi.fn(),
  latest: vi.fn(),
  initiate: vi.fn(),
}))
vi.mock("@/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/redis", () => ({ redis: {} }))
vi.mock("@/lib/redis-fallback-adapter", () => ({ RedisFallbackAdapter: class {} }))
vi.mock("@/backend", () => ({
  serviceBackend: {
    tg: { auditLog: { getById: { query: state.history } }, groups: { getAll: { query: state.groups } } },
  },
}))
vi.mock("@/modules", () => ({
  modules: { get: () => ({ getLatestOperation: state.latest, initiateBanAll: state.initiate }) },
}))
vi.mock("@/modules/moderation/ban-all-immunity", () => ({ isBanAllImmune: async () => false }))
vi.mock("@/modules/tg-logger/report", () => ({ getReportText: vi.fn(), reportMenu: vi.fn() }))
vi.mock("@/modules/tg-logger/grants", () => ({ grantCreatedMenu: vi.fn(), grantMessageMenu: vi.fn() }))

import { TgLogger } from "@/modules/tg-logger"

const getChatMember = vi.fn()
const sendMessage = vi.fn()
const moderator = { user: { id: 7, is_bot: false, first_name: "Moderator" }, basis: "idp_permission" as const }

async function start(type: "BAN" | "UNBAN") {
  const tgLogger = new TgLogger(-1000000000099, {
    actionRequired: 10,
    adminActions: 5,
    autoModeration: 7,
    banAll: 13,
    deletedMessages: 130,
    exceptions: 3,
    grants: 402,
    groupManagement: 33,
  })
  const coordinator = new ModuleCoordinator(
    { tgLogger },
    async () => ({ api: { getChatMember, sendMessage } }) as unknown as ModuleShared
  )
  await coordinator.ready()
  return tgLogger.banAll(42, moderator, type, "command")
}

function refusal(errorCode: number, description: string) {
  return new GrammyError("refused", { ok: false, error_code: errorCode, description }, "getChatMember", {})
}

function expectNotStarted() {
  expect(sendMessage).not.toHaveBeenCalled()
  expect(state.initiate).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.resetAllMocks()
  state.history.mockResolvedValue([])
  state.groups.mockResolvedValue([
    { telegramId: -1001, hide: false },
    { telegramId: -1002, hide: false },
    { telegramId: -1003, hide: true },
  ])
  state.latest.mockResolvedValue(null)
  state.initiate.mockResolvedValue({ alreadyExisted: false, messageId: 1 })
  getChatMember.mockResolvedValue({ status: "left" })
  sendMessage.mockResolvedValue({ message_id: 1 })
})
afterEach(() => {
  vi.useRealTimers()
})

describe("BanAll on a user who is already banned", () => {
  it("does not start again", async () => {
    state.history.mockResolvedValue([{ type: "ban_all", groupId: null }])
    expect(await start("BAN")).toMatchObject({ started: false, alreadyBanned: true })
    expectNotStarted()
  })

  it.each([
    ["never banned", []],
    ["banned in one group only", [{ type: "ban", groupId: -1001 }]],
    ["unbanned since", [{ type: "unban_all" }, { type: "ban_all" }]],
  ])("starts for a user %s", async (_, history) => {
    state.history.mockResolvedValue(history)
    expect(await start("BAN")).toMatchObject({ started: true })
    expect(state.initiate).toHaveBeenCalledOnce()
  })

  it("starts while an UnbanAll is pending, whatever the audit log says", async () => {
    state.history.mockResolvedValue([{ type: "ban_all", groupId: null }])
    state.latest.mockResolvedValue({ type: "UNBAN", requestedAt: 1, pendingMessageId: 5 })
    expect(await start("BAN")).toMatchObject({ started: true })
  })

  it("trusts the latest operation over an audit log that lags behind", async () => {
    state.history.mockResolvedValue([{ type: "ban_all", groupId: null }])
    state.latest.mockResolvedValue({ type: "UNBAN", requestedAt: 1, pendingMessageId: null })
    expect(await start("BAN")).toMatchObject({ started: true })

    state.history.mockResolvedValue([])
    state.latest.mockResolvedValue({ type: "BAN", requestedAt: 2, pendingMessageId: null })
    expect(await start("BAN")).toMatchObject({ started: false, alreadyBanned: true })
  })

  it("reuses a BanAll in progress", async () => {
    state.latest.mockResolvedValue({ type: "BAN", requestedAt: 1, pendingMessageId: 5 })
    expect(await start("BAN")).toMatchObject({ started: true })
    expectNotStarted()
  })

  it("does not start when the audit log is unavailable", async () => {
    state.history.mockRejectedValue(new Error("backend unavailable"))
    const result = await start("BAN")
    expect(result.started).toBe(false)
    expect(result.alreadyBanned).toBeUndefined()
    expectNotStarted()
  })
})

describe("UnbanAll on a user who is not banned", () => {
  it("does not start when no group has a ban, and ignores hidden groups", async () => {
    getChatMember.mockImplementation(async (chatId: number) => ({ status: chatId === -1003 ? "kicked" : "member" }))
    expect(await start("UNBAN")).toMatchObject({ started: false })
    expect(getChatMember).toHaveBeenCalledTimes(2)
    expectNotStarted()
  })

  it("starts for a ban in a single group that the audit log does not know", async () => {
    getChatMember.mockImplementation(async (chatId: number) => ({ status: chatId === -1002 ? "kicked" : "member" }))
    expect(await start("UNBAN")).toMatchObject({ started: true })
  })

  it.each([
    ["is in force", () => state.history.mockResolvedValue([{ type: "ban_all", groupId: null }])],
    ["is pending", () => state.latest.mockResolvedValue({ type: "BAN", requestedAt: 1, pendingMessageId: 5 })],
  ])("starts without asking Telegram when a BanAll %s", async (_, arrange) => {
    arrange()
    expect(await start("UNBAN")).toMatchObject({ started: true })
    expect(getChatMember).not.toHaveBeenCalled()
  })

  it("checks the groups with a recorded ban first and stops there", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => -1001 - i)
    state.groups.mockResolvedValue(ids.map((telegramId) => ({ telegramId, hide: false })))
    state.history.mockResolvedValue([{ type: "ban", groupId: -1060 }])
    getChatMember.mockImplementation(async (chatId: number) => ({ status: chatId === -1060 ? "kicked" : "left" }))
    expect(await start("UNBAN")).toMatchObject({ started: true })
    expect(getChatMember).toHaveBeenCalledTimes(25)
  })

  it("scans every group, one batch per second", async () => {
    vi.useFakeTimers()
    const ids = Array.from({ length: 60 }, (_, i) => -1001 - i)
    state.groups.mockResolvedValue(ids.map((telegramId) => ({ telegramId, hide: false })))
    const result = start("UNBAN")
    await vi.advanceTimersByTimeAsync(999)
    expect(getChatMember).toHaveBeenCalledTimes(25)
    await vi.advanceTimersByTimeAsync(1001)
    expect(await result).toMatchObject({ started: false })
    expect(getChatMember).toHaveBeenCalledTimes(60)
  })

  it("takes a user unknown to the group as not banned there", async () => {
    getChatMember.mockRejectedValue(refusal(400, "Bad Request: user not found"))
    const result = await start("UNBAN")
    expect(result.message).toContain("not banned in any group")
    expectNotStarted()
  })

  it("says when some groups are out of the bot's reach", async () => {
    getChatMember.mockRejectedValueOnce(refusal(403, "Forbidden: bot was kicked from the supergroup chat"))
    const result = await start("UNBAN")
    expect(result.message).toContain("cannot access 1 group")
    expectNotStarted()
  })

  it("can revert a BanAll requested during the scan", async () => {
    state.latest.mockResolvedValueOnce(null)
    state.latest.mockResolvedValue({ type: "BAN", requestedAt: 1, pendingMessageId: 5 })
    expect(await start("UNBAN")).toMatchObject({ started: true })
    expect(state.initiate).toHaveBeenCalledOnce()
  })

  it("does not claim that the user is not banned when a group could not be checked", async () => {
    getChatMember.mockRejectedValueOnce(refusal(429, "Too Many Requests: retry after 5"))
    const result = await start("UNBAN")
    expect(result.started).toBe(false)
    expect(result.message).toContain("Cannot check")
    expectNotStarted()
  })
})
