import { GrammyError, InlineKeyboard } from "grammy"
import type { Message } from "grammy/types"
import { describe, expect, it, vi } from "vitest"
import { ModuleCoordinator } from "@/lib/modules"
import type { ModerationAction } from "@/modules/moderation/types"
import { ScheduledDeletions } from "@/modules/scheduled-deletions"
import { TgLogger } from "@/modules/tg-logger"
import { duration } from "@/utils/duration"
import { fmtDate } from "@/utils/format"
import type { ModuleShared } from "@/utils/types"

vi.hoisted(() => {
  process.env.BOT_TOKEN = "test-token"
  process.env.BACKEND_URL = "backend.test"
  process.env.NODE_ENV = "development"
  process.env.IDP_PUBLIC_URL = "https://auth.test"
  process.env.OAUTH_BACKEND_RESOURCE_URI = "https://backend.test"
  process.env.OAUTH_BOT_CLIENT_ID = "bot-id"
  process.env.OAUTH_BOT_PRIVATE_JWK = JSON.stringify({ alg: "EdDSA", kid: "test" })
})

const translate = vi.hoisted(() => vi.fn())
vi.mock("@/backend", () => ({
  serviceBackend: { tg: { moderation: { translate: { mutate: translate } } } },
  backendAs: vi.fn(),
  backendFor: vi.fn(),
}))

vi.mock("@/lib/redis-fallback-adapter", () => ({
  RedisFallbackAdapter: class {
    private store = new Map<string, unknown>()
    has = async (key: string) => this.store.has(key)
    write = async (key: string, value: unknown) => {
      this.store.set(key, value)
    }
    delete = async (key: string) => {
      this.store.delete(key)
    }
  },
}))
const openItem = vi.hoisted(() => vi.fn(async (_item: unknown, _card: unknown) => {}))
vi.mock("@/modules", () => ({ modules: { get: () => ({ open: openItem }) } }))
vi.mock("@/redis", () => ({ redis: {} }))

describe("TgLogger flood protection", () => {
  it("suppresses Telegram metadata calls after the automatic-log gate closes", async () => {
    const getChat = vi.fn().mockResolvedValue({
      id: -1001,
      type: "supergroup",
      title: "Test group",
      invite_link: "https://t.me/example",
    })
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 })
    const tgLogger = new TgLogger(-10099, {
      actionRequired: 10,
      adminActions: 5,
      autoModeration: 7,
      banAll: 13,
      deletedMessages: 130,
      exceptions: 3,
      grants: 402,
      groupManagement: 33,
    })
    const coordinator = new ModuleCoordinator({ tgLogger }, async () => {
      return {
        api: { getChat, sendMessage },
        botInfo: { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" },
      } as unknown as ModuleShared
    })
    await coordinator.ready()

    const action = {
      action: "BAN" as const,
      from: { id: 7, is_bot: true, first_name: "Bot" },
      basis: "automatic" as const,
      target: { id: 42, is_bot: false, first_name: "Target" },
      chat: { id: -1001, type: "supergroup" as const, title: "Test group" },
    }

    await tgLogger.moderationAction(action)
    await tgLogger.moderationAction(action)

    expect(getChat).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })
})

describe("TgLogger in-chat moderation notices", () => {
  async function setup() {
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 })
    const schedule = vi.fn().mockResolvedValue(undefined)
    const getChat = vi.fn().mockResolvedValue({ id: -1001, type: "supergroup", title: "Test group" })
    const tgLogger = new TgLogger(-10099, {
      actionRequired: 10,
      adminActions: 5,
      autoModeration: 7,
      banAll: 13,
      deletedMessages: 130,
      exceptions: 3,
      grants: 402,
      groupManagement: 33,
    })
    const scheduledDeletions = Object.assign(new ScheduledDeletions({} as never), { schedule, start: vi.fn() })
    const coordinator = new ModuleCoordinator({ tgLogger, scheduledDeletions }, async () => {
      return {
        api: { getChat, sendMessage },
        botInfo: { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" },
      } as unknown as ModuleShared
    })
    await coordinator.ready()
    return { tgLogger, sendMessage, schedule }
  }

  const action = {
    action: "BAN" as const,
    from: { id: 8, is_bot: false, first_name: "Moderator" },
    basis: "idp_permission" as const,
    target: { id: 42, is_bot: false, first_name: "Target" },
    chat: { id: -1001, type: "supergroup" as const, title: "Test group" },
  }

  it("schedules the notice for deletion after two minutes", async () => {
    const { tgLogger, sendMessage, schedule } = await setup()
    await tgLogger.moderationAction(action)
    expect(sendMessage.mock.calls.map(([chatId]) => chatId)).toEqual([-10099, -1001])
    await vi.waitFor(() => expect(schedule).toHaveBeenCalledExactlyOnceWith(-1001, 1, 120_000))
  })

  it("only writes to the log group when the notice is disabled", async () => {
    const { tgLogger, sendMessage } = await setup()
    await tgLogger.moderationAction({ ...action, notifyInChat: false })
    expect(sendMessage.mock.calls.map(([chatId]) => chatId)).toEqual([-10099])
  })
})

