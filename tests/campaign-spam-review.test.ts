import { beforeEach, describe, expect, it, vi } from "vitest"

type Button = { id: string; cb: (press: { data: string; ctx: unknown }) => Promise<{ feedback?: string } | null> }

const mocks = vi.hoisted(() => ({
  buttons: [] as Button[],
  reputation: {
    claimReviewOperation: vi.fn(async () => ({ status: "claimed", token: "token" })),
    assertReviewOperation: vi.fn(async () => {}),
    releaseReviewOperation: vi.fn(async () => {}),
    runActorOperation: vi.fn(),
    releaseConfirmedIfCurrent: vi.fn(),
  },
}))

vi.mock("@/env", () => ({ env: { BOT_TOKEN: "test-token-for-campaign-fingerprints-123456" } }))
vi.mock("@/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock("@/access", () => ({ authorizeAction: async () => ({ allowed: true }), PERMISSION: {} }))
vi.mock("@/modules", () => ({ modules: { get: vi.fn() } }))
vi.mock("@/modules/moderation", () => ({ Moderation: {}, moderatorFor: () => ({}) }))
vi.mock("@/lib/menu", () => ({
  MenuGenerator: {
    getInstance: () => ({
      create: (_id: string, _target: unknown, rows: Button[][]) => {
        mocks.buttons.push(...rows.flat())
      },
    }),
  },
}))
vi.mock("@/middlewares/campaign-spam/service", () => ({ campaignSpamReputation: mocks.reputation }))

import { logger } from "@/logger"
import { CampaignActorOperationBusyError } from "@/middlewares/campaign-spam/reputation"
import "@/middlewares/campaign-spam/review"
import { createCampaignSpamReview, sealCampaignSpamReview } from "@/middlewares/campaign-spam/review-payload"
import { campaignSpamConfig } from "@/middlewares/campaign-spam/runtime-config"

const data = sealCampaignSpamReview(
  createCampaignSpamReview({
    source: "message",
    target: { id: 42, is_bot: false, first_name: "Member" },
    chat: { id: -1001, type: "supergroup", title: "Group" },
    reasons: ["campaign_lure"],
  }),
  campaignSpamConfig.fingerprintSecret
)
const press = (id: string) => mocks.buttons.find((button) => button.id === id)?.cb({ data, ctx: { from: { id: 9 } } })

beforeEach(() => vi.clearAllMocks())

describe.each(["confirm", "release"])("the %s button", (id) => {
  const failWith = (error: Error) => {
    mocks.reputation.runActorOperation.mockRejectedValue(error)
    mocks.reputation.releaseConfirmedIfCurrent.mockRejectedValue(error)
  }

  it("asks to try again when the account is busy, and stays usable", async () => {
    failWith(new CampaignActorOperationBusyError())
    const result = await press(id)
    expect(result).toEqual({ feedback: expect.stringContaining("try again in a few seconds") })
    expect(mocks.reputation.releaseReviewOperation).toHaveBeenCalledOnce()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it("reports any other failure", async () => {
    failWith(new Error("Redis unavailable"))
    expect(await press(id)).toEqual({ feedback: expect.stringContaining("temporarily unavailable") })
    expect(logger.error).toHaveBeenCalledOnce()
  })
})
