import { sequentialize } from "@grammyjs/runner"
import { Bot } from "grammy"
import type { Update } from "grammy/types"
import { err, ok } from "neverthrow"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  entries: new Map<string, unknown>(),
  banAll: vi.fn(),
  ban: vi.fn(),
  kick: vi.fn(),
  deleteMessages: vi.fn(),
  authorizeAction: vi.fn(),
  settle: vi.fn(async () => {}),
}))

vi.mock("@/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/redis", () => ({ redis: {} }))
vi.mock("@/backend", () => ({ backendFor: vi.fn(), backendAs: vi.fn() }))
vi.mock("@/access", () => ({ authorizeAction: mocks.authorizeAction, PERMISSION: {} }))
vi.mock("@/modules", () => ({ modules: { get: () => ({ banAll: mocks.banAll, settle: mocks.settle }) } }))
vi.mock("@/modules/moderation", () => ({
  Moderation: { ban: mocks.ban, kick: mocks.kick, deleteMessages: mocks.deleteMessages },
  moderatorFor: (user: unknown) => ({ user, basis: "idp_permission" }),
}))
vi.mock("@/lib/redis-fallback-adapter", () => ({
  RedisFallbackAdapter: class {
    ready = () => true
    read = async (key: string) => mocks.entries.get(key)
    write = async (key: string, value: unknown) => void mocks.entries.set(key, value)
    delete = async (key: string) => void mocks.entries.delete(key)
  },
}))

import { MenuGenerator } from "@/lib/menu"
import { type Report, reportMenu } from "@/modules/tg-logger/report"
import { getUpdateConcurrencyKeys } from "@/utils/bot-resilience"

const CARD_ID = 900
const report = {
  message: {
    message_id: 5,
    date: 1,
    chat: { id: -1001, type: "supergroup", title: "Group" },
    from: { id: 42, is_bot: false, first_name: "Spammer" },
  },
  reporter: { id: 43, is_bot: false, first_name: "Reporter" },
} as Report

/** Sends a report card and returns a function that presses its buttons. */
async function sendReport({
  editFails = false,
  cardId = CARD_ID,
  translation = undefined as Report["translation"],
} = {}) {
  const keyboard = await reportMenu({ ...report, translation })
  const buttons = keyboard.inline_keyboard.flat()
  const answers: string[] = []
  const edits: string[] = []
  const bot = new Bot("1:test", { botInfo: { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" } as never })
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === "answerCallbackQuery") answers.push(("text" in payload && payload.text?.toString()) || "")
    if (method === "editMessageText") {
      if (editFails) return { ok: false, error_code: 400, description: "Bad Request: message can't be edited" }
      edits.push("text" in payload ? String(payload.text) : "")
    }
    return { ok: true, result: { id: -1001, type: "supergroup", title: "Group" } as never }
  })
  bot.use(sequentialize(getUpdateConcurrencyKeys))
  bot.use(MenuGenerator.getInstance())

  let updateId = 0
  const press = (text: string, moderator: string) => {
    const button = buttons.find((b) => b.text.includes(text))
    return bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId),
        chat_instance: "1",
        from: { id: 100 + updateId, is_bot: false, first_name: moderator },
        message: {
          message_id: cardId,
          date: 1,
          chat: { id: -10099, type: "supergroup", title: "Management" },
          text: "Report",
        },
        data: button && "callback_data" in button ? button.callback_data : "",
      },
    } as Update)
  }
  return { press, answers, edits }
}

/** What the dashboard was told, in order. */
const outcomes = () => mocks.settle.mock.calls.map((call: unknown[]) => call[1])