describe("TgLogger automatic mutes", () => {
  const until = new Date(Date.now() + 7 * 86_400_000)
  const bot = { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" }
  const chats = [-1001, -1002].map((id) => ({ id, type: "supergroup" as const, title: `Group ${id}` }))
  const action = {
    from: bot,
    basis: "automatic" as const,
    target: { id: 42, is_bot: false, first_name: "Target" },
    chat: chats[0],
    duration: duration.zod.parse("5m"),
  }
  async function log(props: Pick<ModerationAction, "kept"> & { action: "MUTE" | "MULTI_CHAT_SPAM" }) {
    const topics = { actionRequired: 1, adminActions: 1, autoModeration: 1, banAll: 1 }
    const tgLogger = new TgLogger(-10099, {
      ...topics,
      deletedMessages: 1,
      exceptions: 1,
      grants: 1,
      groupManagement: 1,
    })
    const api = { getChat: async (id: number) => chats.find((chat) => chat.id === id), sendMessage: async () => ({}) }
    const coordinator = new ModuleCoordinator(
      { tgLogger },
      async () => ({ api, botInfo: bot }) as unknown as ModuleShared
    )
    await coordinator.ready()
    const messages = chats.map((chat) => ({ message_id: 1, date: 0, chat }) as Message)
    return tgLogger.moderationAction({ ...action, ...props, messages })
  }

  it("announces a mute with its end only when it was applied", async () => {
    expect(await log({ action: "MUTE", kept: [] })).toMatch(/Temp Mute.*Duration:/s)

    const kept = await log({ action: "MUTE", kept: [{ chatId: -1001, kind: "mute", until }] })
    expect(kept).toContain("Mute not needed")
    expect(kept).toContain(`already muted until ${fmtDate(until)}`)
    expect(kept).not.toContain("Duration:")

    const limited = await log({ action: "MUTE", kept: [{ chatId: -1001, kind: "limit", until: null }] })
    expect(limited).toContain("already limited in what it can send with no end date")
  })

  it("tells in which chats of a multichat check the mute was not needed", async () => {
    const some = await log({ action: "MULTI_CHAT_SPAM", kept: [{ chatId: -1002, kind: "ban", until: null }] })
    expect(some).toContain("Duration:")
    expect(some.split("already banned")).toHaveLength(2)
    expect(some.indexOf("already banned")).toBeGreaterThan(some.indexOf("1002"))

    const kept = chats.map(({ id }) => ({ chatId: id, kind: "mute" as const, until }))
    expect(await log({ action: "MULTI_CHAT_SPAM", kept })).not.toContain("Duration:")
  })
})

describe("TgLogger action-required items", () => {
  it("replies to preserved evidence with literal, entity-formatted text", async () => {
    const forwardMessages = vi.fn().mockResolvedValue([{ message_id: 70 }])
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 71 })
    const editMessageReplyMarkup = vi.fn().mockResolvedValue(true)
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
    const coordinator = new ModuleCoordinator({ tgLogger }, async () => {
      return {
        api: { forwardMessages, sendMessage, editMessageReplyMarkup },
        botInfo: { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" },
      } as unknown as ModuleShared
    })
    await coordinator.ready()

    const evidenceId = await tgLogger.preserveEvidence({
      message_id: 5,
      date: 1,
      chat: { id: -1001, type: "supergroup", title: "Test group" },
    } as Message)
    expect(evidenceId).toBe(70)

    const entities = [{ type: "bold" as const, offset: 0, length: 3 }]
    const cardId = await tgLogger.actionRequired({ text: "*a_b*", entities }, new InlineKeyboard(), evidenceId)
    expect(cardId).toBe(71)
    const [chatId, text, options] = sendMessage.mock.calls[0]
    expect([chatId, text]).toEqual([-1000000000099, "*a_b*"])
    expect(options).toMatchObject({ entities, message_thread_id: 10, reply_parameters: { message_id: 70 } })
    // An explicit undefined keeps the default MarkdownV2 transformer from touching the entities.
    expect("parse_mode" in options && options.parse_mode === undefined).toBe(true)

    await tgLogger.supersedeActionRequired(60, 71)
    expect(editMessageReplyMarkup).toHaveBeenCalledWith(-1000000000099, 60, {
      reply_markup: { inline_keyboard: [[expect.objectContaining({ url: "https://t.me/c/99/10/71" })]] },
    })
  })
})

