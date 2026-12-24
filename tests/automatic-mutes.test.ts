import { Point } from "@influxdata/influxdb-client"
import { Api, Context as GrammyContext, GrammyError, HttpError } from "grammy"
import type { Chat, ChatPermissions, Message, Update, User } from "grammy/types"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CampaignOpenReview, CampaignPendingState } from "@/middlewares/campaign-spam/reputation"
import type { ModerationAction } from "@/modules/moderation/types"
import type { TelemetryContextFlavor } from "@/modules/telemetry"
import type { Context } from "@/utils/types"

const SEND_PERMISSIONS = [
  "can_send_messages",
  "can_send_audios",
  "can_send_documents",
  "can_send_photos",
  "can_send_videos",
  "can_send_video_notes",
  "can_send_voice_notes",
  "can_send_polls",
  "can_send_other_messages",
  "can_add_web_page_previews",
] as const

type Status = { status: string; until_date?: number } & Partial<Record<(typeof SEND_PERMISSIONS)[number], boolean>>

/** A Telegram that, like the real one, keeps only the last restriction set for an account in a chat. */
const telegram = vi.hoisted(() => {
  const statuses = new Map<number, Status>()
  return {
    statuses,
    getChatMember: vi.fn(),
    getChat: vi.fn(),
    restrictChatMember: vi.fn(
      async (chatId: number, _userId: number, permissions: ChatPermissions, other?: { until_date?: number }) => {
        await new Promise((resolve) => setTimeout(resolve, 1))
        const isLifted = permissions.can_send_messages
        const seconds = (other?.until_date ?? 0) - Date.now() / 1000
        const until_date = seconds < 30 || seconds > 366 * 86_400 ? 0 : other?.until_date
        statuses.set(chatId, isLifted ? { status: "member" } : { status: "restricted", ...permissions, until_date })
        return true as const
      }
    ),
    deleteMessage: vi.fn(async () => true as const),
    deleteMessages: vi.fn(async () => true as const),
  }
})
const backend = vi.hoisted(() => ({ tg: { access: { resolve: { query: async () => ({}) } } } }))
const mocks = vi.hoisted(() => ({
  moderationAction: vi.fn(async (_action: ModerationAction) => ""),
  record: vi.fn(async (_entry: { type: string; until: Date | null }) => {}),
  preDelete: vi.fn(async (messages: Message[], _reason: string) => ({ count: messages.length, logMessageIds: [] })),
  openItem: vi.fn(async (_item: { review?: { mutedUntil: Date | null; reasons: string[] } }) => {}),
  ephemeral: vi.fn(async (_ctx: unknown, _text: string) => null),
  lRange: vi.fn(async (): Promise<string[]> => []),
  pendingState: vi.fn(async (): Promise<CampaignPendingState | null> => null),
  openReview: vi.fn(async (): Promise<CampaignOpenReview | null> => null),
  actionRequired: vi.fn(async (_card: { text: string }) => 71),
  discardEvidence: vi.fn(async () => {}),
}))

vi.mock("@/env", () => ({ env: { BOT_TOKEN: "test-token-for-campaign-fingerprints-123456" } }))
vi.mock("@/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock("@/backend", () => ({ serviceBackend: backend, backendFor: () => backend }))
vi.mock("@/redis", () => ({
  redis: { eval: async () => 3, rPush: async () => 3, expire: vi.fn(), lRange: mocks.lRange },
}))
vi.mock("@/modules", () => ({
  modules: {
    get: () => ({
      ...mocks,
      open: mocks.openItem,
      grants: vi.fn(),
      preserveEvidence: async () => 70,
      supersedeActionRequired: async () => {},
    }),
    shared: { api: telegram, botInfo: { id: 7, is_bot: true, first_name: "Bot" } },
  },
}))
vi.mock("@/modules/telemetry", async () => import("@/modules/telemetry/middleware"))
vi.mock("@/middlewares/message-user-storage", () => ({
  MessageUserStorage: { getInstance: () => ({ get: async () => ({ timestamp: new Date() }) }) },
}))
vi.mock("@/utils/messages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/messages")>()),
  ephemeral: mocks.ephemeral,
}))
vi.mock("@/middlewares/campaign-spam/review", () => ({ campaignSpamReviewKeyboard: vi.fn() }))
vi.mock("@/middlewares/campaign-spam/service", async () => {
  const { EMPTY_CAMPAIGN_REPUTATION } = await import("@/middlewares/campaign-spam/classifier")
  const mutations = {
    assertOwned: async () => {},
    isDenied: async () => false,
    openReview: mocks.openReview,
    markCurrentReview: async () => {},
    releasedAt: async () => null,
  }
  return {
    campaignSpamReputation: {
      inspectAndRecord: async () => EMPTY_CAMPAIGN_REPUTATION,
      pendingState: mocks.pendingState,
      runActorOperation: async (_actor: unknown, operation: (m: typeof mutations) => unknown) => operation(mutations),
    },
  }
})

