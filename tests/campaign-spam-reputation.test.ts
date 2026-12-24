import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CampaignSpamConfig } from "@/middlewares/campaign-spam/config"
import {
  CAMPAIGN_REPUTATION_KEY_PREFIX,
  CAMPAIGN_REVIEW_RETENTION_SECONDS,
  CampaignReputation,
  shouldAutoReleasePendingMember,
} from "@/middlewares/campaign-spam/reputation"
import { CAMPAIGN_TEST_SECRET, campaignTestFingerprint } from "./fixtures/campaign-spam"
import { MemoryRedis } from "./fixtures/memory-redis"

const {
  buttonDomain: buttonDomainFingerprint,
  extractSignals: extractCampaignSignals,
  handle: handleFingerprint,
} = campaignTestFingerprint

const config: CampaignSpamConfig = {
  fingerprintSecret: CAMPAIGN_TEST_SECRET,
  quarantineDurations: {
    high: { first: "6h", repeat: "2d" },
    medium: { first: "15m", repeat: "2h" },
  },
  burstWindowSeconds: 600,
  burstAuthorThreshold: 3,
  burstChatThreshold: 2,
  slowFloodWindowSeconds: 14_400,
  slowFloodAuthorThreshold: 4,
  slowFloodChatThreshold: 2,
  freshWindowSeconds: 86_400,
  evidenceRetentionSeconds: 2_592_000,
  pendingMemberSeconds: 604_800,
  profileAuthorThreshold: 3,
  confirmedSignatureHashes: new Set(),
  deniedUserHashes: new Set(),
  deniedHandleHashes: new Set(),
  deniedButtonDomainHashes: new Set(),
  deniedViaBotHashes: new Set(),
}

