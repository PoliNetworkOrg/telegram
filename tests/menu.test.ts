import { sequentialize } from "@grammyjs/runner"
import { Bot, type Context } from "grammy"
import type { InlineKeyboardMarkup, Update } from "grammy/types"
import { beforeEach, describe, expect, it, vi } from "vitest"

const redis = vi.hoisted(() => ({ entries: new Map<string, unknown>(), ready: true }))

vi.mock("@/logger", () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/redis", () => ({ redis: {} }))
vi.mock("@/lib/redis-fallback-adapter", () => ({
  RedisFallbackAdapter: class {
    ready = () => redis.ready
    read = async (key: string) => (redis.ready ? redis.entries.get(key) : undefined)
    write = async (key: string, value: unknown) => void redis.entries.set(key, value)
    delete = async (key: string) => void redis.entries.delete(key)
  },
}))

import { type CallbackCtx, MenuGenerator, newKeyboardId } from "@/lib/menu"
import { logger } from "@/logger"
import { getUpdateConcurrencyKeys } from "@/utils/bot-resilience"

const onBan = vi.fn()
const onIgnore = vi.fn()
const onExpired = vi.fn()
const onOutcome = vi.fn()
type Data = { target: number | null; note?: string }
const createKeyboard = MenuGenerator.getInstance<Context>().create<Data, string>(
  "test-menu",
  ({ target }) => target,
  [
    [
      { id: "ban", text: "Ban", cb: onBan },
      { text: "Ignore", cb: onIgnore },
    ],
  ],
  onExpired,
  { onOutcome }
)

type Call = [method: string, text?: string]
const BAN = 0
const IGNORE = 1

/** A bot wired like the real one, where buttons can be pressed. */
function createBot({ queryExpired = false } = {}) {
  const calls: Call[] = []
  const bot = new Bot("1:test", { botInfo: { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" } as never })
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push("text" in payload && typeof payload.text === "string" ? [method, payload.text] : [method])
    if (method === "answerCallbackQuery" && queryExpired)
      return { ok: false, error_code: 400, description: "Bad Request: query is too old" }
    return { ok: true, result: true as never }
  })
  bot.use(sequentialize(getUpdateConcurrencyKeys))
  bot.use(MenuGenerator.getInstance())

  let updateId = 0
  const press = (keyboard: InlineKeyboardMarkup, button: number, messageId = 5) => {
    const pressed = keyboard.inline_keyboard[0][button]
    return bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: "1",
        chat_instance: "1",
        from: { id: 40 + updateId, is_bot: false, first_name: "Moderator" },
        message: {
          message_id: messageId,
          date: 1,
          chat: { id: -1001, type: "supergroup", title: "Group" },
          text: "Report",
        },
        data: "callback_data" in pressed ? pressed.callback_data : "",
      },
    } as Update)
  }
  return { press, calls }
}

/** Makes a callback slow and records how many run together. */
function trackOverlap(...callbacks: Array<typeof onBan>) {
  const running = { now: 0, max: 0 }
  for (const callback of callbacks)
    callback.mockImplementation(async () => {
      running.max = Math.max(running.max, ++running.now)
      await new Promise((resolve) => setTimeout(resolve, 10))
      running.now--
      return { deleteData: true, feedback: "Done" }
    })
  return running
}

beforeEach(() => {
  vi.resetAllMocks()
  redis.entries.clear()
  redis.ready = true
  onBan.mockResolvedValue({ feedback: "Done", newData: { target: 1, note: "updated" } })
  onIgnore.mockResolvedValue({ feedback: "Ignored", deleteData: true })
  onExpired.mockResolvedValue(null)
  onOutcome.mockResolvedValue(undefined)
})

describe("menu outcomes", () => {
  it("keeps the outcome and the buttons of a press whose query expired meanwhile", async () => {
    const { press, calls } = createBot({ queryExpired: true })
    await press(await createKeyboard({ target: 1 }), BAN)

    expect(calls).toEqual([["answerCallbackQuery", "Done"]])
    expect(onExpired).not.toHaveBeenCalled()
    expect([...redis.entries.values()]).toEqual([{ target: 1, note: "updated" }])
  })

  it("removes the buttons when their data is gone, even if the query expired too", async () => {
    const { press, calls } = createBot({ queryExpired: true })
    const keyboard = await createKeyboard({ target: 1 })
    redis.entries.clear()
    await press(keyboard, BAN)

    expect(calls).toEqual([["editMessageReplyMarkup"], ["answerCallbackQuery", "This button is no longer available"]])
    expect(onBan).not.toHaveBeenCalled()
  })

  it("rolls back an action that throws, so that it can be pressed again", async () => {
    const { press, calls } = createBot()
    const keyboard = await createKeyboard({ target: 1 })
    const failure = new Error("backend down")
    onBan.mockRejectedValueOnce(failure)

    await press(keyboard, BAN)
    expect(calls).toEqual([["answerCallbackQuery", "⁉️ Something went wrong, try again"]])
    expect([...redis.entries.values()]).toEqual([{ target: 1 }])
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ err: failure }), expect.any(String))

    await press(keyboard, BAN)
    expect(calls.at(-1)).toEqual(["answerCallbackQuery", "Done"])
  })

  it("keeps the buttons while Redis is down, as their data may still be there", async () => {
    const { press, calls } = createBot()
    const keyboard = await createKeyboard({ target: 1 })
    redis.ready = false

    await press(keyboard, BAN)
    expect(calls).toEqual([["answerCallbackQuery", "⏳ Temporarily unavailable, try again shortly"]])

    redis.ready = true
    await press(keyboard, BAN)
    expect(onBan).toHaveBeenCalledOnce()
  })
})