import ssdeep from "ssdeep.js"
import { logger } from "@/logger"
import { AutoModerationStack } from "@/middlewares/auto-moderation-stack"
import { CampaignSpamGuard } from "@/middlewares/campaign-spam"
import { checkUsername } from "@/middlewares/check-username"
import { automaticModerator, Moderation } from "@/modules/moderation"
import { muteAutomatically } from "@/modules/moderation/restriction"
import { duration } from "@/utils/duration"
import { fmtDate } from "@/utils/format"

const MINUTE = 60
const DAY = 86_400
const now = () => Math.floor(Date.now() / 1000)
const chat = { id: -1001, type: "supergroup" as const, title: "Group" }
const OTHER_CHAT = -1002
const target: User = { id: 42, is_bot: false, first_name: "Member" }

const permissions = (allowed: boolean) => Object.fromEntries(SEND_PERMISSIONS.map((name) => [name, allowed]))
const muted = (until_date: number): Status => ({ status: "restricted", ...permissions(false), until_date })
const textOnly = (until_date: number): Status => ({ ...muted(until_date), can_send_messages: true })
const noPolls = (until_date: number): Status => ({ ...muted(until_date), ...permissions(true), can_send_polls: false })
const photosOnly = (until_date: number): Status => ({ ...muted(until_date), can_send_photos: true })
const inForce = (chatId = chat.id) => telegram.statuses.get(chatId)

type Permission = (typeof SEND_PERMISSIONS)[number]
/** Denies these permissions to everyone in the group. */
const denyToAll = (...denied: Permission[]) =>
  telegram.getChat.mockResolvedValue({
    permissions: { ...permissions(true), ...Object.fromEntries(denied.map((name) => [name, false])) },
  })
/** Denies everything but these permissions to everyone in the group. */
const allowToAll = (...allowed: Permission[]) =>
  denyToAll(...SEND_PERMISSIONS.filter((name) => !allowed.includes(name)))

function context(text: string, from: User) {
  const entities = text.startsWith("https://") ? [{ type: "url" as const, offset: 0, length: text.length }] : []
  const message = { message_id: 10, date: now(), chat, from, text, entities }
  const api = Object.assign(new Api("test"), telegram)
  const me = { id: 7, is_bot: true, first_name: "Bot", username: "test_bot" }
  const ctx = new GrammyContext({ update_id: 1, message } as Update, api, me as never)
  return Object.assign(ctx, {
    point: new Point("test"),
    stackTimes: {},
    backend,
  }) as unknown as TelemetryContextFlavor<Context>
}

const LONG_TEXT = "Vendo appunti di analisi matematica, fisica tecnica e chimica generale in ottimo stato. ".repeat(3)

/** Everything the bot mutes for on its own, through the middleware that does it. */
const AUTOMATIC_MUTES: { name: string; seconds: number; send: () => Promise<unknown> }[] = [
  {
    name: "missing username",
    seconds: MINUTE,
    send: async () => checkUsername(context("ciao", target) as never, async () => {}),
  },
  {
    name: "link",
    seconds: MINUTE,
    send: async () =>
      new AutoModerationStack().middleware()(
        context("https://facebook.com/page", { ...target, username: "m" }),
        async () => {}
      ),
  },
  {
    name: "multichat",
    seconds: 5 * MINUTE,
    send: async () => {
      mocks.lRange.mockResolvedValue([`${ssdeep.digest(LONG_TEXT)}|${OTHER_CHAT}|3`])
      await new AutoModerationStack().middleware()(context(LONG_TEXT, { ...target, username: "m" }), async () => {})
    },
  },
  {
    name: "campaign spam",
    seconds: 15 * MINUTE,
    send: async () =>
      new CampaignSpamGuard().middleware()(context("来收米", { ...target, username: "m" }), async () => {}),
  },
]
const [USERNAME, LINK, MULTICHAT, CAMPAIGN] = AUTOMATIC_MUTES as [
  (typeof AUTOMATIC_MUTES)[0],
  (typeof AUTOMATIC_MUTES)[0],
  (typeof AUTOMATIC_MUTES)[0],
  (typeof AUTOMATIC_MUTES)[0],
]

