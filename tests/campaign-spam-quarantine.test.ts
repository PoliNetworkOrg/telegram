import { Point } from "@influxdata/influxdb-client"
import { Api, Context as GrammyContext } from "grammy"
import type { Message, Update } from "grammy/types"
import { err, ok } from "neverthrow"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { serviceBackend } from "@/backend"
import { CampaignSpamGuard } from "@/middlewares/campaign-spam"
import { EMPTY_CAMPAIGN_REPUTATION } from "@/middlewares/campaign-spam/classifier"
import type { CampaignOpenReview } from "@/middlewares/campaign-spam/reputation"
import { campaignSpamReviewKeyboard } from "@/middlewares/campaign-spam/review"
import { campaignSpamReputation } from "@/middlewares/campaign-spam/service"
import { Moderation } from "@/modules/moderation"
import type { NewItem } from "@/modules/moderation-items"
import type { TelemetryContextFlavor } from "@/modules/telemetry"
import { duration } from "@/utils/duration"
import type { Context } from "@/utils/types"

const { calls, moderationItems, mutations, storedMessage, tgLogger, translate } = vi.hoisted(() => {
  const calls: string[] = []
  const track = <T>(name: string, result: T) =>
    vi.fn(async () => {
      calls.push(name)
      return result
    })
  return {
    calls,
    storedMessage: vi.fn(),
    translate: vi.fn(async (_input: { text: string }): Promise<unknown> => {
      calls.push("translate")
      return { translation: null }
    }),
    moderationItems: { open: vi.fn(async (_item: NewItem, _card: unknown) => {}) },
    tgLogger: {
      preserveEvidence: track<number | null>("preserveEvidence", 70),
      discardEvidence: track("discardEvidence", undefined),
      actionRequired: track<number | null>("actionRequired", 71),
      supersedeActionRequired: track("supersedeActionRequired", undefined),
      banAll: track("banAll", { started: true, message: "" }),
    },
    mutations: {
      assertOwned: vi.fn(async () => {}),
      isDenied: vi.fn(async () => false),
      openReview: vi.fn(async (): Promise<CampaignOpenReview | null> => null),
      markCurrentReview: track("markCurrentReview", undefined),
      updateOpenReview: vi.fn(async (_chatId: number, _review: CampaignOpenReview) => {}),
      openReviewWithoutCard: vi.fn(async () => {}),
      releasedAt: vi.fn(async () => null),
      recordConfirmed: vi.fn(async () => {}),
      recordDeniedActor: vi.fn(async () => {}),
    },
  }
})

vi.mock("@/env", () => ({ env: { BOT_TOKEN: "test-token-for-campaign-fingerprints-123456" } }))
vi.mock("@/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/backend", () => {
  const client = {
    tg: {
      access: { resolve: { query: vi.fn().mockResolvedValue({}) } },
      moderation: { translate: { mutate: translate } },
    },
  }
  return { serviceBackend: client, backendFor: () => client }
})
vi.mock("@/modules", () => ({ modules: { get: (name: string) => (name === "tgLogger" ? tgLogger : moderationItems) } }))
vi.mock("@/modules/moderation", () => ({
  Moderation: { mute: vi.fn(), ban: vi.fn() },
  automaticModerator: (user: unknown) => ({ user, basis: "automatic" }),
}))
vi.mock("@/modules/telemetry", async () => import("@/modules/telemetry/middleware"))
vi.mock("@/middlewares/message-user-storage", () => ({
  MessageUserStorage: { getInstance: () => ({ get: storedMessage }) },
}))
vi.mock("@/middlewares/campaign-spam/review", () => ({ campaignSpamReviewKeyboard: vi.fn() }))
vi.mock("@/middlewares/campaign-spam/service", () => ({
  campaignSpamReputation: {
    inspectAndRecord: vi.fn(),
    pendingState: vi.fn(),
    recordInstantReply: vi.fn(),
    clearPending: vi.fn(async () => {}),
    claimBanAllOperation: vi.fn(async () => ({ status: "completed" })),
    runActorOperation: vi.fn(async (_actor: unknown, operation: (m: typeof mutations) => unknown) =>
      operation(mutations)
    ),
  },
}))