describe("report menu", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.settle.mockResolvedValue(undefined)
    mocks.entries.clear()
    mocks.authorizeAction.mockResolvedValue({ allowed: true, basis: "idp_permission" })
    mocks.banAll.mockResolvedValue({ started: true, message: "started" })
    mocks.ban.mockResolvedValue(ok({ messagesDeleted: true, kept: [] }))
    mocks.kick.mockResolvedValue(ok({ messagesDeleted: true, kept: [] }))
    mocks.deleteMessages.mockResolvedValue(ok(null))
  })

  it("starts one network ban when two moderators press together", async () => {
    const { press, answers, edits } = await sendReport()
    await Promise.all([press("BAN ALL", "Ada"), press("BAN ALL", "Bob")])

    expect(mocks.banAll).toHaveBeenCalledOnce()
    expect(mocks.banAll.mock.calls[0][5]).toBe(`report-${CARD_ID}`)
    expect(edits).toHaveLength(1)
    expect(edits[0]).toContain("Ada")
    expect(answers).toEqual(["", "☑️ This report was already handled, or is too old"])
    expect(outcomes()).toEqual([{ outcome: "ban_all" }])
  })

  it("keeps the translation on a resolved card, cut to leave room for the resolution", async () => {
    const { press, edits } = await sendReport({ translation: { text: ".".repeat(4096), from: "zh-Hans" } })
    await press("Ignore", "Ada")

    expect(edits[0]).toContain("*Translated from Simplified Chinese:*\n>\\.")
    expect(edits[0]).toContain("…\n\\-\\-")
    expect(edits[0]).toContain("Resolved by")
    expect(edits[0].replaceAll("\\", "").length).toBeLessThan(4096)
  })

  it("does not ban after another moderator ignored the report", async () => {
    const { press } = await sendReport()
    await Promise.all([press("Ignore", "Ada"), press("BAN ALL", "Bob")])

    expect(mocks.banAll).not.toHaveBeenCalled()
  })

  it.each([
    { first: "Del", second: "Kick", runs: mocks.kick },
    { first: "Del", second: "🚫 Ban", runs: mocks.ban },
    { first: "Kick", second: "🚫 Ban", runs: mocks.ban },
    { first: "🚫 Ban", second: "BAN ALL", runs: mocks.banAll },
  ])("lets $second win over $first when they are pressed together", async ({ first, second, runs }) => {
    const { press, edits } = await sendReport()
    await Promise.all([press(first, "Ada"), press(second, "Bob")])

    expect(runs).toHaveBeenCalledOnce()
    expect(edits.at(-1)).toContain("Bob")
    expect(outcomes()).toHaveLength(2)
  })

  it.each([
    { first: "🚫 Ban", second: "Kick", skipped: mocks.kick },
    { first: "🚫 Ban", second: "Del", skipped: mocks.deleteMessages },
    { first: "Kick", second: "Del", skipped: mocks.deleteMessages },
    { first: "BAN ALL", second: "🚫 Ban", skipped: mocks.ban },
  ])("ignores $second after a stronger $first", async ({ first, second, skipped }) => {
    const { press, edits, answers } = await sendReport()
    await Promise.all([press(first, "Ada"), press(second, "Bob")])

    expect(skipped).not.toHaveBeenCalled()
    expect(edits).toHaveLength(1)
    expect(edits[0]).toContain("Ada")
    expect(answers.at(-1)).toContain("already handled")
  })

  it("does not let Ignore reopen or rewrite a settled report", async () => {
    const { press, edits } = await sendReport()
    await Promise.all([press("Del", "Ada"), press("Ignore", "Bob"), press("🚫 Ban", "Cleo")])

    expect(edits).toHaveLength(2)
    expect(edits[0]).toContain("Ada")
    expect(edits[1]).toContain("Cleo")
  })

  it("settles a report whose kick was skipped because the user is already banned", async () => {
    mocks.kick.mockResolvedValue(err({ code: "ALREADY_BANNED", strError: "The user is already banned" }))
    const { press, edits, answers } = await sendReport()
    await Promise.all([press("Kick", "Ada"), press("Kick", "Bob")])

    expect(mocks.kick).toHaveBeenCalledOnce()
    expect(edits).toHaveLength(1)
    expect(edits[0]).toContain("already banned")
    expect(answers[0]).toBe("☑️ The user is already banned")
    expect(outcomes()).toEqual([{ outcome: "already_banned" }])
  })

  it("settles a report with BAN ALL when the user is already banned from all groups", async () => {
    mocks.banAll.mockResolvedValue({ started: false, alreadyBanned: true, message: "Already banned from all groups" })
    const { press, edits, answers } = await sendReport()
    await press("BAN ALL", "Ada")
    await press("BAN ALL", "Bob")

    expect(mocks.banAll).toHaveBeenCalledOnce()
    expect(edits).toHaveLength(1)
    expect(edits[0]).toContain("BAN ALL \\(already banned\\)")
    expect(answers).toEqual(["☑️ Already banned from all groups", "☑️ This report was already handled, or is too old"])
  })

  it("leaves the report open when BAN ALL cannot start", async () => {
    mocks.banAll.mockResolvedValue({ started: false, message: "Try again later" })
    const { press, edits, answers } = await sendReport()
    await press("BAN ALL", "Ada")

    expect(edits).toHaveLength(0)
    expect(answers).toEqual(["❌ Try again later"])
  })

  it("does not overlap the actions of two reports about the same user", async () => {
    const steps: string[] = []
    mocks.ban.mockImplementation(async () => {
      steps.push("ban started")
      await new Promise((resolve) => setTimeout(resolve, 10))
      steps.push("ban finished")
      return ok({ messagesDeleted: true, kept: [] })
    })
    mocks.banAll.mockImplementation(async () => {
      steps.push("ban all started")
      return { started: true, message: "started" }
    })
    const first = await sendReport({ cardId: 1 })
    const second = await sendReport({ cardId: 2 })
    await Promise.all([first.press("🚫 Ban", "Ada"), second.press("BAN ALL", "Bob")])

    expect(steps).toEqual(["ban started", "ban finished", "ban all started"])
  })

  it("settles the report even if its card cannot be edited", async () => {
    const { press } = await sendReport({ editFails: true })
    await press("BAN ALL", "Ada")
    await press("BAN ALL", "Bob")

    expect(mocks.banAll).toHaveBeenCalledOnce()
  })

  it("leaves the report open when the action is refused", async () => {
    const { press, answers } = await sendReport()
    mocks.ban.mockResolvedValueOnce(err({ strError: "You cannot moderate a group admin" }))
    await press("Ban", "Ada")
    mocks.authorizeAction.mockResolvedValueOnce({ allowed: false })
    await press("Ban", "Bob")
    await press("Ban", "Cleo")

    expect(mocks.ban).toHaveBeenCalledTimes(2)
    expect(answers).toEqual(["❌ You cannot moderate a group admin", "❌ You don't have enough permissions", ""])
    expect(outcomes()).toEqual([{ outcome: "banned" }])
  })
})