const deleted = () => telegram.deleteMessage.mock.calls.length + telegram.deleteMessages.mock.calls.length
const expectMutedFor = (seconds: number, status = inForce()) => {
  expect(status).toMatchObject({ status: "restricted", can_send_messages: false, can_send_photos: false })
  expect(Math.abs((status?.until_date ?? 0) - now() - seconds)).toBeLessThanOrEqual(2)
}
const unreadable = async () => {
  throw new HttpError("failed", new Error("network"))
}
const refused = async () => {
  throw new GrammyError("failed", { ok: false, error_code: 400, description: "Bad Request" }, "getChatMember", {})
}
const read = async (chatId: number) => telegram.statuses.get(chatId) ?? { status: "member" }

beforeEach(() => {
  vi.clearAllMocks()
  telegram.statuses.clear()
  telegram.getChatMember.mockImplementation(read)
  denyToAll()
  mocks.pendingState.mockResolvedValue(null)
  mocks.openReview.mockResolvedValue(null)
})

describe.each(AUTOMATIC_MUTES)("automatic mute: $name", ({ name, seconds, send }) => {
  it.each([
    { found: "nothing", status: () => undefined },
    { found: "a shorter mute", status: () => muted(now() + 40) },
    { found: "a shorter text-only limit", status: () => textOnly(now() + 40) },
    { found: "a mute that has ended", status: () => muted(now() - 10) },
    {
      found: "what an unmute leaves",
      status: (): Status => ({ status: "restricted", ...permissions(true), until_date: 0 }),
    },
  ])("mutes when it finds $found", async ({ status }) => {
    const before = status()
    if (before) telegram.statuses.set(chat.id, before)
    await send()
    expectMutedFor(seconds)
    expect(deleted()).toBe(seconds === 5 * MINUTE ? 2 : 1)
  })

  it.each([
    { found: "a longer mute", status: () => muted(now() + 7 * DAY) },
    { found: "a permanent mute", status: () => muted(0) },
    { found: "a longer mute of an account that left", status: () => ({ ...muted(now() + DAY), is_member: false }) },
    { found: "a ban", status: (): Status => ({ status: "kicked", until_date: 0 }) },
  ])("keeps $found and still deletes the message", async ({ status }) => {
    const before = status()
    telegram.statuses.set(chat.id, before)
    await send()
    expect(inForce()).toEqual(before)
    expect(telegram.restrictChatMember.mock.calls.filter(([chatId]) => chatId === chat.id)).toEqual([])
    expect(deleted()).toBe(seconds === 5 * MINUTE ? 2 : 1)
    expect(mocks.record).not.toHaveBeenCalled()
  })

  it.each([
    { inForceNow: "nothing", status: (): Status => ({ status: "member" }), fail: unreadable },
    { inForceNow: "a longer mute", status: () => muted(now() + 7 * DAY), fail: unreadable },
    { inForceNow: "a longer mute, Telegram refuses", status: () => muted(now() + 7 * DAY), fail: refused },
    { inForceNow: "a ban", status: (): Status => ({ status: "kicked", until_date: 0 }), fail: unreadable },
  ])("changes nothing when the restriction cannot be read, and still deletes the message ($inForceNow)", async ({
    status,
    fail,
  }) => {
    const before = status()
    telegram.statuses.set(chat.id, before)
    telegram.getChatMember.mockImplementation(async (chatId) => (chatId === chat.id ? fail() : read(chatId)))
    // The campaign guard checks nothing when it cannot tell who the author is.
    if (name === "campaign spam") telegram.getChatMember.mockImplementationOnce(read)
    await send()

    expect(inForce()).toEqual(before)
    expect(deleted()).toBe(seconds === 5 * MINUTE ? 2 : 1)
    expect(mocks.record).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(Error), chatId: chat.id }),
      expect.stringMatching(/mute not applied|cannot restrict/)
    )
    for (const [, notice] of mocks.ephemeral.mock.calls) expect(String(notice)).not.toMatch(/already muted|try again/i)
  })

  it("keeps a ban set while the message was being handled, even if it cannot be read", async () => {
    const ban: Status = { status: "kicked", until_date: 0 }
    telegram.getChatMember.mockImplementation(async (chatId: number) => {
      if (name !== "missing username" && deleted() === 0) return read(chatId)
      telegram.statuses.set(chat.id, ban)
      return unreadable()
    })
    await send()
    expect(inForce()).toEqual(ban)
    expect(telegram.restrictChatMember).not.toHaveBeenCalled()
  })

  it("does not count what the group denies to everyone as a limit", async () => {
    denyToAll("can_send_polls")
    // What an unmute by a client that saves the group's own limits leaves.
    telegram.statuses.set(chat.id, noPolls(0))
    await send()
    expectMutedFor(seconds)
    expect(mocks.moderationAction.mock.calls.flatMap(([action]) => action.kept)).toEqual([])
  })
})

