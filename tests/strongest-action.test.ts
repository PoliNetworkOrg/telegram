import { GrammyError, HttpError } from "grammy"
import type { Chat, ChatMember, Message, User } from "grammy/types"
import { beforeEach, describe, expect, it, vi } from "vitest"

type Status = { status: "member" | "restricted" | "kicked"; until_date?: number }

/** A Telegram that, like the real one, keeps only the last status set for a user in a chat. */
const telegram = vi.hoisted(() => {
  const statuses = new Map<number, Status>()
  const latency = () => new Promise((resolve) => setTimeout(resolve, 1))
  const set = async (chatId: number, status: Status) => {
    await latency()
    statuses.set(chatId, status)
    return true
  }
  return {
    statuses,
    getChatMember: vi.fn(),
    readStatus: async (chatId: number) => {
      const status = statuses.get(chatId) ?? { status: "member" }
      await latency()
      return status
    },
    banChatMember: (chatId: number, _userId: number, { until_date = 0 }: { until_date?: number }) =>
      set(chatId, { status: "kicked", until_date }),
    restrictChatMember: (chatId: number) => set(chatId, { status: "restricted" }),
    unbanChatMember: (chatId: number) => set(chatId, { status: "member" }),
  }
})
const post = vi.hoisted(() => ({ moderationAction: vi.fn(), record: vi.fn() }))

vi.mock("@/backend", () => ({
  serviceBackend: { tg: { messages: { getLastByUser: { query: async () => ({ error: "NOT_FOUND" }) } } } },
}))
vi.mock("@/middlewares/message-user-storage", () => ({
  MessageUserStorage: { getInstance: () => ({ syncMessages: async () => {} }) },
}))
vi.mock("@/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/modules", () => ({
  modules: {
    get: () => ({ ...post, preDelete: async () => null }),
    shared: { api: telegram, botInfo: { id: 7 } },
  },
}))

import { Moderation, moderatorFor } from "@/modules/moderation"
import { executeBanAllJob } from "@/modules/moderation/ban-all-executor"
import type { ModuleShared } from "@/utils/types"

const CHAT = { id: -1001, type: "supergroup", title: "Group" } as Chat
const target: User = { id: 42, is_bot: false, first_name: "Target" }
const moderator = moderatorFor({ id: 1, is_bot: false, first_name: "Mod" }, { allowed: true } as never)

const ban = () => Moderation.ban(target, CHAT, moderator, null)
const kick = () => Moderation.kick(target, CHAT, moderator)
const mute = () => Moderation.mute(target, CHAT, moderator, null)
const unmute = () => Moderation.unmute(target, CHAT, moderator)
const networkBan = () =>
  executeBanAllJob(
    telegram as unknown as ModuleShared["api"],
    { name: "ban", data: { chatId: CHAT.id, targetId: target.id } },
    async () => {}
  )

const status = () => telegram.statuses.get(CHAT.id)
const PERMANENT_BAN = { status: "kicked", until_date: 0 }

beforeEach(() => {
  vi.clearAllMocks()
  telegram.statuses.clear()
  telegram.getChatMember.mockImplementation((chatId: number) => telegram.readStatus(chatId) as Promise<ChatMember>)
})

describe("the strongest action wins", () => {
  it.each([
    ["kick", kick],
    ["mute", mute],
    ["unmute", unmute],
  ])("a %s does not lift or shorten a ban", async (_name, weaker) => {
    await ban()
    post.record.mockClear()
    const result = await weaker()

    expect(status()).toEqual(PERMANENT_BAN)
    expect(result._unsafeUnwrapErr().code).toBe("ALREADY_BANNED")
    expect(post.record).not.toHaveBeenCalled()
  })

  it("a mute does not undo a kick, which can be repeated", async () => {
    await kick()
    expect((await mute())._unsafeUnwrapErr().code).toBe("ALREADY_BANNED")
    expect(status()?.status).toBe("kicked")
    expect((await kick()).isOk()).toBe(true)
  })

  it("a kick does not shorten a temporary ban", async () => {
    const until_date = Math.floor(Date.now() / 1000) + 3_600
    telegram.statuses.set(CHAT.id, { status: "kicked", until_date })
    await kick()

    expect(status()).toEqual({ status: "kicked", until_date })
  })

  it.each([
    ["mute", mute],
    ["kick", kick],
  ])("a ban replaces a %s", async (_name, weaker) => {
    await weaker()
    expect((await ban()).isOk()).toBe(true)
    expect(status()).toEqual(PERMANENT_BAN)
  })

  it("a kick replaces a mute", async () => {
    await mute()
    expect((await kick()).isOk()).toBe(true)
    expect(status()?.status).toBe("kicked")
  })

  it.each([
    ["a ban", ban],
    ["a network ban", networkBan],
  ])("holds when %s and weaker actions run at the same moment", async (_name, stronger) => {
    await Promise.all([kick(), stronger(), mute(), kick()])
    expect(status()).toEqual(PERMANENT_BAN)
  })

  it("mutes a spammer in the other chats when already banned in one", async () => {
    await ban()
    const messages = [CHAT.id, -1002].map((id) => ({ message_id: 1, date: 0, chat: { ...CHAT, id } }) as Message)
    const result = await Moderation.multiChatSpam(target, messages, { timestamp_s: 1 } as never)

    expect(result.isOk()).toBe(true)
    expect(status()).toEqual(PERMANENT_BAN)
    expect(telegram.statuses.get(-1002)?.status).toBe("restricted")
  })
})

describe("when the status of the target cannot be read", () => {
  it("still acts on a user Telegram does not know in the chat", async () => {
    telegram.getChatMember.mockRejectedValue(
      new GrammyError("failed", { ok: false, error_code: 400, description: "member not found" }, "getChatMember", {})
    )
    expect((await kick()).isOk()).toBe(true)
  })

  it("fails instead of risking to lift a ban", async () => {
    await ban()
    telegram.getChatMember.mockRejectedValue(new HttpError("failed", new Error("network")))

    expect((await kick())._unsafeUnwrapErr().code).toBe("PERFORM_ERROR")
    expect(status()).toEqual(PERMANENT_BAN)
  })
})
