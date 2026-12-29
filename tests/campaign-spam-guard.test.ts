import { Point } from "@influxdata/influxdb-client"
import { Api, Context as GrammyContext } from "grammy"
import type { Update } from "grammy/types"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { serviceBackend } from "@/backend"
import { logger } from "@/logger"
import { CampaignSpamGuard } from "@/middlewares/campaign-spam"
import { EMPTY_CAMPAIGN_REPUTATION } from "@/middlewares/campaign-spam/classifier"
import {
  CampaignActorOperationBusyError,
  type CampaignOpenReview,
  type CampaignPendingState,
} from "@/middlewares/campaign-spam/reputation"
import { campaignSpamReputation } from "@/middlewares/campaign-spam/service"
import type { TelemetryContextFlavor } from "@/modules/telemetry"
import type { Context } from "@/utils/types"

vi.mock("@/env", () => ({ env: { BOT_TOKEN: "test-token-for-campaign-fingerprints-123456" } }))
vi.mock("@/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/backend", () => {
  // Nobody holds IdP permissions or grants.
  const client = {
    tg: {
      access: { resolve: { query: vi.fn().mockResolvedValue({}) } },
      auditLog: { getById: { query: vi.fn().mockResolvedValue([]) } },
    },
  }
  return { serviceBackend: client, backendFor: () => client }
})
const { actionRequired, openItem, supersedeActionRequired } = vi.hoisted(() => ({
  openItem: vi.fn(async (_item: unknown, _card: { text: string }) => {}),
  actionRequired: vi.fn<() => Promise<number | null>>(async () => 71),
  supersedeActionRequired: vi.fn(async () => {}),
}))
vi.mock("@/modules", () => ({
  modules: {
    get: (name: string) => (name === "tgLogger" ? { actionRequired, supersedeActionRequired } : { open: openItem }),
  },
}))
vi.mock("@/modules/moderation", () => ({ Moderation: {} }))
vi.mock("@/modules/telemetry", async () => import("@/modules/telemetry/middleware"))
vi.mock("@/middlewares/campaign-spam/review", () => ({ campaignSpamReviewKeyboard: vi.fn() }))
vi.mock("@/middlewares/campaign-spam/service", () => ({
  campaignSpamReputation: {
    inspectJoin: vi.fn(),
    runActorOperation: vi.fn(),
    recordJoin: vi.fn(),
    inspectAndRecord: vi.fn(async () => EMPTY_CAMPAIGN_REPUTATION),
    pendingState: vi.fn(),
    markPending: vi.fn(),
    clearPending: vi.fn(),
  },
}))

const user = { id: 42, is_bot: false, first_name: "Member" }
const chat = { id: -1001, type: "supergroup" as const, title: "Group" }
const bot = {
  id: 7,
  is_bot: true as const,
  first_name: "Bot",
  username: "test_bot",
  can_join_groups: true,
  can_read_all_group_messages: true,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
}

/** The status Telegram has for the account; restricting it changes what the next read returns. */
let member: object
const DAY = 86_400
const seconds = () => Math.floor(Date.now() / 1000)
const SEND = ["messages", "audios", "documents", "photos", "videos", "video_notes", "voice_notes", "polls"]
/** A restriction as Telegram returns it: `text` and `media` tell what the account may still send. */
const restricted = (until_date: number, { text = false, media = false } = {}) => ({
  status: "restricted",
  is_member: true,
  user,
  until_date,
  ...Object.fromEntries(SEND.map((kind) => [`can_send_${kind}`, kind === "messages" ? text : media])),
  can_send_other_messages: media,
  can_add_web_page_previews: media,
})

function useTelegram(ctx: { api: Api }) {
  vi.spyOn(ctx.api, "getChatMember").mockImplementation(async () => member as never)
  vi.spyOn(ctx.api, "getChat").mockResolvedValue({} as never)
  vi.spyOn(ctx.api, "restrictChatMember").mockImplementation(async (_chatId, _userId, permissions, other) => {
    member = { status: "restricted", is_member: true, user, until_date: other?.until_date ?? 0, ...permissions }
    return true
  })
}

