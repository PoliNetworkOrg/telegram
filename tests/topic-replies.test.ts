import { Bot } from "grammy"
import type { Message, Update, UserFromGetMe } from "grammy/types"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  process.env.BOT_TOKEN = "test-token"
  process.env.BACKEND_URL = "backend.test"
  process.env.NODE_ENV = "development"
  process.env.IDP_PUBLIC_URL = "https://auth.test"
  process.env.OAUTH_BACKEND_RESOURCE_URI = "https://backend.test"
  process.env.OAUTH_BOT_CLIENT_ID = "bot-id"
  process.env.OAUTH_BOT_PRIVATE_JWK = JSON.stringify({ alg: "EdDSA", kid: "test" })
})

const report = vi.hoisted(() => vi.fn(async (_message: Message, _reporter: unknown) => "SENT"))
vi.mock("@/modules", () => ({ modules: { get: () => ({ report }) } }))
vi.mock("@/backend", () => ({ serviceBackend: {}, backendAs: vi.fn(), backendFor: vi.fn() }))
vi.mock("@/redis", () => ({ redis: {} }))
vi.mock("@/middlewares/message-user-storage", () => ({
  MessageUserStorage: { getInstance: () => ({ getStoredUser: async () => null }) },
}))
vi.mock("@/utils/telegram-id", () => ({
  getTelegramId: async (username: string) => (username === "@spammer" ? 666 : null),
}))

const { ManagedCommands } = await import("@/lib/managed-commands")
const { report: reportCommands } = await import("@/commands/report")
const { MentionListener } = await import("@/middlewares/mention-listener")
const { getOverloadUser } = await import("@/utils/users")

const chat = { id: -1001, type: "supergroup" as const, title: "Group", is_forum: true as const }
const moderator = { id: 1, is_bot: false, first_name: "Moderator" }
const topicCreator = { id: 500, is_bot: false, first_name: "Creator" }
const author = { id: 600, is_bot: false, first_name: "Author" }

/** The service message that opens a forum topic, which Telegram puts in `reply_to_message` of the topic's messages. */
const topicStart = {
  message_id: 10,
  message_thread_id: 10,
  date: 1,
  chat,
  from: topicCreator,
  forum_topic_created: { name: "Topic", icon_color: 0 },
}
const authorMessage = { message_id: 15, message_thread_id: 10, is_topic_message: true, date: 1, chat, from: author }

function topicUpdate(text: string, replyTo: object): Update {
  const first = text.split(" ")[0]
  const entity = first.startsWith("/")
    ? { type: "bot_command" as const, offset: 0, length: first.length }
    : { type: "mention" as const, offset: text.indexOf("@admin"), length: 6 }
  return {
    update_id: 1,
    message: {
      message_id: 20,
      message_thread_id: 10,
      is_topic_message: true,
      date: 2,
      chat,
      from: moderator,
      text,
      entities: [entity],
      reply_to_message: replyTo,
    } as Update["message"],
  }
}

const targets = vi.fn()
const sent: { method: string; payload: Record<string, unknown> }[] = []

/**
 * Answers every Bot API call in the process. The conversations plugin builds its own `Api` from the client options, so
 * the stub must be the client's `fetch`, not a transformer on `bot.api`.
 */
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

function makeBot() {
  const bot = new Bot("test-token", {
    client: { apiRoot: "http://telegram.invalid", fetch: telegramStub as typeof fetch },
    botInfo: {
      id: 7,
      is_bot: true,
      first_name: "Bot",
      username: "test_bot",
      can_join_groups: true,
      can_read_all_group_messages: true,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
      has_topics_enabled: false,
      allows_users_to_create_topics: false,
    } as UserFromGetMe,
  })
  bot.use((ctx, next) => {
    Object.assign(ctx, { stackTimes: {}, point: { intField: () => ({}), tag: () => ({}) } })
    return next()
  })

  const commands = new ManagedCommands()
  commands.createCommand({
    trigger: "target",
    args: [
      { key: "user", optional: true },
      { key: "reason", optional: true },
    ],
    reply: "optional",
    handler: async ({ context, args, repliedTo }) => {
      const res = await getOverloadUser(context, repliedTo, args.user, args.reason)
      targets(res.isOk() ? { id: res.value.user.id, reason: res.value.reason } : res.error)
    },
  })
  commands.createCommand({
    trigger: "needsreply",
    reply: "required",
    handler: async ({ repliedTo }) => {
      targets(repliedTo.message_id)
    },
  })
  commands.withCollection(reportCommands as never)
  bot.use(commands as never)
  bot.use(new MentionListener() as never)
  return bot
}
const bot = makeBot()

const errorReplies = () =>
  sent.filter((c) => c.method === "sendMessage" && String(c.payload.text).includes("This command requires a reply"))

vi.stubGlobal("fetch", () => {
  throw new Error("no network in tests")
})

beforeEach(() => {
  sent.length = 0
  vi.clearAllMocks()
})

describe("commands sent in a forum topic without replying", () => {
  it("target the user named in the arguments, not the topic's creator", async () => {
    await bot.handleUpdate(topicUpdate("/target @spammer reason", topicStart))
    expect(targets).toHaveBeenCalledExactlyOnceWith({ id: 666, reason: "reason" })
    // the user was looked up through the stub, from inside the conversation
    expect(sent.map((c) => c.method)).toContain("getChatMember")
  })

  it("are refused when they require a reply", async () => {
    await bot.handleUpdate(topicUpdate("/needsreply", topicStart))
    expect(targets).not.toHaveBeenCalled()
    expect(errorReplies()).toHaveLength(1)
  })

  it("do not file a report against the topic's creator", async () => {
    await bot.handleUpdate(topicUpdate("/report", topicStart))
    await bot.handleUpdate(topicUpdate("help @admin", topicStart))
    expect(report).not.toHaveBeenCalled()
  })

  it("tell the sender of a bare @admin that no report was sent", async () => {
    await bot.handleUpdate(topicUpdate("help @admin", topicStart))
    expect(sent.map((c) => c.method)).toEqual(["deleteMessage", "sendMessage"])
    expect(sent[1].payload).toMatchObject({
      text: expect.stringContaining("Report not sent"),
      message_thread_id: 10,
      ephemeral_message_parameters: { receiver_user_id: moderator.id },
    })
  })
})

describe("explicit replies in a forum topic", () => {
  it("target the author of the replied message", async () => {
    await bot.handleUpdate(topicUpdate("/target reason", authorMessage))
    await bot.handleUpdate(topicUpdate("/needsreply", authorMessage))
    expect(targets.mock.calls).toEqual([[{ id: 600, reason: "reason" }], [15]])
  })

  it("report the replied message", async () => {
    await bot.handleUpdate(topicUpdate("/report", authorMessage))
    await bot.handleUpdate(topicUpdate("help @admin", authorMessage))
    expect(report.mock.calls.map(([message]) => message.message_id)).toEqual([15, 15])
  })
})
