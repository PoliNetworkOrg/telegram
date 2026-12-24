import { Point } from "@influxdata/influxdb-client"
import { Api, Context as GrammyContext } from "grammy"
import type { ChatMember, Update, UserFromGetMe } from "grammy/types"
import { ok } from "neverthrow"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { AutoModerationStack } from "@/middlewares/auto-moderation-stack"
import { Moderation } from "@/modules/moderation"
import type { TelemetryContextFlavor } from "@/modules/telemetry"
import { redis } from "@/redis"
import type { Context } from "@/utils/types"

// Nobody holds IdP permissions or grants, and only one invite link is ours.
const backend = vi.hoisted(() => ({
  tg: {
    access: { resolve: { query: async () => ({}) } },
    groups: {
      getByInviteLink: {
        query: async ({ inviteLink }: { inviteLink: string }) => (inviteLink === "https://t.me/+OurCode" ? {} : null),
      },
    },
  },
}))

vi.mock("@/env", () => ({ env: { BOT_TOKEN: "test-token" } }))
vi.mock("@/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock("@/backend", () => ({ serviceBackend: backend, backendFor: () => backend }))
vi.mock("@/redis", () => ({ redis: { eval: vi.fn().mockResolvedValue(1), lRange: vi.fn() } }))
vi.mock("@/modules", () => ({ modules: { get: () => ({ grants: vi.fn() }) } }))
vi.mock("@/modules/moderation", () => ({
  Moderation: { mute: vi.fn(), multiChatSpam: vi.fn() },
  automaticModerator: (user: unknown) => ({ user, basis: "automatic" }),
}))
vi.mock("@/modules/telemetry", async () => import("@/modules/telemetry/middleware"))
vi.mock("@/middlewares/message-user-storage", () => ({
  MessageUserStorage: { getInstance: () => ({ get: vi.fn() }) },
}))
vi.mock("@/utils/messages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/messages")>()),
  ephemeral: vi.fn(),
}))

const user = { id: 42, is_bot: false, first_name: "Member" }
const chat = { id: -1001, type: "supergroup" as const, title: "Group" }
const bot = {
  id: 7,
  is_bot: true,
  first_name: "Bot",
  username: "test_bot",
  can_join_groups: true,
  can_read_all_group_messages: true,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
} as UserFromGetMe

const BANNED = "https://facebook.com/spam"

function context(kind: "message" | "edited_message", text: string, status: ChatMember["status"] = "member") {
  const date = Math.floor(Date.now() / 1000)
  const message = {
    message_id: 10,
    date,
    chat,
    from: user,
    text,
    entities: text.includes("https://")
      ? [{ type: "url" as const, offset: text.indexOf("https://"), length: text.match(/https:\S+/)?.[0].length ?? 0 }]
      : [],
  }
  const update: Update =
    kind === "message"
      ? { update_id: 1, message }
      : { update_id: 1, edited_message: { ...message, edit_date: date + 5 } }

  const ctx = new GrammyContext(update, new Api("test"), bot) as TelemetryContextFlavor<Context>
  ctx.point = new Point("test")
  ctx.stackTimes = {}
  ctx.backend = backend as unknown as Context["backend"]
  // ctx.api is the hydrated API, whose members carry methods a test does not need
  vi.spyOn(ctx.api, "getChatMember").mockResolvedValue({ status, user } as never)
  return ctx
}

async function run(ctx: TelemetryContextFlavor<Context>) {
  await new AutoModerationStack().middleware()(ctx, async () => {})
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(Moderation.mute).mockResolvedValue(ok({ messagesDeleted: true, kept: [] }))
})

describe("auto-moderation link handler", () => {
  it("mutes and deletes a new message with a banned link", async () => {
    await run(context("message", `look at ${BANNED}`))

    expect(Moderation.mute).toHaveBeenCalledOnce()
    expect(vi.mocked(Moderation.mute).mock.calls[0]?.[4]?.[0]?.message_id).toBe(10)
  })

  // #105: a message edited to add a banned link used to skip the check
  it("mutes and deletes a message edited to add a banned link", async () => {
    await run(context("edited_message", `look at ${BANNED}`))

    expect(Moderation.mute).toHaveBeenCalledOnce()
    expect(vi.mocked(Moderation.mute).mock.calls[0]?.[4]?.[0]?.message_id).toBe(10)
  })

  it("leaves an edited message without links alone", async () => {
    await run(context("edited_message", "just a typo fix"))

    expect(Moderation.mute).not.toHaveBeenCalled()
  })

  it("does not moderate an edit by a chat admin", async () => {
    await run(context("edited_message", `look at ${BANNED}`, "administrator"))

    expect(Moderation.mute).not.toHaveBeenCalled()
  })

  // a browser reads the full-width `ｔ` as `t`, and so does Telegram, which makes this link clickable
  it("reads a link in the text as Telegram opens it", async () => {
    await run(context("message", "ciao https://ｔ.me/+OurCode a tutti"))
    expect(Moderation.mute).not.toHaveBeenCalled()

    await run(context("message", "ciao https://ｔ.me/+SpamCode a tutti"))
    expect(Moderation.mute).toHaveBeenCalledOnce()
  })
})

describe("auto-moderation multichat spam handler", () => {
  it("lets a long message through when Redis is away, instead of failing its update", async () => {
    vi.mocked(redis.eval).mockRejectedValueOnce(new Error("The client is offline"))
    await expect(run(context("message", "word ".repeat(100)))).resolves.toBeUndefined()
    expect(redis.eval).toHaveBeenCalledOnce()
    expect(redis.lRange).not.toHaveBeenCalled()
    expect(Moderation.multiChatSpam).not.toHaveBeenCalled()
  })

  it("saves a message together with the expiry of the recent ones", async () => {
    await run(context("message", "word ".repeat(100)))
    expect(redis.eval).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/rpush[\s\S]*expire/), {
      keys: ["moderation:multichatspam:42"],
      arguments: [expect.stringMatching(/\|-1001\|10$/), "60"],
    })
  })

  it("compares a message with the recent ones once there are three", async () => {
    vi.mocked(redis.lRange).mockResolvedValueOnce([])
    vi.mocked(redis.eval).mockResolvedValueOnce(2)
    await run(context("message", "word ".repeat(100)))
    expect(redis.lRange).not.toHaveBeenCalled()
    vi.mocked(redis.eval).mockResolvedValueOnce(3)
    await run(context("message", "word ".repeat(100)))
    expect(redis.lRange).toHaveBeenCalledExactlyOnceWith("moderation:multichatspam:42", 0, -2)
  })
})
