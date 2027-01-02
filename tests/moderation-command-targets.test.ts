import { Bot } from "grammy"
import type { Update, User, UserFromGetMe } from "grammy/types"
import { ok } from "neverthrow"
import { beforeEach, describe, expect, it, vi } from "vitest"

const moderation = vi.hoisted(() => ({ kick: vi.fn(), ban: vi.fn(), mute: vi.fn() }))
vi.mock("@/modules/moderation", () => ({
  Moderation: moderation,
  moderatorFor: (user: User, decision: { basis: string }) => ({ user, basis: decision.basis }),
}))
vi.mock("@/env", () => ({ env: { BOT_TOKEN: "test-token" } }))
vi.mock("@/backend", () => ({ serviceBackend: {}, backendFor: vi.fn() }))
vi.mock("@/redis", () => ({ redis: {} }))
vi.mock("@/modules", () => ({ modules: {} }))
vi.mock("@/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock("@/middlewares/message-user-storage", () => ({
  MessageUserStorage: { getInstance: () => ({ getStoredUser: async () => null }) },
}))
// every username below belongs to someone, so a wrong guess would punish them
vi.mock("@/utils/telegram-id", () => ({
  getTelegramId: async (username: string) =>
    ({ spammer: 666, marco: 777, spamming: 888 })[username.replace("@", "").toLowerCase()] ?? null,
}))

const { ManagedCommands } = await import("@/lib/managed-commands")
const { kick } = await import("@/commands/moderation/kick")
const { ban } = await import("@/commands/moderation/ban")
const { mute } = await import("@/commands/moderation/mute")

const chat = { id: -1001, type: "supergroup" as const, title: "Group" }
const moderator: User = { id: 1, is_bot: false, first_name: "Moderator" }
const author: User = { id: 600, is_bot: false, first_name: "Author", username: "author" }
const repliedMessage = { message_id: 15, date: 1, chat, from: author, text: "buy now" }

const sent: { method: string; payload: Record<string, unknown> }[] = []
/** Answers the Bot API calls; it is the client's `fetch` because conversations build their own `Api`. */
async function telegramStub(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  const method = String(url).split("/").pop() ?? ""
  const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
  sent.push({ method, payload })
  const result =
    method === "getChatMember"
      ? { status: "member", user: { id: payload.user_id, is_bot: false, first_name: `User ${payload.user_id}` } }
      : method === "sendMessage"
        ? { message_id: 99, date: 3, chat }
        : true
  return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } })
}

const bot = new Bot("test-token", {
  client: { apiRoot: "http://telegram.invalid", fetch: telegramStub as typeof fetch },
  botInfo: { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" } as UserFromGetMe,
})
const commands = new ManagedCommands({
  authorize: async () => ({ allowed: true, basis: "telegram_chat_admin" }),
} as never)
for (const collection of [kick, ban, mute]) commands.withCollection(collection as never)
bot.use(commands as never)

async function send(text: string, asReply: boolean) {
  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 20,
      date: 2,
      chat,
      from: moderator,
      text,
      entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }],
      ...(asReply && { reply_to_message: repliedMessage }),
    },
  } as Update)
}
const replies = () => sent.filter((c) => c.method === "sendMessage").map((c) => String(c.payload.text))

beforeEach(() => {
  sent.length = 0
  vi.clearAllMocks()
  for (const action of Object.values(moderation)) action.mockResolvedValue(ok(undefined))
})

/** `duration` is null for the permanent commands, undefined for /kick, which has none */
const COMMANDS = [
  { command: "/kick", action: "kick", duration: undefined },
  { command: "/ban", action: "ban", duration: null },
  { command: "/tban 1d", action: "ban", duration: { raw: "1d", secondsFromNow: 86400 } },
  { command: "/mute", action: "mute", duration: null },
  { command: "/tmute 2h", action: "mute", duration: { raw: "2h", secondsFromNow: 7200 } },
] as const

describe.each(COMMANDS)("$command", ({ command, action, duration }) => {
  function expectPunished(userId: number, messageIds: number[] | undefined, reason: string | undefined) {
    const others = Object.entries(moderation).filter(([name]) => name !== action)
    for (const [, other] of others) expect(other).not.toHaveBeenCalled()

    expect(moderation[action]).toHaveBeenCalledOnce()
    const args = [...moderation[action].mock.calls[0]]
    const [user, inChat, by] = args.splice(0, 3)
    expect(user.id).toBe(userId)
    expect(inChat.id).toBe(chat.id)
    expect(by).toMatchObject({ user: { id: moderator.id }, basis: "telegram_chat_admin" })
    if (duration === null) expect(args.shift()).toBeNull()
    else if (duration) expect(args.shift()).toMatchObject(duration)
    const [messages, givenReason] = args
    expect(messages?.map((m: { message_id: number }) => m.message_id)).toEqual(messageIds)
    expect(givenReason).toBe(reason)
    expect(replies()).toEqual([])
  }

  function expectRefused(text: string) {
    for (const punish of Object.values(moderation)) expect(punish).not.toHaveBeenCalled()
    expect(replies()).toEqual([expect.stringContaining(text)])
  }

  it("as a reply targets the author, with their message and the whole reason", async () => {
    await send(`${command} 0 tolerance for ads`, true)
    expectPunished(author.id, [15], "0 tolerance for ads")
  })

  it("as a reply accepts the author's own username", async () => {
    await send(`${command} @Author ads`, true)
    expectPunished(author.id, [15], "@Author ads")
  })

  it("without a reply targets the @username", async () => {
    await send(`${command} @spammer posting ads`, false)
    expectPunished(666, undefined, "posting ads")
  })

  it("without a reply targets the user id", async () => {
    await send(`${command} 4242 posting ads`, false)
    expectPunished(4242, undefined, "posting ads")
  })

  it("refuses a reply that names someone else", async () => {
    await send(`${command} @marco ads`, true)
    expectRefused("not from @marco")
  })

  it.each(["spamming", "Marco ads", ""])("without a reply refuses %j", async (words) => {
    await send(`${command} ${words}`.trim(), false)
    expectRefused("give their @username or user id")
  })
})