function messageContext(text: string) {
  const message = { message_id: 5, date: seconds(), chat, from: user, text }
  const ctx = new GrammyContext({ update_id: 3, message } as Update, new Api("test"), bot)
  const messageCtx = ctx as TelemetryContextFlavor<Context>
  messageCtx.point = new Point("test")
  messageCtx.stackTimes = {}
  messageCtx.backend = serviceBackend
  vi.spyOn(messageCtx, "getAuthor").mockResolvedValue({ status: "member", user } as never)
  useTelegram(messageCtx)
  return messageCtx
}

function joinContext() {
  const update: Update = { update_id: 1, chat_join_request: { chat, from: user, user_chat_id: 42, date: 1 } }
  const ctx = new GrammyContext(update, new Api("test"), bot) as TelemetryContextFlavor<Context>
  ctx.point = new Point("test")
  ctx.stackTimes = {}
  vi.spyOn(ctx.api, "approveChatJoinRequest").mockResolvedValue(true)
  useTelegram(ctx)
  return ctx
}

function memberContext(viaJoinRequest: boolean) {
  const update: Update = {
    update_id: 2,
    chat_member: {
      chat,
      from: user,
      date: 1,
      old_chat_member: { status: "left", user },
      new_chat_member: { status: "member", user },
      via_join_request: viaJoinRequest,
    },
  }
  const ctx = new GrammyContext(update, new Api("test"), bot) as TelemetryContextFlavor<Context>
  ctx.point = new Point("test")
  ctx.stackTimes = {}
  useTelegram(ctx)
  return ctx
}

/** Runs a join while the account already has `stored` as its hold and `previous` as its undecided review. */
async function rejoin(
  path: "join request" | "direct join",
  profile: { profileAuthors?: number; riskyProfile?: boolean },
  stored: CampaignPendingState | null,
  previous: CampaignOpenReview | null,
  { hasCurrentReview = previous !== null, setup = (_ctx: TelemetryContextFlavor<Context>) => {} } = {}
) {
  const ctx = path === "join request" ? joinContext() : memberContext(false)
  setup(ctx)
  vi.mocked(campaignSpamReputation.pendingState).mockResolvedValue(stored)
  vi.mocked(campaignSpamReputation.inspectJoin).mockResolvedValue({
    deniedUser: false,
    confirmedProfile: false,
    profileAuthors: 0,
    riskyProfile: false,
    ...profile,
  })
  const mutations = {
    assertOwned: vi.fn(async () => {}),
    isDenied: async () => false,
    openReview: vi.fn(async () => previous),
    hasCurrentReview: vi.fn(async () => hasCurrentReview),
    markCurrentReview: vi.fn(async () => {}),
    clearCurrentReview: vi.fn(async () => {}),
  }
  vi.mocked(campaignSpamReputation.runActorOperation).mockImplementation(async (_actor, operation) =>
    operation(mutations as never)
  )
  await new CampaignSpamGuard().middleware()(ctx, async () => {})
  await vi.waitFor(() => expect(campaignSpamReputation.runActorOperation).toHaveBeenCalled())
  await Promise.all(vi.mocked(campaignSpamReputation.runActorOperation).mock.results.map(({ value }) => value)).catch(
    () => {}
  )
  if (path === "join request") expect(ctx.api.approveChatJoinRequest).toHaveBeenCalledOnce()
  const holds = vi.mocked(ctx.api.restrictChatMember).mock.calls.map(([, , permissions]) => permissions)
  return { holds, mutations }
}

const PATHS = ["join request", "direct join"] as const

beforeEach(() => {
  vi.clearAllMocks()
  member = { status: "member", user }
  vi.mocked(campaignSpamReputation.pendingState).mockResolvedValue(null)
  vi.mocked(campaignSpamReputation.inspectJoin).mockResolvedValue({
    deniedUser: false,
    confirmedProfile: false,
    profileAuthors: 0,
    riskyProfile: false,
  })
})

