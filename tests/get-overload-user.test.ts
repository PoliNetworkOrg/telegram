import type { Context } from "grammy"
import type { Message, User } from "grammy/types"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { MessageUserStorage } from "@/middlewares/message-user-storage"
import { getTelegramId } from "@/utils/telegram-id"
import { getOverloadUser } from "@/utils/users"

vi.mock("@/utils/telegram-id", () => ({ getTelegramId: vi.fn() }))
vi.mock("@/middlewares/message-user-storage", () => {
  const storage = { getStoredUser: vi.fn() }
  return { MessageUserStorage: { getInstance: () => storage } }
})

const target: User = { id: 42, is_bot: false, first_name: "Target", username: "target" }
const chat = { id: -1001, type: "supergroup" as const, title: "Group" }

function contextWith(member: User | null) {
  return {
    getChatMember: vi.fn(async () => {
      if (!member) throw new Error("user not found")
      return { status: "member", user: member }
    }),
  } as unknown as Context
}

function reply(from?: User): Message {
  return { message_id: 10, date: 1, chat, from } as Message
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(MessageUserStorage.getInstance().getStoredUser).mockResolvedValue(null)
})

describe("getOverloadUser", () => {
  describe("as a reply", () => {
    it("targets the author of the replied message and joins both arguments into the reason", async () => {
      const res = await getOverloadUser(contextWith(null), reply(target), "spam", "in three groups")

      expect(res._unsafeUnwrap()).toEqual({ user: target, reason: "spam in three groups" })
      expect(getTelegramId).not.toHaveBeenCalled()
    })

    it.each([
      ["0", "warnings", "0 warnings"],
      ["007", "warnings", "007 warnings"],
      ["1e3", undefined, "1e3"],
      ["2", undefined, "2"],
    ])("keeps a reason starting with %s exactly as typed", async (first, second, expected) => {
      const res = await getOverloadUser(contextWith(null), reply(target), first, second)

      expect(res._unsafeUnwrap().reason).toBe(expected)
    })

    it.each([
      "@someone_else ads",
      "@someone_else, ads",
      " @someone_else",
    ])("refuses a reason that starts with someone else's username: %j", async (text) => {
      const [first, ...rest] = text.split(" ")
      const res = await getOverloadUser(contextWith(null), reply(target), first, rest.join(" "))

      expect(res._unsafeUnwrapErr().reply).toContain("@someone\\_else") // escaped for MarkdownV2
    })

    it("refuses a username when the replied author has none", async () => {
      const res = await getOverloadUser(contextWith(null), reply({ ...target, username: undefined }), "@target")

      expect(res.isErr()).toBe(true)
    })

    it.each([
      ["@Target", "ads"],
      ["spamming", "@someone_else"],
      ["42", "warnings"],
      ["@", "ads"],
    ])("accepts the reason %s %s", async (first, second) => {
      const res = await getOverloadUser(contextWith(null), reply(target), first, second)

      expect(res._unsafeUnwrap()).toEqual({ user: target, reason: `${first} ${second}` })
    })

    it("fails when the replied message has no author (a channel post)", async () => {
      const res = await getOverloadUser(contextWith(null), reply(undefined), "spam")

      expect(res.isErr()).toBe(true)
    })
  })

  describe("without a reply", () => {
    it("targets a user id given as the first argument", async () => {
      const res = await getOverloadUser(contextWith(target), null, 42, "spam")

      expect(res._unsafeUnwrap()).toEqual({ user: target, reason: "spam" })
    })

    it("targets a user id typed as text", async () => {
      const res = await getOverloadUser(contextWith(target), null, "42", "spam")

      expect(res._unsafeUnwrap()).toEqual({ user: target, reason: "spam" })
      expect(getTelegramId).not.toHaveBeenCalled()
    })

    it("resolves a username through the username cache", async () => {
      vi.mocked(getTelegramId).mockResolvedValue(42)

      const res = await getOverloadUser(contextWith(target), null, "@target", "spam")

      expect(getTelegramId).toHaveBeenCalledWith("@target")
      expect(res._unsafeUnwrap()).toEqual({ user: target, reason: "spam" })
    })

    it.each([
      "target",
      "Marco",
      "1d",
      "-42",
      "4.2",
      "@",
      "@target,",
    ])("refuses %s, which is neither an @username nor a user id", async (first) => {
      vi.mocked(getTelegramId).mockResolvedValue(42)

      const res = await getOverloadUser(contextWith(target), null, first, "spam")

      expect(res.isErr()).toBe(true)
      expect(getTelegramId).not.toHaveBeenCalled()
    })

    it("falls back to the stored user when they are no longer in the chat", async () => {
      vi.mocked(MessageUserStorage.getInstance().getStoredUser).mockResolvedValue(target)

      const res = await getOverloadUser(contextWith(null), null, 42)

      expect(res._unsafeUnwrap().user).toEqual(target)
    })

    it("fails when no user is given", async () => {
      const res = await getOverloadUser(contextWith(target), null)

      expect(res.isErr()).toBe(true)
    })

    it("fails for a username the bot has never seen", async () => {
      vi.mocked(getTelegramId).mockResolvedValue(null)

      const res = await getOverloadUser(contextWith(target), null, "@unknown")

      expect(res.isErr()).toBe(true)
    })

    it("fails for an id that is neither in the chat nor stored", async () => {
      const res = await getOverloadUser(contextWith(null), null, 404)

      expect(res.isErr()).toBe(true)
    })
  })
})