describe("a longer limit that lets the account write text", () => {
  it.each([USERNAME, LINK, MULTICHAT])("stays after an automatic mute: $name", async ({ send }) => {
    for (const until of [0, now() + DAY]) {
      telegram.statuses.set(chat.id, textOnly(until))
      await send()
      expect(inForce()).toEqual(textOnly(until))
    }
  })

  it.each([USERNAME, LINK, MULTICHAT])("stays when it takes away more than the group does: $name", async ({ send }) => {
    denyToAll("can_send_polls")
    telegram.statuses.set(chat.id, textOnly(0))
    await send()
    expect(inForce()).toEqual(textOnly(0))
  })

  it("counts every missing permission when those of the group cannot be read", async () => {
    telegram.getChat.mockImplementation(unreadable)
    telegram.statuses.set(chat.id, noPolls(0))
    await USERNAME.send()
    expect(inForce()).toEqual(noPolls(0))
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: chat.id }),
      expect.stringContaining("cannot read what a group denies to everyone")
    )
  })

  it("keeps a longer member limit while the group is closed to everyone", async () => {
    allowToAll()
    telegram.statuses.set(chat.id, textOnly(0))
    await MULTICHAT.send()

    expect(inForce()).toEqual(textOnly(0))
    expect(mocks.moderationAction.mock.calls[0]?.[0].kept).toContainEqual({
      chatId: chat.id,
      kind: "limit",
      until: null,
    })
  })

  it("is compared with what the group denies at that moment", async () => {
    telegram.statuses.set(chat.id, noPolls(0))
    await USERNAME.send()
    expect(inForce()).toEqual(noPolls(0))
    denyToAll("can_send_polls")
    await USERNAME.send()
    expectMutedFor(USERNAME.seconds)
  })

  it("is a mute when nothing that the group allows is left", async () => {
    allowToAll("can_send_messages")
    const until = now() + DAY
    telegram.statuses.set(chat.id, photosOnly(until))
    await LINK.send()
    expect(inForce()).toEqual(photosOnly(until))
    expect(mocks.moderationAction.mock.calls[0]?.[0].kept).toMatchObject([{ kind: "mute" }])
  })

  it("asks for the permissions of the group only when they matter", async () => {
    for (const status of [undefined, muted(0), { status: "kicked" }, { ...muted(0), ...permissions(true) }]) {
      telegram.statuses.clear()
      if (status) telegram.statuses.set(chat.id, status)
      await USERNAME.send()
    }
    expect(telegram.getChat).not.toHaveBeenCalled()
    telegram.statuses.set(chat.id, textOnly(0))
    await USERNAME.send()
    expect(telegram.getChat).toHaveBeenCalledOnce()
  })
})

