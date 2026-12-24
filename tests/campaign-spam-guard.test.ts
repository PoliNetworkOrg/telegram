import { Point } from "@influxdata/influxdb-client"
import { Api, Context as GrammyContext } from "grammy"
import type { Update } from "grammy/types"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { logger } from "@/logger"
import { CampaignSpamGuard } from "@/middlewares/campaign-spam"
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

function joinContext() {
  const update: Update = { update_id: 1, chat_join_request: { chat, from: user, user_chat_id: 42, date: 1 } }
  const ctx = new GrammyContext(update, new Api("test"), bot) as TelemetryContextFlavor<Context>
  ctx.point = new Point("test")
  ctx.stackTimes = {}
  vi.spyOn(ctx.api, "approveChatJoinRequest").mockResolvedValue(true)
  vi.spyOn(ctx.api, "restrictChatMember").mockResolvedValue(true)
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
  vi.spyOn(ctx.api, "restrictChatMember").mockResolvedValue(true)
  return ctx
}

/** Runs a join while the account already has `stored` as its hold and `previous` as its undecided review. */
async function rejoin(
  path: "join request" | "direct join",
  profile: { profileAuthors?: number; riskyProfile?: boolean },
  stored: CampaignPendingState | null,
  previous: CampaignOpenReview | null
) {
  const ctx = path === "join request" ? joinContext() : memberContext(false)
  vi.spyOn(ctx.api, "getChat").mockResolvedValue({} as never)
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
    openReview: vi.fn(async () => previous),
    markCurrentReview: vi.fn(async () => {}),
    clearCurrentReview: vi.fn(async () => {}),
  }
  vi.mocked(campaignSpamReputation.runActorOperation).mockImplementation(async (_actor, operation) =>
    operation(mutations as never)
  )
  await new CampaignSpamGuard().middleware()(ctx, async () => {})
  await vi.waitFor(() => expect(campaignSpamReputation.runActorOperation).toHaveBeenCalled())
  await Promise.all(vi.mocked(campaignSpamReputation.runActorOperation).mock.results.map(({ value }) => value))
  if (path === "join request") expect(ctx.api.approveChatJoinRequest).toHaveBeenCalledOnce()
  const holds = vi.mocked(ctx.api.restrictChatMember).mock.calls.map(([, , permissions]) => permissions)
  return { holds, mutations }
}

const PATHS = ["join request", "direct join"] as const

beforeEach(() => {
  vi.clearAllMocks()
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
      operation({ assertOwned: vi.fn().mockResolvedValue(undefined) } as never)
    )
    await new CampaignSpamGuard().middleware()(ctx, async () => {})
    expect(ctx.api.approveChatJoinRequest).toHaveBeenCalledWith(chat.id, user.id)
    expect(ctx.api.restrictChatMember).not.toHaveBeenCalled()
    expect(campaignSpamReputation.markPending).toHaveBeenCalledWith(chat.id, user.id, "first_post")
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: user.id, pendingState: "first_post" }),
      "[CampaignSpam] Join approved"
    )
  })

  it.each([
    { profile: { profileAuthors: 1 }, pendingState: "supervised", canWrite: true },
    { profile: { riskyProfile: true }, pendingState: "review", canWrite: false },
  ])("holds a reviewed profile as $pendingState", async ({ profile, pendingState, canWrite }) => {
    const ctx = joinContext()
    vi.spyOn(ctx.api, "getChat").mockResolvedValue({} as never)
    vi.mocked(campaignSpamReputation.inspectJoin).mockResolvedValue({
      deniedUser: false,
      confirmedProfile: false,
      profileAuthors: 0,
      riskyProfile: false,
      ...profile,
    })
    const markCurrentReview = vi.fn(async () => {})
    vi.mocked(campaignSpamReputation.runActorOperation).mockImplementation(async (_actor, operation) =>
      operation({ assertOwned: vi.fn(async () => {}), openReview: async () => null, markCurrentReview } as never)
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
      operation({ assertOwned: vi.fn(async () => {}), openReview, markCurrentReview } as never)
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

  it("lifts the hold when the review cannot be delivered, keeping the first-post check", async () => {
    const ctx = joinContext()
    vi.spyOn(ctx.api, "getChat").mockResolvedValue({} as never)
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
        openReview: vi.fn(async () => null),
      } as never)
    )
    await new CampaignSpamGuard().middleware()(ctx, async () => {})
    expect(ctx.api.restrictChatMember).toHaveBeenLastCalledWith(
      chat.id,
      user.id,
      expect.objectContaining({ can_send_messages: true, can_send_photos: true })
    )
    expect(campaignSpamReputation.markPending).toHaveBeenLastCalledWith(chat.id, user.id, "first_post")
  })

  it.each([
    { state: "first_post", restrictions: 0 },
    { state: "review", restrictions: 1 },
  ] as const)("replays $state on a join-request member update", async ({ state, restrictions }) => {
    const ctx = memberContext(true)
    vi.mocked(campaignSpamReputation.pendingState).mockResolvedValue(state)
    vi.mocked(campaignSpamReputation.runActorOperation).mockImplementation(async (_actor, operation) =>
      operation({ assertOwned: vi.fn(async () => {}) } as never)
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