describe("campaign reputation", () => {
  let now = 1_000_000
  let client: MemoryRedis
  let reputation: CampaignReputation

  beforeEach(() => {
    now = 1_000_000
    client = new MemoryRedis(() => now)
    reputation = new CampaignReputation(client, config, () => now)
  })

  it("detects an exact campaign burst across three authors and two chats", async () => {
    const signals = extractCampaignSignals({ text: "聘群演每日600+ @cash_helper_47" })

    const first = await reputation.inspectAndRecord(signals, 1, -1001)
    const second = await reputation.inspectAndRecord(signals, 2, -1001)
    const third = await reputation.inspectAndRecord(signals, 3, -1002)

    expect(first.globalBurst).toBe(false)
    expect(second.globalBurst).toBe(false)
    expect(third).toMatchObject({ globalBurst: true, distinctAuthors: 3, distinctChats: 2 })
  })

  it("does not count repeated posts from one author as a network burst", async () => {
    const signals = extractCampaignSignals({ text: "聘群演每日600+ @cash_helper_47" })

    await reputation.inspectAndRecord(signals, 1, -1001)
    await reputation.inspectAndRecord(signals, 1, -1002)
    const snapshot = await reputation.inspectAndRecord(signals, 1, -1003)

    expect(snapshot).toMatchObject({ globalBurst: false, distinctAuthors: 1, distinctChats: 3 })
  })

  it("detects a slow flood across four authors and two chats", async () => {
    const signals = extractCampaignSignals({ text: "来收米 日入9K" })

    await reputation.inspectAndRecord(signals, 1, -1001)
    now += 601_000
    await reputation.inspectAndRecord(signals, 2, -1002)
    now += 601_000
    await reputation.inspectAndRecord(signals, 3, -1001)
    now += 601_000
    const fourth = await reputation.inspectAndRecord(signals, 4, -1002)

    expect(fourth).toMatchObject({
      globalBurst: false,
      slowFlood: true,
      distinctAuthors: 1,
      distinctChats: 1,
      slowDistinctAuthors: 4,
      slowDistinctChats: 2,
    })
  })

  it("does not turn a slow same-chat repetition into a network-wide ban", async () => {
    const signals = extractCampaignSignals({ text: "来收米 日入9K" })

    for (const id of [1, 2, 3, 4]) {
      await reputation.inspectAndRecord(signals, id, -1001)
      now += 601_000
    }

    expect(await reputation.inspectAndRecord(signals, 5, -1001)).toMatchObject({
      globalBurst: false,
      slowFlood: false,
      slowDistinctAuthors: 5,
      slowDistinctChats: 1,
    })
  })

  it("prunes authors and chats outside the burst window", async () => {
    const signals = extractCampaignSignals({ text: "聘群演每日600+ @cash_helper_47" })

    await reputation.inspectAndRecord(signals, 1, -1009)
    now += 601_000
    await reputation.inspectAndRecord(signals, 2, -1001)
    const secondCurrentAuthor = await reputation.inspectAndRecord(signals, 3, -1001)

    expect(secondCurrentAuthor).toMatchObject({ globalBurst: false, distinctAuthors: 2, distinctChats: 1 })
    const threshold = await reputation.inspectAndRecord(signals, 4, -1002)
    expect(threshold).toMatchObject({ globalBurst: true, distinctAuthors: 3, distinctChats: 2 })
  })

  it("treats only a recently observed join as fresh", async () => {
    const signals = extractCampaignSignals({ text: "小额收点赚 @work_channel_2" })

    expect((await reputation.inspectAndRecord(signals, 7, -1001)).freshUser).toBe(false)
    await reputation.recordJoin(7)
    expect((await reputation.inspectAndRecord(signals, 7, -1001)).freshUser).toBe(true)

    now += 86_401_000
    expect((await reputation.inspectAndRecord(signals, 7, -1001)).freshUser).toBe(false)

    await reputation.recordJoin(7)
    expect((await reputation.inspectAndRecord(signals, 7, -1001)).freshUser).toBe(true)
  })

  it("groups repeated attempts until the review is decided", async () => {
    const actor = { id: 7, firstName: "Repeated Sender" }
    const open = { cardMessageId: 55, attempts: 2, firstAttemptAt: now, suspicion: "medium" as const }

    await reputation.runActorOperation(actor, async (mutations) => {
      expect(await mutations.openReview(-1001)).toBeNull()
      await mutations.markCurrentReview(-1001, "review-1", open)
      expect(await mutations.openReview(-1001)).toEqual(open)
      expect(await mutations.openReview(-1002)).toBeNull()

      await mutations.clearCurrentReview(-1001, "an-older-review")
      expect(await mutations.openReview(-1001)).toEqual(open)
      await mutations.clearCurrentReview(-1001, "review-1")
      expect(await mutations.openReview(-1001)).toBeNull()
    })
  })

  it("never separates a review from its attempts when Redis fails", async () => {
    const actor = { id: 7, firstName: "Repeated Sender" }
    const first = { cardMessageId: 55, attempts: 1, firstAttemptAt: now }
    const second = { cardMessageId: 56, attempts: 2, firstAttemptAt: now, suspicion: "high" as const }
    const evaluate = client.eval.bind(client)
    const failOnce = (name: string) => {
      client.eval = async (script, options) => {
        if (!script.includes(name)) return evaluate(script, options)
        client.eval = evaluate
        throw new Error("Redis unavailable")
      }
    }

    await reputation.runActorOperation(actor, async (mutations) => {
      await mutations.markCurrentReview(-1001, "review-1", first)

      failOnce("campaign-mark-current-review")
      await expect(mutations.markCurrentReview(-1001, "review-2", second)).rejects.toThrow("Redis unavailable")
      expect(await mutations.isCurrentReview(-1001, "review-1")).toBe(true)
      expect(await mutations.openReview(-1001)).toEqual(first)
    })

    const release = () =>
      reputation.releaseConfirmedIfCurrent(actor, now, { chatId: -1001, reviewId: "review-1" }, async () => true)
    failOnce("campaign-clear-current-review")
    await expect(release()).rejects.toThrow("Redis unavailable")

    // The review is still current, so a retry finishes the release instead of finding it stale.
    expect(await release()).toBe("released")
    await reputation.runActorOperation(actor, async (mutations) => {
      expect(await mutations.isCurrentReview(-1001, "review-1")).toBe(false)
      expect(await mutations.openReview(-1001)).toBeNull()
    })
  })

  it("updates an undecided review without extending it, replacing its card, or reopening a decided one", async () => {
    const actor = { id: 7, firstName: "Repeated Sender" }
    const join = { cardMessageId: 55, attempts: 0, firstAttemptAt: now }
    const escalated = { ...join, attempts: 1, suspicion: "high" as const }
    await reputation.runActorOperation(actor, async (mutations) => {
      await mutations.markCurrentReview(-1001, "review-1", join)
      expect(await mutations.openReview(-1001)).toEqual(join)
      expect(await mutations.hasCurrentReview(-1001)).toBe(true)
      expect(await mutations.hasCurrentReview(-1002)).toBe(false)
    })

    now += (CAMPAIGN_REVIEW_RETENTION_SECONDS - 60) * 1000
    await reputation.runActorOperation(actor, async (mutations) => {
      await mutations.updateOpenReview(-1001, escalated)
      expect(await mutations.openReview(-1001)).toEqual(escalated)
      expect(await mutations.isCurrentReview(-1001, "review-1")).toBe(true)
    })

    now += 61_000
    await reputation.runActorOperation(actor, async (mutations) => {
      expect(await mutations.openReview(-1001)).toBeNull()
      await mutations.updateOpenReview(-1001, escalated)
      expect(await mutations.openReview(-1001)).toBeNull()
    })
  })

  it("groups attempts for as long as their review can be decided", async () => {
    const actor = { id: 7, firstName: "Repeated Sender" }
    const open = { cardMessageId: 55, attempts: 1, firstAttemptAt: now }
    await reputation.runActorOperation(actor, async (mutations) => {
      await mutations.markCurrentReview(-1001, "review-1", open)
    })
    now += (CAMPAIGN_REVIEW_RETENTION_SECONDS - 60) * 1000
    await reputation.runActorOperation(actor, async (mutations) => {
      expect(await mutations.isCurrentReview(-1001, "review-1")).toBe(true)
      expect(await mutations.openReview(-1001)).toEqual(open)
    })
  })

  it("counts instant replies only within the freshness window", async () => {
    expect(await reputation.recordInstantReply(7, -1001, 1)).toBe(1)
    expect(await reputation.recordInstantReply(7, -1001, 1)).toBe(1)
    expect(await reputation.recordInstantReply(7, -1002, 1)).toBe(2)
    expect(await reputation.recordInstantReply(8, -1001, 2)).toBe(1)
    now += 86_401_000
    expect(await reputation.recordInstantReply(7, -1001, 3)).toBe(1)
  })

  it("ignores generic display names shared with confirmed accounts", async () => {
    const signals = extractCampaignSignals({ text: "来收米" })
    for (const id of [1, 2, 3]) {
      await reputation.recordConfirmed(signals, { id, firstName: "A" })
      await reputation.recordConfirmed(signals, { id: id + 10, firstName: "六百壹天" })
    }

    expect(await reputation.inspectJoin({ id: 99, firstName: "A" })).toMatchObject({
      confirmedProfile: false,
      profileAuthors: 0,
    })
    expect(await reputation.inspectJoin({ id: 99, firstName: "六百壹天" })).toMatchObject({
      confirmedProfile: true,
      profileAuthors: 3,
    })
  })

  it("reports when a fresh account joined", async () => {
    const signals = extractCampaignSignals({ text: "ciao" })
    expect((await reputation.inspectAndRecord(signals, 7, -1001)).joinedAt).toBeNull()
    await reputation.recordJoin(7)
    expect((await reputation.inspectAndRecord(signals, 7, -1001)).joinedAt).toBe(now)
  })

  it("keeps pending first-post state after event freshness expires", async () => {
    const signals = extractCampaignSignals({ text: "请联系 @work_channel_2" })
    await reputation.recordJoin(7)
    await reputation.markPending(-1001, 7)

    now += 86_401_000

    expect((await reputation.inspectAndRecord(signals, 7, -1001)).freshUser).toBe(false)
    expect(await reputation.pendingState(-1001, 7)).toBe("unrestricted")

    now += 518_400_000
    expect(await reputation.pendingState(-1001, 7)).toBeNull()
  })

  it("learns confirmed signatures and user IDs", async () => {
    const signals = extractCampaignSignals({
      text: "小额收点赚 @work_channel_2",
      buttonUrls: ["https://bad.example/join"],
      viaBotId: 42,
    })
    await reputation.recordConfirmed(signals, { id: 7, firstName: "Student 123", lastName: "Wang" })

    const snapshot = await reputation.inspectAndRecord(signals, 7, -1002)

    expect(snapshot).toMatchObject({
      confirmedSignature: true,
      deniedUser: true,
    })
    expect(signals.mentionedHandleHashes).toEqual([handleFingerprint("work_channel_2")])
    expect(signals.buttonDomainHashes).toEqual([buttonDomainFingerprint("bad.example")])
  })

  it("does not leave orphan blocking state when an atomic confirmation fails", async () => {
    const signals = extractCampaignSignals({ text: "来收米 日入9K" })
    const evaluate = client.eval.bind(client)
    client.eval = async (script, options) => {
      if (script.includes("campaign-record-confirmed")) throw new Error("simulated Redis failure")
      return evaluate(script, options)
    }

    await expect(
      reputation.recordConfirmed(signals, { id: 7, firstName: "Student", lastName: "Wang" })
    ).rejects.toThrow("simulated Redis failure")
    expect(await reputation.inspectAndRecord(signals, 8, -1001)).toMatchObject({
      confirmedSignature: false,
      deniedUser: false,
    })
  })

  it("uses only configured infrastructure as a blocking indicator", async () => {
    const configuredReputation = new CampaignReputation(
      new MemoryRedis(),
      {
        ...config,
        deniedHandleHashes: new Set([handleFingerprint("work_channel_2")]),
        deniedButtonDomainHashes: new Set([buttonDomainFingerprint("bad.example")]),
        deniedViaBotHashes: new Set([campaignTestFingerprint.indicatorHash("via_bot", "42")]),
      },
      () => now
    )
    const signals = extractCampaignSignals({
      text: "小额收点赚 @work_channel_2",
      buttonUrls: ["https://bad.example/join"],
      viaBotId: 42,
    })

    expect(await configuredReputation.inspectAndRecord(signals, 8, -1002)).toMatchObject({
      knownHandle: true,
      knownButtonDomain: true,
      knownViaBot: true,
    })
  })

  it("uses configured user IDs before the guard has learned them", async () => {
    const configuredReputation = new CampaignReputation(
      new MemoryRedis(),
      {
        ...config,
        deniedUserHashes: new Set([campaignTestFingerprint.indicatorHash("user_id", "8")]),
      },
      () => now
    )
    const signals = extractCampaignSignals({ text: "A plain message" })

    expect(await configuredReputation.inspectAndRecord(signals, 8, -1002)).toMatchObject({ deniedUser: true })
    expect(await configuredReputation.inspectJoin({ id: 8, firstName: "Any" })).toMatchObject({ deniedUser: true })

    await configuredReputation.clearConfirmed({ id: 8 })
    expect(await configuredReputation.inspectJoin({ id: 8, firstName: "Any" })).toMatchObject({ deniedUser: false })
  })

  it("reviews a multi-factor campaign profile without treating it as a confirmed decline", async () => {
    expect(await reputation.inspectJoin({ id: 8_622_804_182, firstName: "最低8Oo+" })).toMatchObject({
      deniedUser: false,
      confirmedProfile: false,
      profileAuthors: 0,
      riskyProfile: true,
    })
    expect(
      await reputation.inspectJoin({ id: 8_622_804_183, firstName: "最低8Oo+", username: "known_student" })
    ).toMatchObject({ riskyProfile: false })
  })

  it("retains complete hashed evidence and preserves first-seen time", async () => {
    const signals = extractCampaignSignals({
      text: "小额收点赚 @work_channel_2",
      entityTypes: ["mention", "text_mention"],
      mentionedUserIds: [99],
      buttonUrls: ["https://bad.example/join?id=1"],
      hasInlineKeyboard: true,
      viaBotId: 42,
      viaBotUsername: "campaign_helper_bot",
    })

    await reputation.inspectAndRecord(signals, 7, -1001)
    const firstSeenKey = `${CAMPAIGN_REPUTATION_KEY_PREFIX}:first-seen:${signals.signatureHash}`
    const lastSeenKey = `${CAMPAIGN_REPUTATION_KEY_PREFIX}:last-seen:${signals.signatureHash}`
    expect(client.readString(firstSeenKey)).toBe("1000000")

    now += 1_000
    await reputation.inspectAndRecord(signals, 8, -1002)
    expect(client.readString(firstSeenKey)).toBe("1000000")
    expect(client.readString(lastSeenKey)).toBe("1001000")
    expect(
      client.readSet(`${CAMPAIGN_REPUTATION_KEY_PREFIX}:evidence-mentionedUsers:${signals.signatureHash}`)
    ).toEqual(signals.mentionedUserIdHashes)
    expect(client.readSet(`${CAMPAIGN_REPUTATION_KEY_PREFIX}:evidence-buttonUrls:${signals.signatureHash}`)).toEqual(
      signals.buttonUrlHashes
    )
    expect(
      client.readSet(`${CAMPAIGN_REPUTATION_KEY_PREFIX}:evidence-viaBotUsernames:${signals.signatureHash}`)
    ).toEqual([signals.viaBotUsernameHash])
  })

  it("requires three confirmed actors before declining a reused profile", async () => {
    const signals = extractCampaignSignals({ text: "聘群演每日600+ @cash_helper_47" })

    for (const id of [1, 2]) {
      await reputation.recordConfirmed(signals, { id, firstName: "Student", lastName: "Wang" })
    }
    expect(await reputation.inspectJoin({ id: 9, firstName: "Student", lastName: "Wang" })).toMatchObject({
      confirmedProfile: false,
      profileAuthors: 2,
    })

    await reputation.recordConfirmed(signals, { id: 3, firstName: "Student", lastName: "Wang" })
    expect(await reputation.inspectJoin({ id: 9, firstName: "Student", lastName: "Wang" })).toMatchObject({
      confirmedProfile: true,
      profileAuthors: 3,
    })
  })

  it("excludes stale actors from a profile after a later confirmation", async () => {
    const shortRetention = new CampaignReputation(
      new MemoryRedis(),
      { ...config, evidenceRetentionSeconds: 10 },
      () => now
    )
    const signals = extractCampaignSignals({ text: "聘群演每日600+ @cash_helper_47" })

    for (const id of [1, 2]) {
      await shortRetention.recordConfirmed(signals, { id, firstName: "Student", lastName: "Wang" })
    }
    now += 11_000
    await shortRetention.recordConfirmed(signals, { id: 3, firstName: "Student", lastName: "Wang" })

    expect(await shortRetention.inspectJoin({ id: 9, firstName: "Student", lastName: "Wang" })).toMatchObject({
      confirmedProfile: false,
      profileAuthors: 1,
    })
  })

  it("removes reversed users, profile evidence, and automatic signatures", async () => {
    const signals = extractCampaignSignals({ text: "聘群演每日600+ @cash_helper_47" })
    const actor = { id: 7, firstName: "Student", lastName: "Wang" }
    await reputation.recordConfirmed(signals, actor)

    await reputation.clearConfirmed(actor)

    expect(await reputation.inspectJoin({ id: 7, firstName: "Student", lastName: "Wang" })).toMatchObject({
      deniedUser: false,
      profileAuthors: 0,
    })
    expect(await reputation.inspectAndRecord(signals, 8, -1002)).toMatchObject({ confirmedSignature: false })
  })

  it("removes the profile that was learned before a display-name change", async () => {
    const actor = { id: 7, firstName: "Student", lastName: "Wang" }
    await reputation.recordDeniedActor(actor)

    await reputation.clearConfirmed({ id: 7, firstName: "Student", lastName: "Li" })

    expect(await reputation.inspectJoin({ id: 9, firstName: "Student", lastName: "Wang" })).toMatchObject({
      confirmedProfile: false,
      profileAuthors: 0,
    })
  })

  it("keeps a signature while another active confirmation remains", async () => {
    const signals = extractCampaignSignals({ text: "聘群演每日600+ @cash_helper_47" })
    const first = { id: 7, firstName: "Student", lastName: "Wang" }
    const second = { id: 8, firstName: "Student", lastName: "Li" }
    await reputation.recordConfirmed(signals, first)
    await reputation.recordConfirmed(signals, second)

    await reputation.clearConfirmed(first)
    expect(await reputation.inspectAndRecord(signals, 9, -1002)).toMatchObject({ confirmedSignature: true })

    await reputation.clearConfirmed(second)
    expect(await reputation.inspectAndRecord(signals, 9, -1002)).toMatchObject({ confirmedSignature: false })
  })

  it("never persists raw Telegram user or chat IDs", async () => {
    const actorId = 987_654_321
    const chatId = -100_987_654_321
    const reviewId = "sensitive-review-123456789"
    const signals = extractCampaignSignals({
      text: "聘群演每日600+ @cash_helper_47 +14849105421",
      source: "contact",
      contactPhoneNumber: "+14849105421",
      viaBotId: 876_543_219,
    })

    await reputation.recordJoin(actorId)
    await reputation.inspectAndRecord(signals, actorId, chatId)
    await reputation.recordConfirmed(signals, { id: actorId, firstName: "Student", lastName: "Wang" })
    await reputation.markPending(chatId, actorId)
    await reputation.runActorOperation({ id: actorId, firstName: "Student", lastName: "Wang" }, (mutations) =>
      mutations.markCurrentReview(chatId, reviewId)
    )

    const persisted = client.snapshot()
    expect(persisted).toContain(CAMPAIGN_REPUTATION_KEY_PREFIX)
    expect(persisted).not.toContain(String(actorId))
    expect(persisted).not.toContain(String(chatId))
    expect(persisted).not.toContain("876543219")
    expect(persisted).not.toContain("+14849105421")
    expect(persisted).not.toContain(reviewId)
  })

  it("deduplicates completed BanAll work while failed leases remain retryable", async () => {
    const first = await reputation.claimBanAllOperation(7)
    expect(first.status).toBe("claimed")
    expect((await reputation.claimBanAllOperation(7)).status).toBe("busy")
    if (first.status !== "claimed") throw new Error("expected BanAll claim")
    await reputation.releaseBanAllOperation(7, "not-the-owner")
    expect((await reputation.claimBanAllOperation(7)).status).toBe("busy")
    await reputation.releaseBanAllOperation(7, first.token)

    const retry = await reputation.claimBanAllOperation(7)
    expect(retry.status).toBe("claimed")
    if (retry.status !== "claimed") throw new Error("expected BanAll retry claim")
    expect(retry.idempotencyKey).toBe(first.idempotencyKey)
    expect(await reputation.completeBanAllOperation(7, "not-the-owner")).toBe(false)
    expect(await reputation.completeBanAllOperation(7, retry.token)).toBe(true)
    expect((await reputation.claimBanAllOperation(7)).status).toBe("completed")

    await reputation.clearConfirmed({ id: 7 })
    const afterRelease = await reputation.claimBanAllOperation(7)
    expect(afterRelease.status).toBe("claimed")
    if (afterRelease.status !== "claimed") throw new Error("expected post-release BanAll claim")
    expect(afterRelease.idempotencyKey).not.toBe(retry.idempotencyKey)
    await reputation.releaseBanAllOperation(7, afterRelease.token)
  })

  describe("operation leases over time", () => {
    beforeEach(() => {
      vi.useFakeTimers()
      client = new MemoryRedis(Date.now)
      reputation = new CampaignReputation(client, config, Date.now)
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it("last as long as the operation", async () => {
      const claim = await reputation.claimBanAllOperation(7)
      if (claim.status !== "claimed") throw new Error("expected BanAll claim")
      await vi.advanceTimersByTimeAsync(10 * 60_000)

      const other = new CampaignReputation(client, config, Date.now)
      expect((await other.claimBanAllOperation(7)).status).toBe("busy")
      expect(await reputation.completeBanAllOperation(7, claim.token)).toBe(true)
    })

    it("survive a renewal that fails", async () => {
      const claim = await reputation.claimBanAllOperation(7)
      if (claim.status !== "claimed") throw new Error("expected BanAll claim")
      vi.spyOn(client, "eval").mockRejectedValueOnce(new Error("Redis unavailable"))
      await vi.advanceTimersByTimeAsync(2 * 60_000)

      const other = new CampaignReputation(client, config, Date.now)
      expect((await other.claimBanAllOperation(7)).status).toBe("busy")
      expect(await reputation.completeBanAllOperation(7, claim.token)).toBe(true)
    })

    it("are not taken back once another operation has them", async () => {
      const claim = await reputation.claimBanAllOperation(7)
      if (claim.status !== "claimed") throw new Error("expected BanAll claim")
      const redisEval = vi.spyOn(client, "eval").mockRejectedValue(new Error("Redis unavailable"))
      await vi.advanceTimersByTimeAsync(61_000)
      redisEval.mockRestore()

      const other = new CampaignReputation(client, config, Date.now)
      expect((await other.claimBanAllOperation(7)).status).toBe("claimed")
      await vi.advanceTimersByTimeAsync(60_000)
      await expect(reputation.assertBanAllOperation(7, claim.token)).rejects.toThrow("lease was lost")
      expect((await reputation.claimBanAllOperation(7)).status).toBe("busy")
    })

    it("end within a minute when the process stops", async () => {
      expect((await reputation.claimBanAllOperation(7)).status).toBe("claimed")
      vi.clearAllTimers()

      const restarted = new CampaignReputation(client, config, Date.now)
      await vi.advanceTimersByTimeAsync(59_000)
      expect((await restarted.claimBanAllOperation(7)).status).toBe("busy")
      await vi.advanceTimersByTimeAsync(1_000)
      expect((await restarted.claimBanAllOperation(7)).status).toBe("claimed")
    })
  })

  it("does not let an expired lease owner complete or release a replacement operation", async () => {
    const expired = await reputation.claimBanAllOperation(7)
    if (expired.status !== "claimed") throw new Error("expected initial BanAll claim")
    now += 61_000

    const replacement = await reputation.claimBanAllOperation(7)
    if (replacement.status !== "claimed") throw new Error("expected replacement BanAll claim")
    expect(await reputation.completeBanAllOperation(7, expired.token)).toBe(false)
    await reputation.releaseBanAllOperation(7, expired.token)
    expect((await reputation.claimBanAllOperation(7)).status).toBe("busy")
    expect(await reputation.completeBanAllOperation(7, replacement.token)).toBe(true)
  })

  it("releases a claimed lease when the completed-state recheck fails", async () => {
    const exists = client.exists.bind(client)
    let completedChecks = 0
    client.exists = async (key) => {
      if (key.includes("ban-all-completed") && ++completedChecks === 2) {
        throw new Error("simulated completed-state failure")
      }
      return exists(key)
    }

    await expect(reputation.claimBanAllOperation(7)).rejects.toThrow("simulated completed-state failure")
    client.exists = exists

    const retry = await reputation.claimBanAllOperation(7)
    expect(retry.status).toBe("claimed")
    if (retry.status === "claimed") await reputation.releaseBanAllOperation(7, retry.token)
  })

  it("tracks first-post restrictions", async () => {
    await reputation.markPending(-1001, 7, "first_post")
    expect(await reputation.pendingState(-1001, 7)).toBe("first_post")
    await reputation.markPending(-1001, 7, "review")
    expect(await reputation.pendingState(-1001, 7)).toBe("review")
    await reputation.markPending(-1001, 7, "supervised")
    now += (config.pendingMemberSeconds + 1) * 1000
    expect(await reputation.pendingState(-1001, 7)).toBe("supervised")
    await reputation.clearPending(-1001, 7)
    expect(await reputation.pendingState(-1001, 7)).toBeNull()
  })

  it("keeps reviewed profiles restricted after a benign first post", () => {
    expect(shouldAutoReleasePendingMember("review", true)).toBe(false)
    expect(shouldAutoReleasePendingMember("supervised", true)).toBe(false)
    expect(shouldAutoReleasePendingMember("first_post", true)).toBe(true)
    expect(shouldAutoReleasePendingMember("unrestricted", true)).toBe(true)
    expect(shouldAutoReleasePendingMember("first_post", false)).toBe(false)
  })

  it("keeps a delivered manual-review hold for its bounded operator lifecycle", async () => {
    await reputation.markPending(-1001, 7, "review")
    now += (config.pendingMemberSeconds + 1) * 1000

    expect(await reputation.pendingState(-1001, 7)).toBe("review")
    now += (CAMPAIGN_REVIEW_RETENTION_SECONDS - config.pendingMemberSeconds) * 1000
    expect(await reputation.pendingState(-1001, 7)).toBeNull()
  })

  it("makes only completed review decisions single-use", async () => {
    const first = await reputation.claimReviewOperation("review-1234567890")
    expect(first.status).toBe("claimed")
    expect((await reputation.claimReviewOperation("review-1234567890")).status).toBe("busy")
    if (first.status !== "claimed") throw new Error("expected review claim")
    await reputation.releaseReviewOperation("review-1234567890", first.token)

    const retry = await reputation.claimReviewOperation("review-1234567890")
    expect(retry.status).toBe("claimed")
    if (retry.status !== "claimed") throw new Error("expected review retry claim")
    expect(await reputation.completeReviewOperation("review-1234567890", retry.token)).toBe(true)
    expect((await reputation.claimReviewOperation("review-1234567890")).status).toBe("completed")
  })

  it("retains completed review decisions for the bounded callback lifecycle", async () => {
    const shortRetention = new CampaignReputation(client, { ...config, evidenceRetentionSeconds: 3_600 }, () => now)
    const claim = await shortRetention.claimReviewOperation("review-short-retention")
    if (claim.status !== "claimed") throw new Error("expected review claim")
    expect(await shortRetention.completeReviewOperation("review-short-retention", claim.token)).toBe(true)

    now += 3_601_000
    expect((await shortRetention.claimReviewOperation("review-short-retention")).status).toBe("completed")
    now += CAMPAIGN_REVIEW_RETENTION_SECONDS * 1000
    const afterRetention = await shortRetention.claimReviewOperation("review-short-retention")
    expect(afterRetention.status).toBe("claimed")
    if (afterRetention.status === "claimed") {
      await shortRetention.releaseReviewOperation("review-short-retention", afterRetention.token)
    }
  })

  it("blocks stale releases and preserves state when permission restoration fails", async () => {
    const actor = { id: 7, firstName: "Student", lastName: "Wang" }
    await reputation.recordDeniedUser(7)
    let restoreCalls = 0

    expect(
      await reputation.releaseConfirmedIfCurrent(actor, now, undefined, async () => {
        restoreCalls += 1
        return true
      })
    ).toBe("stale")
    expect(restoreCalls).toBe(0)

    expect(await reputation.releaseConfirmedIfCurrent(actor, now + 1, undefined, async () => false)).toBe(
      "not_released"
    )
    expect((await reputation.inspectJoin(actor)).deniedUser).toBe(true)

    expect(await reputation.releaseConfirmedIfCurrent(actor, now + 1, undefined, async () => true)).toBe("released")
    expect((await reputation.inspectJoin(actor)).deniedUser).toBe(false)
  })

  it("serializes confirmation workflows against moderator release", async () => {
    const actor = { id: 7, firstName: "Student", lastName: "Wang" }
    let signalStarted: () => void = () => {}
    let resumeOperation: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve
    })
    const pause = new Promise<void>((resolve) => {
      resumeOperation = resolve
    })
    const running = reputation.runActorOperation(actor, async (mutations) => {
      await mutations.recordDeniedActor()
      signalStarted()
      await pause
    })
    await started

    await expect(reputation.releaseConfirmedIfCurrent(actor, now + 1, undefined, async () => true)).rejects.toThrow(
      "already in progress"
    )
    resumeOperation()
    await running
    expect((await reputation.inspectJoin(actor)).deniedUser).toBe(true)
  })

  it("does not let an older review release a newer hold in the same chat", async () => {
    const actor = { id: 7, firstName: "Student", lastName: "Wang" }
    const firstReview = { chatId: -1001, reviewId: "first-review-123456789" }
    const secondReview = { chatId: -1001, reviewId: "second-review-12345678" }
    await reputation.runActorOperation(actor, (mutations) =>
      mutations.markCurrentReview(firstReview.chatId, firstReview.reviewId)
    )
    await reputation.runActorOperation(actor, (mutations) =>
      mutations.markCurrentReview(secondReview.chatId, secondReview.reviewId)
    )
    let restoreCalls = 0

    expect(
      await reputation.releaseConfirmedIfCurrent(actor, now + 1, firstReview, async () => {
        restoreCalls += 1
        return true
      })
    ).toBe("stale")
    expect(restoreCalls).toBe(0)
    expect(
      await reputation.releaseConfirmedIfCurrent(actor, now + 1, secondReview, async () => {
        restoreCalls += 1
        return true
      })
    ).toBe("released")
    expect(restoreCalls).toBe(1)
  })
})
