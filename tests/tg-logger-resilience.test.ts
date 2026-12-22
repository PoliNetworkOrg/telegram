import { InlineKeyboard } from "grammy"
import type { Message } from "grammy/types"
import { describe, expect, it, vi } from "vitest"
import { ModuleCoordinator } from "@/lib/modules"
import { ScheduledDeletions } from "@/modules/scheduled-deletions"
import { TgLogger } from "@/modules/tg-logger"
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

vi.mock("@/backend", () => ({ serviceBackend: {}, backendAs: vi.fn(), backendFor: vi.fn() }))

vi.mock("@/lib/redis-fallback-adapter", () => ({
  RedisFallbackAdapter: class {},
}))
vi.mock("@/modules", () => ({ modules: {} }))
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