const nowSeconds = () => Math.floor(Date.now() / 1000)
const user = { id: 42, is_bot: false, first_name: "Member" }
const chat = { id: -1001139229000, type: "supergroup" as const, title: "Group" }
const bot = { id: 7, is_bot: true as const, first_name: "Bot", username: "test_bot" } as ConstructorParameters<
  typeof GrammyContext
>[2]

async function receive(update: { message: object } | { edited_message: object }) {
  const base = { message_id: 5, date: nowSeconds(), chat, from: user }
  const filled = Object.fromEntries(Object.entries(update).map(([kind, message]) => [kind, { ...base, ...message }]))
  const ctx = new GrammyContext(
    { update_id: 1, ...filled } as Update,
    new Api("test"),
    bot
  ) as TelemetryContextFlavor<Context>
  ctx.point = new Point("test")
  ctx.stackTimes = {}
  ctx.backend = serviceBackend
  vi.spyOn(ctx, "getAuthor").mockResolvedValue({ status: "member", user } as never)
  vi.spyOn(ctx.api, "getChat").mockResolvedValue({ invite_link: "https://t.me/+invite" } as never)
  vi.spyOn(ctx.api, "restrictChatMember").mockResolvedValue(true)
  await new CampaignSpamGuard().middleware()(ctx, async () => {})
}

/** The card text of the last review sent to moderators. */
function lastCard(): string {
  const [card] = (tgLogger.actionRequired.mock.calls.at(-1) ?? []) as unknown as [{ text: string }]
  return card.text
}

beforeEach(() => {
  vi.clearAllMocks()
  calls.length = 0
  mutations.openReview.mockResolvedValue(null)
  storedMessage.mockResolvedValue(null)
  vi.mocked(campaignSpamReputation.inspectAndRecord).mockResolvedValue(EMPTY_CAMPAIGN_REPUTATION)
  vi.mocked(campaignSpamReputation.pendingState).mockResolvedValue(null)
  vi.mocked(Moderation.mute).mockImplementation(async (_target, _chat, _moderator, asked) => {
    calls.push("mute")
    return ok({ messagesDeleted: true, kept: [], duration: asked ?? undefined })
  })
  vi.mocked(Moderation.ban).mockResolvedValue(ok({ messagesDeleted: true, kept: [] }))
})

