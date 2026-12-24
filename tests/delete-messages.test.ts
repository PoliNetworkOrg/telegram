import type { Message, User } from "grammy/types"
import { beforeEach, describe, expect, it, vi } from "vitest"

const dependencies = vi.hoisted(() => ({
  deleteMessages: vi.fn(),
  preDelete: vi.fn(),
  restrictChatMember: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}))

vi.mock("@/backend", () => ({ api: {} }))
vi.mock("@/middlewares/message-user-storage", () => ({ MessageUserStorage: { getInstance: () => ({}) } }))
vi.mock("@/logger", () => ({
  logger: { error: dependencies.error, warn: dependencies.warn, info: vi.fn(), debug: vi.fn() },
}))
vi.mock("@/modules", () => ({
  modules: {
    get: () => ({ preDelete: dependencies.preDelete, groupId: -100999, moderationAction: vi.fn(), record: vi.fn() }),
    shared: {
      api: {
        deleteMessages: dependencies.deleteMessages,
        getChatMember: async () => ({ status: "member" }),
        restrictChatMember: dependencies.restrictChatMember,
      },
      botInfo: { id: 7 },
    },
  },
}))

import { automaticModerator, Moderation } from "@/modules/moderation"

const HOUR = 60 * 60
const executor: User = { id: 1, is_bot: false, first_name: "Admin" }

function message(id: number, ageSeconds: number): Message {
  return {
    message_id: id,
    date: Math.floor(Date.now() / 1000) - ageSeconds,
    chat: { id: -1001, type: "supergroup", title: "Group" },
  } as Message
}

describe("Moderation.deleteMessages", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    dependencies.restrictChatMember.mockResolvedValue(true)
    dependencies.preDelete.mockImplementation(async (messages: Message[]) => ({
      count: messages.length,
      logMessageIds: [500],
    }))
  })

  it("returns TOO_OLD without forwarding or deleting when every message is older than 48h", async () => {
    const res = await Moderation.deleteMessages([message(10, 49 * HOUR)], executor, "test")

    expect(res.isErr() && res.error).toBe("TOO_OLD")
    expect(dependencies.preDelete).not.toHaveBeenCalled()
    expect(dependencies.deleteMessages).not.toHaveBeenCalled()
  })

  it("deletes only the messages younger than 48h", async () => {
    dependencies.deleteMessages.mockResolvedValue(true)

    const res = await Moderation.deleteMessages([message(10, 72 * HOUR), message(11, HOUR)], executor, "test")

    expect(res.isOk()).toBe(true)
    expect(dependencies.deleteMessages).toHaveBeenCalledWith(-1001, [11])
    expect(dependencies.warn).toHaveBeenCalledWith(
      expect.objectContaining({ tooOldMessages: [[-1001, 10]] }),
      expect.any(String)
    )
  })

  it("logs the Telegram error when deletion fails", async () => {
    const telegramError = new Error("400: Bad Request: message can't be deleted")
    dependencies.deleteMessages.mockRejectedValueOnce(telegramError).mockResolvedValue(true)

    const res = await Moderation.deleteMessages([message(10, HOUR)], executor, "test")

    expect(res.isErr() && res.error).toBe("DELETE_ERROR")
    expect(dependencies.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: telegramError, chatId: -1001, messageIds: [10] }),
      expect.any(String)
    )
    // the log messages forwarded by preDelete are cleaned up
    expect(dependencies.deleteMessages).toHaveBeenLastCalledWith(-100999, [500])
  })

  it("tells whoever mutes an account whether its message is really gone", async () => {
    const mute = (sent: Message) =>
      Moderation.mute(
        { id: 42, is_bot: false, first_name: "Member" },
        { id: -1001, type: "supergroup", title: "Group" },
        automaticModerator(executor),
        null,
        [sent],
        "test"
      )
    dependencies.deleteMessages.mockResolvedValue(true)
    expect((await mute(message(10, HOUR))).unwrapOr(null)).toMatchObject({ messagesDeleted: true })
    expect((await mute(message(10, 49 * HOUR))).unwrapOr(null)).toMatchObject({ messagesDeleted: false })

    dependencies.deleteMessages.mockRejectedValueOnce(new Error("400: Bad Request"))
    expect((await mute(message(10, HOUR))).unwrapOr(null)).toMatchObject({ messagesDeleted: false })

    // The message is deleted before the mute, so a refused mute can still leave it deleted.
    dependencies.restrictChatMember.mockRejectedValue(new Error("400: Bad Request"))
    expect((await mute(message(10, HOUR)))._unsafeUnwrapErr()).toMatchObject({ messagesDeleted: true })
    expect((await mute(message(10, 49 * HOUR)))._unsafeUnwrapErr()).toMatchObject({ messagesDeleted: false })
  })
})
