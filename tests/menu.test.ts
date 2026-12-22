import { Bot, type Context } from "grammy"
import type { Update } from "grammy/types"
import { beforeEach, describe, expect, it, vi } from "vitest"

const storage = vi.hoisted(() => new Map<string, unknown>())

vi.mock("@/logger", () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/redis", () => ({ redis: {} }))
vi.mock("@/lib/redis-fallback-adapter", () => ({
  RedisFallbackAdapter: class {
    read = async (key: string) => storage.get(key)
    write = async (key: string, value: unknown) => void storage.set(key, value)
    delete = async (key: string) => void storage.delete(key)
  },
}))

import { MenuGenerator } from "@/lib/menu"
import { logger } from "@/logger"

const onPress = vi.fn()
const onExpired = vi.fn()
const createKeyboard = MenuGenerator.getInstance<Context>().create<string>(
  "test-menu",
  [[{ text: "Press", cb: onPress }]],
  onExpired
)

/** Presses the button of a new keyboard and returns the Telegram API calls that followed, with their text. */
async function press(options: { queryExpired: boolean; dataExpired?: boolean }) {
  const keyboard = await createKeyboard("data")
  if (options.dataExpired) storage.clear()
  const [[button]] = keyboard.inline_keyboard

  const calls: Array<[method: string, text?: string]> = []
  const bot = new Bot("1:test", { botInfo: { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" } as never })
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push("text" in payload && typeof payload.text === "string" ? [method, payload.text] : [method])
    if (method === "answerCallbackQuery" && options.queryExpired)
      return { ok: false, error_code: 400, description: "Bad Request: query is too old" }
    return { ok: true, result: true as never }
  })
  bot.use(MenuGenerator.getInstance())
  await bot.handleUpdate({
    update_id: 1,
    callback_query: {
      id: "1",
      chat_instance: "1",
      from: { id: 42, is_bot: false, first_name: "Admin" },
      message: { message_id: 5, date: 1, chat: { id: -1001, type: "supergroup", title: "Group" }, text: "Report" },
      data: "callback_data" in button ? button.callback_data : "",
    },
  } as Update)
  return calls
}

describe("MenuGenerator", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    storage.clear()
    onPress.mockResolvedValue({ feedback: "Done", newData: "updated" })
    onExpired.mockResolvedValue(null)
  })

  it("keeps the outcome and the buttons of a press whose query expired meanwhile", async () => {
    await expect(press({ queryExpired: true })).resolves.toEqual([["answerCallbackQuery", "Done"]])

    expect(onPress).toHaveBeenCalledOnce()
    expect(onExpired).not.toHaveBeenCalled()
    expect([...storage.values()]).toEqual(["updated"])
  })

  it("removes the buttons when their data is gone, even if the query expired too", async () => {
    await expect(press({ queryExpired: true, dataExpired: true })).resolves.toEqual([
      ["editMessageReplyMarkup"],
      ["answerCallbackQuery", "This button is no longer available"],
    ])

    expect(onPress).not.toHaveBeenCalled()
    expect(onExpired).toHaveBeenCalledOnce()
  })

  it("logs the cause of a failed action, which nothing else reports", async () => {
    const failure = new Error("backend down")
    onPress.mockRejectedValue(failure)

    await press({ queryExpired: true })

    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ err: failure }), expect.any(String))
  })
})