describe("campaign quarantine", () => {
  it("preserves the message before deleting it and shows it to moderators", async () => {
    vi.mocked(campaignSpamReputation.inspectAndRecord).mockResolvedValue({
      ...EMPTY_CAMPAIGN_REPUTATION,
      freshUser: true,
    })
    await receive({ message: { text: "来收米 @some_handle" } })

    expect(calls).toEqual(["preserveEvidence", "mute", "translate", "actionRequired", "markCurrentReview"])
    expect(lastCard()).toContain("来收米 @some_handle")
    expect(tgLogger.actionRequired).toHaveBeenCalledWith(expect.anything(), undefined, 70)
    expect(vi.mocked(Moderation.mute).mock.calls[0][3]?.raw).toBe("6h")
    const [item, card] = moderationItems.open.mock.calls[0]
    expect(item).toMatchObject({
      kind: "campaign_review",
      target: { id: 42, name: "Member" },
      message: { text: "来收米 @some_handle", url: null },
      review: { source: "message", suspicion: "high", messageDeleted: true, attempts: 1 },
    })
    // The dashboard explains the review with the sentences of the card.
    for (const reason of item.review?.reasons ?? []) expect(lastCard()).toContain(reason)
    expect(item.review?.reasons).not.toHaveLength(0)
    expect(card).toMatchObject({ messageId: 71, text: lastCard() })
  })

  it("translates the message on the card and for the dashboard, in place of the translation button", async () => {
    const translation = { text: "Come and collect money", from: "zh-Hans" }
    translate.mockResolvedValueOnce({ translation })
    await receive({ message: { text: "来收米" } })

    expect(translate.mock.calls[0][0]).toEqual({ text: "来收米" })
    expect(lastCard()).toContain("Translated from Simplified Chinese:\nCome and collect money")
    expect(moderationItems.open.mock.calls[0][0].message).toMatchObject({ text: "来收米", translation })
    expect(campaignSpamReviewKeyboard).toHaveBeenCalledWith(expect.anything(), null, expect.any(String))
  })

  it("still sends the card, with the translation button, when the translation fails", async () => {
    translate.mockRejectedValueOnce(new Error("backend down"))
    await receive({ message: { text: "来收米" } })

    expect(lastCard()).not.toContain("Translated from")
    expect(moderationItems.open.mock.calls[0][0].message).not.toHaveProperty("translation")
    expect(campaignSpamReviewKeyboard).toHaveBeenCalledWith(expect.anything(), "来收米", expect.any(String))
  })

  it("holds a returning account longer and retires its previous card", async () => {
    vi.mocked(campaignSpamReputation.inspectAndRecord).mockResolvedValue({
      ...EMPTY_CAMPAIGN_REPUTATION,
      freshUser: true,
    })
    mutations.openReview.mockResolvedValue({ cardMessageId: 60, attempts: 2, firstAttemptAt: Date.now() - 900_000 })
    await receive({ message: { text: "来收米 @some_handle" } })

    expect(vi.mocked(Moderation.mute).mock.calls[0][3]?.raw).toBe("2d")
    expect(lastCard()).toContain("Attempt 3")
    expect(mutations.markCurrentReview).toHaveBeenCalledWith(
      chat.id,
      expect.any(String),
      expect.objectContaining({ cardMessageId: 71, attempts: 3, suspicion: "high" })
    )
    expect(tgLogger.supersedeActionRequired).toHaveBeenCalledWith(60, 71)
  })

  it("mutes an established member briefly for a single strong signal", async () => {
    const firstAttempt = { cardMessageId: 60, attempts: 1, firstAttemptAt: Date.now() }
    const lastMute = () => vi.mocked(Moderation.mute).mock.calls.at(-1)?.[3]?.raw

    await receive({ message: { text: "来收米" } })
    expect(lastMute()).toBe("15m")
    expect(lastCard()).toContain("Medium suspicion")

    mutations.openReview.mockResolvedValue({ ...firstAttempt, suspicion: "medium" })
    await receive({ message: { text: "来收米" } })
    expect(lastMute()).toBe("2h")
    expect(lastCard()).toContain("Medium suspicion")

    // The level of an undecided review never drops, so a milder message cannot shorten the mute.
    mutations.openReview.mockResolvedValue({ ...firstAttempt, suspicion: "high" })
    await receive({ message: { text: "来收米" } })
    expect(lastMute()).toBe("2d")
    expect(lastCard()).toContain("High suspicion")
  })

  it("shows the end of the mute that Moderation reports, not the one of the level", async () => {
    const until = nowSeconds() + 364 * 86_400
    vi.mocked(Moderation.mute).mockResolvedValueOnce(
      ok({ messagesDeleted: true, kept: [], duration: duration.fromUntilDate(until) })
    )
    await receive({ message: { text: "来收米" } })
    expect(moderationItems.open.mock.calls[0]?.[0].review?.mutedUntil).toEqual(new Date(until * 1000))

    vi.mocked(Moderation.mute).mockResolvedValueOnce(ok({ messagesDeleted: true, kept: [], duration: undefined }))
    await receive({ message: { text: "来收米" } })
    expect(lastCard()).toContain("the account is muted with no end date, until you decide")
  })

  it("keeps the previous card decidable when the new one cannot be delivered", async () => {
    mutations.openReview.mockResolvedValue({ cardMessageId: 60, attempts: 1, firstAttemptAt: Date.now() })
    tgLogger.actionRequired.mockResolvedValueOnce(null)
    await receive({ message: { text: "来收米" } })

    expect(mutations.markCurrentReview).not.toHaveBeenCalled()
    expect(tgLogger.supersedeActionRequired).not.toHaveBeenCalled()
    expect(moderationItems.open).not.toHaveBeenCalled()
  })

  it("keeps the level of a mute whose card cannot be delivered", async () => {
    let open: CampaignOpenReview = { cardMessageId: 60, attempts: 1, firstAttemptAt: 1000, suspicion: "medium" }
    mutations.openReview.mockImplementation(async () => open)
    // Each message below comes after the mute of the previous one ended.
    mutations.updateOpenReview.mockImplementation(async (_chatId, review) => {
      open = { ...review, mutedAt: (review.mutedAt ?? 0) - 7 * 86_400_000 }
    })
    const lastMute = () => vi.mocked(Moderation.mute).mock.calls.at(-1)?.[3]?.raw

    tgLogger.actionRequired.mockResolvedValueOnce(null)
    await receive({ edited_message: { text: "来收米", edit_date: nowSeconds() } })
    expect(lastMute()).toBe("2h")
    expect(open).toMatchObject({ cardMessageId: 60, attempts: 2, firstAttemptAt: 1000, suspicion: "medium" })

    vi.mocked(campaignSpamReputation.inspectAndRecord).mockResolvedValueOnce({
      ...EMPTY_CAMPAIGN_REPUTATION,
      freshUser: true,
    })
    tgLogger.actionRequired.mockResolvedValueOnce(null)
    await receive({ message: { text: "来收米" } })
    expect(lastMute()).toBe("2d")
    // The delivered card stays the current one, in Telegram and in the dashboard.
    expect(open).toMatchObject({ cardMessageId: 60, attempts: 3, firstAttemptAt: 1000, suspicion: "high" })
    expect(mutations.markCurrentReview).not.toHaveBeenCalled()
    expect(moderationItems.open).not.toHaveBeenCalled()

    // A milder message does not shorten the mute.
    await receive({ message: { text: "来收米" } })
    expect(lastMute()).toBe("2d")
    expect(lastCard()).toContain("High suspicion")
    expect(lastCard()).toContain("Attempt 4")
    expect(moderationItems.open.mock.calls[0]?.[0].review).toMatchObject({ suspicion: "high", attempts: 4 })
    expect(tgLogger.supersedeActionRequired).toHaveBeenCalledExactlyOnceWith(60, 71)
  })

  it("treats the first message after a reviewed join as a first attempt and retires the join card", async () => {
    mutations.openReview.mockResolvedValue({ cardMessageId: 60, attempts: 0, firstAttemptAt: 1000 })
    await receive({ message: { text: "来收米" } })

    expect(vi.mocked(Moderation.mute).mock.calls[0][3]?.raw).toBe("15m")
    expect(lastCard()).not.toContain("Attempt")
    expect(mutations.markCurrentReview).toHaveBeenCalledWith(
      chat.id,
      expect.any(String),
      expect.objectContaining({ attempts: 1, suspicion: "medium" })
    )
    expect(tgLogger.supersedeActionRequired).toHaveBeenCalledWith(60, 71)
  })

  it.each([
    { messagesDeleted: true, discarded: 0 },
    { messagesDeleted: false, discarded: 1 },
  ])("discards the evidence only while the original exists: $messagesDeleted", async ({
    messagesDeleted,
    discarded,
  }) => {
    vi.mocked(Moderation.mute).mockResolvedValueOnce(
      err({ code: "PERFORM_ERROR", fmtError: "", strError: "", messagesDeleted })
    )
    await receive({ message: { text: "来收米" } })
    expect(tgLogger.actionRequired).not.toHaveBeenCalled()
    expect(tgLogger.discardEvidence).toHaveBeenCalledTimes(discarded)

    tgLogger.discardEvidence.mockClear()
    vi.mocked(Moderation.mute).mockResolvedValueOnce(ok({ messagesDeleted, kept: [] }))
    tgLogger.actionRequired.mockResolvedValueOnce(null)
    await receive({ message: { text: "来收米" } })
    expect(tgLogger.actionRequired).toHaveBeenCalledOnce()
    expect(tgLogger.discardEvidence).toHaveBeenCalledTimes(discarded)
  })

  it("catches a new member who edits a greeting into an advertisement", async () => {
    vi.mocked(campaignSpamReputation.inspectAndRecord).mockResolvedValue({
      ...EMPTY_CAMPAIGN_REPUTATION,
      freshUser: true,
    })
    storedMessage.mockResolvedValue({ message: "Buonasera" })
    const text = "Guadagna 500 euro al giorno, scrivi a @x_money"
    const entities = [{ type: "mention", offset: text.indexOf("@"), length: 8 }]
    await receive({ edited_message: { text, entities, date: nowSeconds() - 180, edit_date: nowSeconds() } })

    expect(lastCard()).toContain("Edited 3 minutes after posting")
    expect(lastCard()).toContain("Buonasera")
    expect(lastCard()).toContain(text)
  })

  it("asks for a manual deletion whenever Telegram did not confirm it", async () => {
    vi.mocked(Moderation.mute).mockResolvedValue(ok({ messagesDeleted: false, kept: [] }))
    await receive({ message: { text: "来收米 @some_handle" } })
    expect(lastCard()).toContain("delete it by hand")
    expect(lastCard()).not.toContain("the message is deleted")
  })

  it("does not take emoji that were already there for an edit", async () => {
    const wall = "🔤".repeat(20)
    const entities = Array.from({ length: 20 }, (_, index) => ({
      type: "custom_emoji",
      offset: index * 2,
      length: 2,
      custom_emoji_id: "1",
    }))
    storedMessage.mockResolvedValue({ message: `${wall} ciao` })
    await receive({ edited_message: { text: `${wall} ciaoo`, entities, edit_date: nowSeconds() } })
    expect(storedMessage).toHaveBeenCalled()
    expect(calls).toEqual([])

    storedMessage.mockResolvedValue({ message: "ciao" })
    await receive({ edited_message: { text: wall, entities, edit_date: nowSeconds() } })
    expect(calls).toContain("mute")
  })

  it("looks up the original only for edits that could matter", async () => {
    await receive({ edited_message: { text: "ciao a tutti", edit_date: nowSeconds() } })
    expect(storedMessage).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it("quarantines a new member only after repeated instant replies", async () => {
    vi.mocked(campaignSpamReputation.pendingState).mockResolvedValue("first_post")
    const date = nowSeconds()
    const reply_to_message = { message_id: 4, date: date - 1, chat, from: { ...user, id: 43 } } as Message
    const message = { text: "Ciao, scrivimi in privato per tutti i dettagli", date, reply_to_message }

    vi.mocked(campaignSpamReputation.recordInstantReply).mockResolvedValue(1)
    await receive({ message })
    expect(tgLogger.actionRequired).not.toHaveBeenCalled()

    vi.mocked(campaignSpamReputation.recordInstantReply).mockResolvedValue(2)
    await receive({ message })
    expect(lastCard()).toContain("automatic reply")
  })

  it("does not teach the network an ordinary phrase sent by a banned account", async () => {
    vi.mocked(campaignSpamReputation.inspectAndRecord).mockResolvedValue({
      ...EMPTY_CAMPAIGN_REPUTATION,
      deniedUser: true,
    })
    await receive({ message: { text: "ciao" } })
    expect(mutations.recordConfirmed).not.toHaveBeenCalled()
    expect(mutations.recordDeniedActor).toHaveBeenCalledOnce()

    await receive({ message: { text: "想淦演员快点联系 @some_handle" } })
    expect(mutations.recordConfirmed).toHaveBeenCalledOnce()
  })
})