describe("a campaign mute over a limit that lets the account write text", () => {
  const REVIEW_DAYS = 365
  const card = () => mocks.actionRequired.mock.calls.at(-1)?.[0].text
  const review = () => mocks.openItem.mock.calls.at(-1)?.[0].review

  it.each([
    { limit: "text only", status: textOnly },
    { limit: "no polls", status: noPolls },
    { limit: "photos only", status: photosOnly },
  ])("lasts until the end of a longer one and reports it ($limit)", async ({ status }) => {
    const until = now() + 7 * DAY
    telegram.statuses.set(chat.id, status(until))
    await CAMPAIGN.send()

    expect(inForce()).toMatchObject({ can_send_messages: false, can_send_photos: false, until_date: until })
    const end = new Date(until * 1000)
    expect(card()).toContain(`the account is muted until ${fmtDate(end)}`)
    expect(review()?.mutedUntil).toEqual(end)
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "mute", until: end }))
    expect(mocks.moderationAction.mock.calls[0]?.[0]).toMatchObject({ kept: [], duration: { timestamp_s: until } })
  })

  it.each([
    { limit: "text only", status: textOnly },
    { limit: "no polls", status: noPolls },
  ])("never ends when the limit is permanent, and says so ($limit)", async ({ status }) => {
    telegram.statuses.set(chat.id, status(0))
    // Even with the marker of a hold: a hold always ends.
    mocks.pendingState.mockResolvedValue("supervised")
    await CAMPAIGN.send()

    expect(inForce()).toMatchObject({ can_send_messages: false, until_date: 0 })
    expect(card()).toContain("the account is muted with no end date")
    expect(review()).toMatchObject({ mutedUntil: null })
    expect(review()?.reasons).toContain("The account is muted with no end date")
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "mute", until: null }))
    expect(mocks.moderationAction.mock.calls[0]?.[0]).toMatchObject({ kept: [], duration: undefined })
  })

  it("follows the level when the limit ends sooner", async () => {
    telegram.statuses.set(chat.id, textOnly(now() + 5 * MINUTE))
    await CAMPAIGN.send()
    expectMutedFor(CAMPAIGN.seconds)
  })

  it("follows the level when a partial limit cannot be confirmed against group permissions", async () => {
    denyToAll("can_send_polls")
    telegram.getChat.mockImplementationOnce(unreadable)
    telegram.statuses.set(chat.id, noPolls(0))
    await CAMPAIGN.send()

    expectMutedFor(CAMPAIGN.seconds)
    expect(Math.floor((review()?.mutedUntil?.getTime() ?? 0) / 1000)).toEqual(inForce()?.until_date)
  })

  it.each([
    { marker: "supervised" as const, days: REVIEW_DAYS },
    { marker: "supervised" as const, days: 100 },
    { marker: "first_post" as const, days: 7 },
  ])("follows the level over the guard's own hold ($marker, $days days left)", async ({ marker, days }) => {
    mocks.pendingState.mockResolvedValue(marker)
    telegram.statuses.set(chat.id, textOnly(now() + days * DAY))
    await CAMPAIGN.send()
    // Both markers belong to accounts still to be checked, which are rated high.
    expectMutedFor(6 * 60 * MINUTE)
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "mute" }))
  })

  it.each([
    { found: "no marker", marker: null, status: textOnly, days: 100 },
    { found: "the marker of an ordinary member", marker: "unrestricted" as const, status: textOnly, days: 7 },
    { found: "an end after the first-post hold", marker: "first_post" as const, status: textOnly, days: 30 },
    { found: "other permissions", marker: "supervised" as const, status: noPolls, days: 100 },
  ])("takes the limit for a person's with $found", async ({ marker, status, days }) => {
    mocks.pendingState.mockResolvedValue(marker)
    telegram.statuses.set(chat.id, status(now() + days * DAY))
    await CAMPAIGN.send()
    expectMutedFor(days * DAY)
  })

  it.each([
    { allows: "everything but polls", group: () => denyToAll("can_send_polls") },
    { allows: "only text", group: () => allowToAll("can_send_messages") },
    { allows: "only photos", group: () => allowToAll("can_send_photos") },
  ])("follows the level over the guard's own hold in a group that allows $allows", async ({ group }) => {
    group()
    mocks.pendingState.mockResolvedValue("supervised")
    telegram.statuses.set(chat.id, textOnly(now() + 100 * DAY))
    await CAMPAIGN.send()
    expectMutedFor(6 * 60 * MINUTE)
  })

  it("lasts until the end of a limit that takes away more than the group does", async () => {
    denyToAll("can_send_polls")
    telegram.statuses.set(chat.id, textOnly(now() + 100 * DAY))
    await CAMPAIGN.send()
    expectMutedFor(100 * DAY)
  })

  it("stays within what Telegram accepts for the longest temporary limit", async () => {
    const until = now() + 366 * DAY - 1
    telegram.statuses.set(chat.id, textOnly(until))
    await CAMPAIGN.send()
    expect(inForce()).toMatchObject({ can_send_messages: false, until_date: until })
  })

  it("is not shortened by a repeated offence or another automatic mute", async () => {
    const until = now() + 7 * DAY
    telegram.statuses.set(chat.id, textOnly(until))
    await CAMPAIGN.send()
    mocks.openReview.mockResolvedValue({ cardMessageId: 71, attempts: 1, firstAttemptAt: Date.now() })
    await CAMPAIGN.send()
    await LINK.send()

    expect(inForce()).toMatchObject({ can_send_messages: false, until_date: until })
    expect(telegram.restrictChatMember).toHaveBeenCalledOnce()
    expect(review()).toMatchObject({ attempts: 2, mutedUntil: new Date(until * 1000) })
  })

  it("is lifted by a person together with the limit it replaced", async () => {
    telegram.statuses.set(chat.id, textOnly(0))
    await CAMPAIGN.send()
    const moderator = { user: { id: 1, is_bot: false, first_name: "Mod" }, basis: "idp_permission" as const }
    expect((await Moderation.unmute(target, chat as Chat, moderator)).isOk()).toBe(true)
    expect(inForce()?.status).toBe("member")
  })
})