describe("always-active campaign join gate", () => {
  it("approves ordinary joins with the permissions of the group and marks their first post for checking", async () => {
    const ctx = joinContext()
    vi.mocked(campaignSpamReputation.runActorOperation).mockImplementation(async (_actor, operation) =>
      operation({
        assertOwned: vi.fn(async () => {}),
        isDenied: async () => false,
        hasCurrentReview: async () => false,
      } as never)
    )
    await new CampaignSpamGuard().middleware()(ctx, async () => {})
    expect(ctx.api.approveChatJoinRequest).toHaveBeenCalledWith(chat.id, user.id)
    expect(ctx.api.restrictChatMember).not.toHaveBeenCalled()
    expect(campaignSpamReputation.markPending).toHaveBeenCalledWith(chat.id, user.id, "unrestricted")
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: user.id, pendingState: "unrestricted" }),
      "[CampaignSpam] Join approved"
    )
  })

  it.each([
    { profile: { profileAuthors: 1 }, pendingState: "supervised", canWrite: true },
    { profile: { riskyProfile: true }, pendingState: "review", canWrite: false },
  ])("holds a reviewed profile as $pendingState", async ({ profile, pendingState, canWrite }) => {
    const ctx = joinContext()
    vi.mocked(campaignSpamReputation.inspectJoin).mockResolvedValue({
      deniedUser: false,
      confirmedProfile: false,
      profileAuthors: 0,
      riskyProfile: false,
      ...profile,
    })
    const markCurrentReview = vi.fn(async () => {})
    vi.mocked(campaignSpamReputation.runActorOperation).mockImplementation(async (_actor, operation) =>
      operation({
        assertOwned: vi.fn(async () => {}),
        isDenied: async () => false,
        hasCurrentReview: async () => false,
        openReview: async () => null,
        markCurrentReview,
      } as never)
    )
    await new CampaignSpamGuard().middleware()(ctx, async () => {})
    expect(campaignSpamReputation.markPending).toHaveBeenCalledWith(chat.id, user.id, pendingState)
    expect(ctx.api.restrictChatMember).toHaveBeenCalledExactlyOnceWith(
      chat.id,
      user.id,
      expect.objectContaining({ can_send_messages: canWrite, can_send_photos: false }),
      expect.anything()
    )
    // The card is remembered, so that the review of a later message can replace it.
    expect(markCurrentReview).toHaveBeenLastCalledWith(
      chat.id,
      expect.any(String),
      expect.objectContaining({ cardMessageId: 71, attempts: 0 })
    )
  })

  it.each([
    "join request",
    "direct join",
    "replayed join request",
  ])("does not loosen the mute of a shared-name account that comes back through a %s", async (path) => {
    const ctx = path === "join request" ? joinContext() : memberContext(path === "replayed join request")
    vi.mocked(campaignSpamReputation.pendingState).mockResolvedValue("supervised")
    vi.mocked(campaignSpamReputation.inspectJoin).mockResolvedValue({
      deniedUser: false,
      confirmedProfile: false,
      profileAuthors: 1,
      riskyProfile: false,
    })
    const markCurrentReview = vi.fn(async () => {})
    const openReview = vi.fn(async () => ({ cardMessageId: 60, attempts: 1, firstAttemptAt: 1, suspicion: "high" }))
    vi.mocked(campaignSpamReputation.runActorOperation).mockImplementation(async (_actor, operation) =>
      operation({
        assertOwned: vi.fn(async () => {}),
        isDenied: async () => false,
        hasCurrentReview: async () => true,
        openReview,
        markCurrentReview,
      } as never)
    )
    await new CampaignSpamGuard().middleware()(ctx, async () => {})
    await vi.waitFor(() => expect(openReview).toHaveBeenCalled())
    await Promise.all(vi.mocked(campaignSpamReputation.runActorOperation).mock.results.map(({ value }) => value))

    expect(ctx.api.restrictChatMember).not.toHaveBeenCalled()
    expect(actionRequired).not.toHaveBeenCalled()
    expect(markCurrentReview).not.toHaveBeenCalled()
  })

  describe.each(PATHS)("when an account under review comes back through a %s", (path) => {
    it.each([
      { stored: "supervised", now: "an ordinary name", profile: {}, canWrite: true },
      { stored: "review", now: "an ordinary name", profile: {}, canWrite: false },
      { stored: "review", now: "a shared name", profile: { profileAuthors: 1 }, canWrite: false },
    ] as const)("keeps its $stored hold and card under $now", async ({ stored, profile, canWrite }) => {
      const { holds, mutations } = await rejoin(path, profile, stored, {
        cardMessageId: 60,
        attempts: 0,
        firstAttemptAt: 1000,
      })

      // Nothing marks it as an ordinary member, whose first allowed message would lift every restriction.
      expect(campaignSpamReputation.markPending).not.toHaveBeenCalled()
      // Telegram still has the restriction after a join request; a direct join arrives here only without one.
      expect(holds).toEqual(
        path === "join request"
          ? []
          : [expect.objectContaining({ can_send_messages: canWrite, can_send_photos: false })]
      )
      expect(actionRequired).not.toHaveBeenCalled()
      expect(mutations.markCurrentReview).not.toHaveBeenCalled()
    })

    it("shows the level and attempts already reached on the card of a risky profile", async () => {
      const previous = { cardMessageId: 60, attempts: 2, firstAttemptAt: 1000, suspicion: "high" as const }
      const { holds, mutations } = await rejoin(path, { riskyProfile: true }, null, previous)

      expect(holds).toEqual([expect.objectContaining({ can_send_messages: false })])
      const [item, card] = openItem.mock.calls[0] ?? []
      expect(item).toMatchObject({
        review: { suspicion: "high", attempts: 2, firstAttemptAt: new Date(previous.firstAttemptAt) },
      })
      expect(card?.text).toContain("High suspicion")
      expect(card?.text).toContain("Attempt 2")
      expect(card?.text).not.toContain("It has not written anything yet")
      expect(mutations.markCurrentReview).toHaveBeenCalledExactlyOnceWith(chat.id, expect.any(String), {
        ...previous,
        cardMessageId: 71,
      })
      expect(supersedeActionRequired).toHaveBeenCalledWith(60, 71)
    })

    it("keeps the earlier review and the hold when the new card cannot be delivered", async () => {
      actionRequired.mockResolvedValueOnce(null)
      const previous = { cardMessageId: 60, attempts: 1, firstAttemptAt: 1000, suspicion: "high" as const }
      const { holds, mutations } = await rejoin(path, { riskyProfile: true }, null, previous)

      expect(holds).toEqual([expect.objectContaining({ can_send_messages: false })])
      expect(campaignSpamReputation.markPending).toHaveBeenCalledExactlyOnceWith(chat.id, user.id, "review")
      expect(mutations.markCurrentReview).not.toHaveBeenCalled()
      expect(mutations.clearCurrentReview).not.toHaveBeenCalled()
      expect(supersedeActionRequired).not.toHaveBeenCalled()
    })
  })

  describe.each(PATHS)("with a restriction already in force, on a %s", (path) => {
    const lowProfile = { profileAuthors: 1 }

    it.each([
      { name: "a mute with an end", until: () => seconds() + 7 * DAY },
      { name: "a mute without an end", until: () => 0 },
    ])("keeps $name instead of the text-only hold", async ({ until }) => {
      member = restricted(until())
      const { holds } = await rejoin(path, lowProfile, null, null)
      expect(holds).toEqual([])
      expect(campaignSpamReputation.markPending).toHaveBeenCalledExactlyOnceWith(chat.id, user.id, "supervised")
      expect(openItem.mock.calls[0]?.[1].text).toContain("it was already muted")
      expect(openItem.mock.calls[0]?.[1].text).not.toContain("it can write text only")
    })

    it("ignores a mute that has expired", async () => {
      member = restricted(seconds() - 5)
      const { holds } = await rejoin(path, lowProfile, null, null)
      expect(holds).toEqual([expect.objectContaining({ can_send_messages: true, can_send_photos: false })])
    })

    it("changes nothing when it cannot be read", async () => {
      const { holds } = await rejoin(path, lowProfile, null, null, {
        setup: (ctx) => vi.mocked(ctx.api.getChatMember).mockRejectedValue(new Error("Telegram unavailable")),
      })
      expect(holds).toEqual([])
      expect(actionRequired).not.toHaveBeenCalled()
      expect(campaignSpamReputation.markPending).toHaveBeenLastCalledWith(chat.id, user.id, "unrestricted")
    })

    it("puts it back when the review cannot be delivered", async () => {
      actionRequired.mockResolvedValueOnce(null)
      const until = seconds() + 7 * DAY
      member = restricted(until)
      await rejoin(path, { riskyProfile: true }, null, null)
      expect(member).toMatchObject({ until_date: until, can_send_messages: false })
    })

    describe("when the hold must be undone and Telegram fails", () => {
      const until = seconds() + 7 * DAY
      const notUndone = [
        expect.objectContaining({ actorId: user.id, chatId: chat.id }),
        "[CampaignSpam] Hold not undone; the account may stay restricted until /unmute",
      ]
      /** The hold is applied; reading it back then fails `failures` times. */
      const failingReads = (failures: number) => ({
        setup: ({ api }: { api: Api }) => {
          vi.mocked(api.getChatMember).mockImplementationOnce(async () => member as never)
          for (let i = 0; i < failures; i++)
            vi.mocked(api.getChatMember).mockRejectedValueOnce(new Error("Telegram unavailable"))
        },
      })

      it("tries a second time", async () => {
        actionRequired.mockResolvedValueOnce(null)
        member = restricted(until)
        await rejoin(path, { riskyProfile: true }, null, null, failingReads(1))
        expect(member).toMatchObject({ until_date: until, can_send_messages: false })
        expect(campaignSpamReputation.markPending).toHaveBeenLastCalledWith(chat.id, user.id, "unrestricted")
        expect(logger.error).not.toHaveBeenCalledWith(...notUndone)
      })

      it("says who may still be restricted if that fails too", async () => {
        actionRequired.mockResolvedValueOnce(null)
        await rejoin(path, { riskyProfile: true }, null, null, failingReads(2))
        expect(member).toMatchObject({ can_send_messages: false })
        expect(campaignSpamReputation.markPending).toHaveBeenLastCalledWith(chat.id, user.id, "review")
        expect(logger.error).toHaveBeenCalledWith(...notUndone)
      })

      it("says so also for a hold that Telegram applied before failing", async () => {
        const { setup } = failingReads(2)
        await rejoin(path, { riskyProfile: true }, null, null, {
          setup: (ctx) => {
            setup(ctx)
            vi.mocked(ctx.api.restrictChatMember).mockRejectedValueOnce(new Error("Bad Gateway"))
          },
        })
        expect(logger.error).toHaveBeenCalledWith(...notUndone)
      })
    })

    it("leaves a restriction set after the hold when the review cannot be delivered", async () => {
      actionRequired.mockImplementationOnce(async () => {
        member = restricted(0)
        return null
      })
      await rejoin(path, { riskyProfile: true }, null, null)
      expect(member).toMatchObject({ until_date: 0, can_send_messages: false })
    })

    it("keeps the hold of a review known only by its current card when the new one cannot be delivered", async () => {
      actionRequired.mockResolvedValueOnce(null)
      member = restricted(seconds() + 300 * DAY)
      await rejoin(path, { riskyProfile: true }, "review", null, { hasCurrentReview: true })
      expect(member).toMatchObject({ can_send_messages: false })
      expect(campaignSpamReputation.markPending).toHaveBeenCalledExactlyOnceWith(chat.id, user.id, "review")
    })

    it.each([true, false])("keeps an undecided review when the hold fails (applied: %s)", async (applied) => {
      const until = seconds() + 2 * DAY
      member = restricted(until)
      const previous = { cardMessageId: 60, attempts: 1, firstAttemptAt: 1000, suspicion: "high" as const }
      const { mutations } = await rejoin(path, { riskyProfile: true }, "supervised", previous, {
        setup: (ctx) =>
          vi.mocked(ctx.api.restrictChatMember).mockImplementationOnce(async (_chatId, _userId, permissions, other) => {
            if (applied) member = { ...restricted(other?.until_date ?? 0), ...permissions }
            throw new Error("Bad Gateway")
          }),
      })
      expect(member).toMatchObject({ until_date: until, can_send_messages: false })
      expect(campaignSpamReputation.markPending).toHaveBeenCalledExactlyOnceWith(chat.id, user.id, "review")
      expect(campaignSpamReputation.clearPending).not.toHaveBeenCalled()
      expect(mutations.clearCurrentReview).not.toHaveBeenCalled()
    })

    it("keeps the marker of an older hold when an ordinary account comes back", async () => {
      const { holds } = await rejoin(path, {}, "first_post", null)
      expect(holds).toEqual([])
      expect(campaignSpamReputation.markPending).toHaveBeenCalledExactlyOnceWith(chat.id, user.id, "first_post")
    })
  })

  describe("first allowed message", () => {
    async function firstMessage(state: CampaignPendingState, readFails = false) {
      const ctx = messageContext("ciao a tutti")
      if (readFails) vi.mocked(ctx.api.getChatMember).mockRejectedValue(new Error("Telegram unavailable"))
      vi.mocked(campaignSpamReputation.pendingState).mockResolvedValue(state)
      vi.mocked(campaignSpamReputation.runActorOperation).mockImplementation(async (_actor, operation) =>
        operation({ assertOwned: vi.fn(async () => {}), isDenied: async () => false } as never)
      )
      await new CampaignSpamGuard().middleware()(ctx, async () => {})
      return ctx
    }
    const cases = [
      { name: "a mute", now: () => restricted(seconds() + DAY / 4) },
      { name: "a mute without an end", now: () => restricted(0) },
      { name: "a text-only limit without an end", now: () => restricted(0, { text: true }) },
      {
        name: "a text-only limit longer than the first-post check",
        now: () => restricted(seconds() + 30 * DAY, { text: true }),
      },
      {
        name: "a partial limit",
        now: () => ({ ...restricted(seconds() + DAY, { text: true, media: true }), can_send_polls: false }),
      },
      { name: "no restriction", now: () => ({ status: "member", user }) },
    ]
    const states = ["unrestricted", "first_post"] as const

    it.each(
      states.flatMap((state) => cases.map((entry) => ({ state, ...entry })))
    )("ends the check marked $state and keeps $name", async ({ state, now }) => {
      member = now()
      const ctx = await firstMessage(state)
      expect(ctx.api.restrictChatMember).not.toHaveBeenCalled()
      expect(ctx.api.getChatMember).toHaveBeenCalledTimes(state === "first_post" ? 1 : 0)
      expect(campaignSpamReputation.clearPending).toHaveBeenCalledExactlyOnceWith(chat.id, user.id)
    })

    it("lifts the text-only hold of an older version", async () => {
      member = restricted(seconds() + 6 * DAY, { text: true })
      const ctx = await firstMessage("first_post")
      expect(ctx.api.restrictChatMember).toHaveBeenCalledExactlyOnceWith(
        chat.id,
        user.id,
        expect.objectContaining({ can_send_messages: true, can_send_photos: true })
      )
      expect(campaignSpamReputation.clearPending).toHaveBeenCalledOnce()
    })

    it("does not take the same limit for an older hold without its marker", async () => {
      member = restricted(seconds() + 6 * DAY, { text: true })
      const ctx = await firstMessage("unrestricted")
      expect(ctx.api.restrictChatMember).not.toHaveBeenCalled()
    })

    it("tries again at the next message when the restriction cannot be read", async () => {
      const ctx = await firstMessage("first_post", true)
      expect(ctx.api.restrictChatMember).not.toHaveBeenCalled()
      expect(campaignSpamReputation.clearPending).not.toHaveBeenCalled()
    })

    it.each(["supervised", "review"] as const)("does not end a %s hold", async (state) => {
      const ctx = await firstMessage(state)
      expect(ctx.api.restrictChatMember).not.toHaveBeenCalled()
      expect(campaignSpamReputation.clearPending).not.toHaveBeenCalled()
    })
  })

  it("lifts the hold when the review cannot be delivered, keeping the first-post check", async () => {
    const ctx = joinContext()
    actionRequired.mockResolvedValueOnce(null)
    vi.mocked(campaignSpamReputation.inspectJoin).mockResolvedValue({
      deniedUser: false,
      confirmedProfile: false,
      profileAuthors: 0,
      riskyProfile: true,
    })
    vi.mocked(campaignSpamReputation.runActorOperation).mockImplementation(async (_actor, operation) =>
      operation({
        assertOwned: vi.fn(async () => {}),
        isDenied: async () => false,
        hasCurrentReview: async () => false,
        openReview: vi.fn(async () => null),
      } as never)
    )
    await new CampaignSpamGuard().middleware()(ctx, async () => {})
    expect(ctx.api.restrictChatMember).toHaveBeenLastCalledWith(
      chat.id,
      user.id,
      expect.objectContaining({ can_send_messages: true, can_send_photos: true })
    )
    expect(campaignSpamReputation.markPending).toHaveBeenLastCalledWith(chat.id, user.id, "unrestricted")
  })

  it.each([
    { state: "first_post", restrictions: 0 },
    { state: "unrestricted", restrictions: 0 },
    { state: "review", restrictions: 1 },
  ] as const)("replays $state on a join-request member update", async ({ state, restrictions }) => {
    const ctx = memberContext(true)
    vi.mocked(campaignSpamReputation.pendingState).mockResolvedValue(state)
    vi.mocked(campaignSpamReputation.runActorOperation).mockImplementation(async (_actor, operation) =>
      operation({ assertOwned: vi.fn(async () => {}), isDenied: async () => false } as never)
    )
    await new CampaignSpamGuard().middleware()(ctx, async () => {})
    await vi.waitFor(() => expect(campaignSpamReputation.runActorOperation).toHaveBeenCalledOnce())
    expect(ctx.api.restrictChatMember).toHaveBeenCalledTimes(restrictions)
    expect(campaignSpamReputation.markPending).not.toHaveBeenCalled()
  })

  it("resolves a join request when the actor lease is busy", async () => {
    const ctx = joinContext()
    vi.mocked(campaignSpamReputation.runActorOperation).mockRejectedValue(new CampaignActorOperationBusyError())
    await new CampaignSpamGuard().middleware()(ctx, async () => {})
    expect(ctx.api.approveChatJoinRequest).toHaveBeenCalledWith(chat.id, user.id)
    expect(ctx.api.restrictChatMember).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "approved_concurrent_operation" }),
      "[CampaignSpam] Join admission fallback"
    )
  })

  it("logs failed fallback approval as a failure", async () => {
    const ctx = joinContext()
    vi.mocked(ctx.api.approveChatJoinRequest).mockRejectedValue(new Error("Telegram unavailable"))
    vi.mocked(campaignSpamReputation.runActorOperation).mockRejectedValue(new CampaignActorOperationBusyError())
    await new CampaignSpamGuard().middleware()(ctx, async () => {})
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "approval_failed" }),
      "[CampaignSpam] Join admission fallback"
    )
  })
})