describe("simultaneous presses", () => {
  it("runs an action once when two moderators press the same button", async () => {
    const { press, calls } = createBot()
    trackOverlap(onBan)
    const keyboard = await createKeyboard({ target: 1 })
    await Promise.all([press(keyboard, BAN), press(keyboard, BAN)])

    expect(onBan).toHaveBeenCalledOnce()
    expect(calls).toEqual([
      ["answerCallbackQuery", "Done"],
      ["editMessageReplyMarkup"],
      ["answerCallbackQuery", "This button is no longer available"],
    ])
  })

  it("lets only the first of two different buttons act on the same message", async () => {
    const { press } = createBot()
    const keyboard = await createKeyboard({ target: 1 })
    await Promise.all([press(keyboard, IGNORE), press(keyboard, BAN)])

    expect(onIgnore).toHaveBeenCalledOnce()
    expect(onBan).not.toHaveBeenCalled()
  })

  it("never overlaps two actions on the same target, even different ones on different messages", async () => {
    const { press } = createBot()
    const running = trackOverlap(onBan, onIgnore)
    const [first, second, third] = await Promise.all([1, 1, 1].map((target) => createKeyboard({ target })))
    await Promise.all([press(first, BAN, 1), press(second, IGNORE, 2), press(third, BAN, 3)])

    expect(onBan).toHaveBeenCalledTimes(2)
    expect(onIgnore).toHaveBeenCalledOnce()
    expect(running.max).toBe(1)
  })

  it("does not make actions on different targets wait for each other", async () => {
    const { press } = createBot()
    const running = trackOverlap(onBan)
    const [first, second] = await Promise.all([1, 2].map((target) => createKeyboard({ target })))
    await Promise.all([press(first, BAN, 1), press(second, BAN, 2)])

    expect(running.max).toBe(2)
  })

  it("still runs a button whose target is unknown, without holding the others", async () => {
    const { press } = createBot()
    const running = trackOverlap(onBan)
    const [first, second] = await Promise.all([null, null].map((target) => createKeyboard({ target })))
    await Promise.all([press(first, BAN, 1), press(second, BAN, 2)])

    expect(onBan).toHaveBeenCalledTimes(2)
    expect(running.max).toBe(2)
  })
})

describe("outcomes and presses from outside Telegram", () => {
  const outsidePress = (keyboardId: string, button = "ban") =>
    MenuGenerator.getInstance<Context>().pressButton("test-menu", keyboardId, button, {} as CallbackCtx<Context>)

  it("reports what an action changed, and nothing for a refused one", async () => {
    const { press } = createBot()
    const keyboardId = newKeyboardId()
    const keyboard = await createKeyboard({ target: 1 }, keyboardId)
    await press(keyboard, BAN)
    expect(onOutcome).not.toHaveBeenCalled()

    onBan.mockResolvedValueOnce({ feedback: "Banned", outcome: "banned" })
    await press(keyboard, BAN)
    expect(onOutcome).toHaveBeenCalledExactlyOnceWith(keyboardId, "banned", expect.anything())
  })

  it("answers the press even if the outcome cannot be reported", async () => {
    const { press, calls } = createBot()
    onBan.mockResolvedValueOnce({ feedback: "Banned", outcome: "banned" })
    onOutcome.mockRejectedValueOnce(new Error("Redis down"))
    await press(await createKeyboard({ target: 1 }), BAN)

    expect(calls).toEqual([["answerCallbackQuery", "Banned"]])
  })

  it("shares the queue and the data with the buttons in Telegram", async () => {
    const { press } = createBot()
    const running = trackOverlap(onBan)
    const keyboardId = newKeyboardId()
    const keyboard = await createKeyboard({ target: 1 }, keyboardId)
    await Promise.all([press(keyboard, BAN), outsidePress(keyboardId)])

    expect(onBan).toHaveBeenCalledOnce()
    expect(running.max).toBe(1)
    expect(await outsidePress(keyboardId)).toEqual({ status: "gone" })
  })

  it("tells an action that took effect from a refused one", async () => {
    const keyboardId = newKeyboardId()
    await createKeyboard({ target: 1 }, keyboardId)
    onBan.mockResolvedValueOnce({ feedback: "Not allowed" }).mockResolvedValueOnce({ outcome: "banned" })

    expect(await outsidePress(keyboardId)).toEqual({ status: "done", feedback: "Not allowed", changed: false })
    expect(await outsidePress(keyboardId)).toEqual({ status: "done", feedback: undefined, changed: true })
    await expect(outsidePress(keyboardId, "missing")).rejects.toThrow("no button missing")
  })
})