describe("what is reported when a restriction stays", () => {
  const until = now() + 7 * DAY
  const kept = { chatId: chat.id, kind: "mute", until: new Date(until * 1000) }

  /** Someone restricts the account after the bot started handling its message. */
  const setWhileHandling = (status: Status) =>
    telegram.getChatMember.mockImplementation(async (chatId: number) => {
      if (telegram.deleteMessages.mock.calls.length > 0) telegram.statuses.set(chat.id, status)
      return read(chatId)
    })

  it("tells the log and leaves no new mute in the audit", async () => {
    telegram.statuses.set(chat.id, muted(until))
    await LINK.send()
    expect(mocks.moderationAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kept: [kept] }))
    expect(mocks.record).not.toHaveBeenCalled()
    // The reason is written before the outcome is known.
    expect(mocks.preDelete.mock.calls[0]?.[1]).toBe("Shared link not allowed")
  })

  it("records the mute when it is applied", async () => {
    await LINK.send()
    expect(mocks.moderationAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kept: [] }))
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "mute" }))
  })

  it("mutes in the other chats of a multichat check", async () => {
    telegram.statuses.set(chat.id, muted(until))
    await MULTICHAT.send()
    expectMutedFor(MULTICHAT.seconds, inForce(OTHER_CHAT))
    expect(mocks.moderationAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kept: [kept] }))
  })

  it.each([
    { ...USERNAME, wait: "in 60 seconds" },
    { ...MULTICHAT, wait: "in 5 minutes" },
  ])("tells the account when it can write again: $name", async ({ send, wait }) => {
    const notice = () => String(mocks.ephemeral.mock.calls.at(-1)?.[1])
    await send()
    expect(notice()).toContain(wait)

    telegram.statuses.set(chat.id, muted(until))
    await send()
    expect(notice()).toContain("You were already muted in this group until")
    expect(notice()).not.toContain(wait)

    for (const limit of [textOnly(until), photosOnly(until)]) {
      telegram.statuses.set(chat.id, limit)
      await send()
      expect(notice()).not.toContain("already muted")
      expect(notice()).not.toContain(wait)
      expect(notice()).not.toContain("undefined")
    }
  })

  it("does not call a limit a mute while the account can still send something", async () => {
    telegram.statuses.set(chat.id, photosOnly(until))
    await LINK.send()
    expect(mocks.moderationAction.mock.calls[0]?.[0].kept).toMatchObject([{ kind: "limit" }])
  })

  it("mutes where it can when the restriction in one chat of a multichat check cannot be read", async () => {
    const ban: Status = { status: "kicked", until_date: 0 }
    telegram.statuses.set(chat.id, ban)
    telegram.getChatMember.mockImplementation(async (chatId) => (chatId === chat.id ? unreadable() : read(chatId)))
    await MULTICHAT.send()
    expect(inForce()).toEqual(ban)
    expectMutedFor(MULTICHAT.seconds, inForce(OTHER_CHAT))
    expect(logger.error).toHaveBeenCalledOnce()
    expect(mocks.ephemeral).not.toHaveBeenCalled()
  })

  it("keeps the copy of a suspicious message when the restriction cannot be read, without a card", async () => {
    telegram.getChatMember.mockImplementationOnce(read).mockImplementation(unreadable)
    await CAMPAIGN.send()
    expect(deleted()).toBe(1)
    expect(mocks.discardEvidence).not.toHaveBeenCalled()
    expect(mocks.actionRequired).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ actorId: target.id, chatId: chat.id }),
      "[CampaignSpam] Quarantine failed"
    )
  })

  it("shows on the review the end of a mute set while the message was being handled", async () => {
    setWhileHandling(muted(until))
    await CAMPAIGN.send()
    expect(inForce()).toEqual(muted(until))
    expect(mocks.openItem.mock.calls[0]?.[0].review?.mutedUntil).toEqual(kept.until)
  })

  it.each([
    { limit: "text only", status: textOnly },
    { limit: "no polls", status: noPolls },
  ])("mutes until the end of a longer limit set while the message was being handled ($limit)", async ({ status }) => {
    setWhileHandling(status(until))
    await CAMPAIGN.send()
    expect(inForce()).toMatchObject({ can_send_messages: false, can_send_photos: false, until_date: until })
    expect(mocks.actionRequired.mock.calls[0]?.[0].text).toContain(`the account is muted until ${fmtDate(kept.until)}`)
    expect(mocks.openItem.mock.calls[0]?.[0].review?.mutedUntil).toEqual(kept.until)
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ until: kept.until }))
    expect(mocks.moderationAction.mock.calls[0]?.[0]).toMatchObject({ kept: [], duration: { timestamp_s: until } })
  })
})