describe("TgLogger messages that cannot be forwarded", () => {
  const moderator = { id: 1, is_bot: false, first_name: "Moderator" }
  const message = {
    message_id: 5,
    date: 1,
    chat: { id: -1001, type: "supergroup", title: "Test group" },
    from: { id: 42, is_bot: false, first_name: "Target" },
  } as Message

  const UNFORWARDABLE = [
    "Bad Request: messages can't be forwarded",
    "Bad Request: message has protected content and can't be forwarded",
  ]

  /** Refuses to forward from every chat but `forwardableChatId`. */
  async function loggerRefusingForwards(description: string, forwardableChatId?: number) {
    let lastMessageId = 70
    const forwardMessages = vi.fn(async (_toChatId: number, fromChatId: number, messageIds: number[]) => {
      if (fromChatId === forwardableChatId) return messageIds.map(() => ({ message_id: ++lastMessageId }))
      throw new GrammyError("refused", { ok: false, error_code: 400, description }, "forwardMessages", {})
    })
    const sendMessage = vi.fn(async (_chatId: number, _text: string) => ({ message_id: ++lastMessageId }))
    const deleteMessage = vi.fn().mockResolvedValue(true)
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
    const coordinator = new ModuleCoordinator({ tgLogger }, async () => {
      return {
        api: { forwardMessages, sendMessage, deleteMessage, getChat: async () => ({}) },
        botInfo: { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" },
      } as unknown as ModuleShared
    })
    await coordinator.ready()
    return { tgLogger, sendMessage, deleteMessage }
  }

  it.each(UNFORWARDABLE)("lets a moderator delete them and logs that there is no copy (%s)", async (description) => {
    const { tgLogger, sendMessage, deleteMessage } = await loggerRefusingForwards(description)

    await expect(tgLogger.preDelete([message], "test", moderator)).resolves.toEqual({
      count: 1,
      logMessageIds: [71, 72],
      link: "https://t.me/c/99/130/71",
    })
    expect(sendMessage).toHaveBeenCalledTimes(2)
    expect(sendMessage.mock.calls[1][1]).toContain("1 message\\(s\\) without a copy")
    expect(deleteMessage).not.toHaveBeenCalled()
  })

  it("counts both kinds in an automatic deletion across chats", async () => {
    const { tgLogger } = await loggerRefusingForwards(UNFORWARDABLE[0], -1002)
    const forwardable = { ...message, chat: { ...message.chat, id: -1002 } } as Message

    await expect(tgLogger.preDelete([message, forwardable], "test")).resolves.toEqual({
      count: 2,
      logMessageIds: [71, 72, 73],
      link: "https://t.me/c/99/130/71",
    })
  })

  it.each(UNFORWARDABLE)("does not report them as an exception (%s)", async (description) => {
    const { tgLogger, sendMessage } = await loggerRefusingForwards(description)

    await expect(tgLogger.preserveEvidence(message)).resolves.toBeNull()
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it("tells moderators why a report has no copy", async () => {
    const { tgLogger, sendMessage } = await loggerRefusingForwards(UNFORWARDABLE[0])

    await expect(tgLogger.report(message, moderator)).resolves.toBe("SENT")
    expect(sendMessage).toHaveBeenCalledTimes(2)
    expect(sendMessage.mock.calls[1][1]).toContain("without a copy")
    expect(openItem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "report", target: { id: 42, name: "Target", username: null } }),
      { messageId: 71 }
    )
  })

  it("still treats a message that no longer exists as not found", async () => {
    const { tgLogger, deleteMessage } = await loggerRefusingForwards("Bad Request: message to forward not found")

    await expect(tgLogger.preDelete([message], "test", moderator)).resolves.toBeNull()
    expect(deleteMessage).toHaveBeenCalledWith(-1000000000099, 71)
  })
})

describe("TgLogger reports", () => {
  const reporter = { id: 1, is_bot: false, first_name: "Reporter" }
  const message = {
    message_id: 5,
    date: 1,
    chat: { id: -1001, type: "supergroup", title: "Test group" },
    from: { id: 42, is_bot: false, first_name: "Target" },
  } as Message

  async function logger(sendMessage: (...args: unknown[]) => Promise<unknown>) {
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
    const coordinator = new ModuleCoordinator({ tgLogger }, async () => {
      return {
        api: {
          sendMessage,
          getChat: async () => ({}),
          forwardMessages: async (_to: number, _from: number, ids: number[]) =>
            ids.map((id) => ({ message_id: id + 100 })),
        },
        botInfo: { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" },
      } as unknown as ModuleShared
    })
    await coordinator.ready()
    return tgLogger
  }

  it("lets a report be sent again when the first one could not be sent", async () => {
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce(
        new GrammyError("refused", { ok: false, error_code: 400, description: "Bad Request" }, "sendMessage", {})
      )
      .mockResolvedValue({ message_id: 71 })
    const tgLogger = await logger(sendMessage)

    await expect(tgLogger.report(message, reporter)).resolves.toBe("ERROR")
    await expect(tgLogger.report(message, reporter)).resolves.toBe("SENT")
    await expect(tgLogger.report(message, reporter)).resolves.toBe("ALREADY_SENT")
  })

  const spanish = { ...message, text: "Hola a todos.\nEscríbeme" } as Message

  it("shows a foreign message in English on the card and in the dashboard", async () => {
    const translation = { text: "Hello everyone.\nWrite to me", from: "es" }
    translate.mockResolvedValue({ translation })
    openItem.mockClear()
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 71 })
    const tgLogger = await logger(sendMessage)

    await expect(tgLogger.report(spanish, reporter)).resolves.toBe("SENT")
    expect(translate.mock.calls.at(-1)?.[0]).toEqual({ text: spanish.text })
    expect(sendMessage.mock.calls[0][1]).toContain("*Translated from Spanish:*\n>Hello everyone\\.\n>Write to me")
    expect(openItem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.objectContaining({ text: spanish.text, translation }) }),
      { messageId: 71 }
    )
  })

  it.each([
    ["needs no translation", () => Promise.resolve({ translation: null })],
    ["can't be translated", () => Promise.reject(new Error("backend down"))],
  ])("sends the report as it is when the message %s", async (_, answer) => {
    translate.mockImplementation(answer)
    openItem.mockClear()
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 71 })
    const tgLogger = await logger(sendMessage)

    await expect(tgLogger.report(spanish, reporter)).resolves.toBe("SENT")
    expect(sendMessage.mock.calls[0][1]).not.toContain("Translated")
    expect(openItem.mock.calls[0][0]).not.toHaveProperty("message.translation")
  })

  it("sends the report after 5 seconds even if the request can't be interrupted", async () => {
    translate.mockImplementation(() => new Promise(() => {}))
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 71 })
    const tgLogger = await logger(sendMessage)

    vi.useFakeTimers()
    try {
      const sent = tgLogger.report(spanish, reporter)
      await vi.advanceTimersByTimeAsync(4_900)
      expect(sendMessage).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(200)
      await expect(sent).resolves.toBe("SENT")
    } finally {
      vi.useRealTimers()
    }
  })

  it("asks for no translation of a message without text", async () => {
    translate.mockClear()
    const tgLogger = await logger(vi.fn().mockResolvedValue({ message_id: 71 }))
    await expect(tgLogger.report(message, reporter)).resolves.toBe("SENT")
    expect(translate).not.toHaveBeenCalled()
  })
})

describe("TgLogger grants", () => {
  it("escapes the name of an actor without a Telegram account once", async () => {
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 71 })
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
    const coordinator = new ModuleCoordinator({ tgLogger }, async () => {
      return {
        api: { sendMessage },
        botInfo: { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" },
      } as unknown as ModuleShared
    })
    await coordinator.ready()

    const msg = await tgLogger.grants({
      action: "INTERRUPT",
      target: { id: 42, is_bot: false, first_name: "Target" },
      by: { displayName: "Ada L. (dashboard)", telegramId: null },
    })
    expect(msg).toContain("*By:* Ada L\\. \\(dashboard\\)")
  })
})