describe("Telegram calls and timing", () => {
  it("restricts once for a burst of messages", async () => {
    for (let index = 0; index < 5; index++) await USERNAME.send()
    expect(telegram.restrictChatMember).toHaveBeenCalledOnce()
    expect(telegram.getChatMember).toHaveBeenCalledTimes(5)
    expect(telegram.deleteMessage).toHaveBeenCalledTimes(5)
  })

  it("reads the member no more than before for a mute through Moderation", async () => {
    await LINK.send()
    // The trust check, the check on the target, and the one before the mute.
    expect(telegram.getChatMember).toHaveBeenCalledTimes(3)
    expect(telegram.restrictChatMember).toHaveBeenCalledOnce()
  })

  it("never lets a short mute reach Telegram too late, which would make it permanent", async () => {
    await muteAutomatically(telegram as never, chat.id, target.id, now() + 5)
    expectMutedFor(MINUTE)
  })

  it("reports a mute that Telegram refuses as failed", async () => {
    telegram.restrictChatMember.mockRejectedValueOnce(new Error("not enough rights"))
    const bot: User = { id: 7, is_bot: true, first_name: "Bot" }
    const result = await Moderation.mute(target, chat as Chat, automaticModerator(bot), null)
    expect(result._unsafeUnwrapErr().code).toBe("PERFORM_ERROR")
  })
})

describe("what a person decides", () => {
  const user: User = { id: 1, is_bot: false, first_name: "Mod" }
  const byPerson = [
    { basis: "idp_permission" as const, status: () => muted(0) },
    { basis: "idp_permission" as const, status: () => muted(now() + 7 * DAY) },
    { basis: "telegram_chat_admin" as const, status: () => muted(0) },
    { basis: "telegram_chat_admin" as const, status: () => textOnly(0) },
  ]

  it.each(byPerson)("shortens a longer restriction with a temporary mute ($basis)", async ({ basis, status }) => {
    telegram.statuses.set(chat.id, status())
    const result = await Moderation.mute(target, chat as Chat, { user, basis }, duration.zod.parse("10m"))
    expect(result.isOk()).toBe(true)
    expectMutedFor(10 * MINUTE)
    expect(mocks.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "mute", basis }))
  })

  it.each(byPerson)("lifts any restriction with an unmute ($basis)", async ({ basis, status }) => {
    telegram.statuses.set(chat.id, status())
    expect((await Moderation.unmute(target, chat as Chat, { user, basis })).isOk()).toBe(true)
    expect(inForce()?.status).toBe("member")
  })

  it("stands when an automatic mute runs at the same moment", async () => {
    const mute = Moderation.mute(target, chat as Chat, { user, basis: "idp_permission" }, null)
    await Promise.all([mute, USERNAME.send(), LINK.send()])
    expect(inForce()).toMatchObject({ status: "restricted", until_date: 0 })
  })
})
