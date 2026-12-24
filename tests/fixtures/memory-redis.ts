import type { CampaignRedis } from "@/middlewares/campaign-spam/reputation"

/** The part of Redis that the campaign guard uses, with expirations that follow `now`. */
export class MemoryRedis implements CampaignRedis {
  private strings = new Map<string, string>()
  private sets = new Map<string, Set<string>>()
  private sortedSets = new Map<string, Map<string, number>>()
  private expirations = new Map<string, number>()

  constructor(private readonly now: () => number = Date.now) {}

  private purgeKey(key: string): void {
    const expiresAt = this.expirations.get(key)
    if (expiresAt === undefined || expiresAt > this.now()) return
    this.strings.delete(key)
    this.sets.delete(key)
    this.sortedSets.delete(key)
    this.expirations.delete(key)
  }

  readString(key: string): string | null {
    this.purgeKey(key)
    return this.strings.get(key) ?? null
  }

  readSet(key: string): string[] {
    this.purgeKey(key)
    return [...(this.sets.get(key) ?? [])]
  }

  snapshot(): string {
    for (const key of this.expirations.keys()) this.purgeKey(key)
    return JSON.stringify({
      strings: [...this.strings],
      sets: [...this.sets].map(([key, values]) => [key, [...values]]),
      sortedSets: [...this.sortedSets].map(([key, values]) => [key, [...values]]),
    })
  }

  async get(key: string): Promise<string | null> {
    this.purgeKey(key)
    return this.strings.get(key) ?? null
  }

  async set(
    key: string,
    value: string,
    options?: { EX?: number; KEEPTTL?: boolean; NX?: boolean; XX?: boolean }
  ): Promise<string | null> {
    this.purgeKey(key)
    if (options?.NX && this.strings.has(key)) return null
    if (options?.XX && !this.strings.has(key)) return null
    this.strings.set(key, value)
    if (options?.EX) this.expirations.set(key, this.now() + options.EX * 1000)
    else if (!options?.KEEPTTL) this.expirations.delete(key)
    return "OK"
  }

  async del(key: string): Promise<number> {
    const deletedString = this.strings.delete(key)
    const deletedSet = this.sets.delete(key)
    const deletedSortedSet = this.sortedSets.delete(key)
    this.expirations.delete(key)
    return deletedString || deletedSet || deletedSortedSet ? 1 : 0
  }

  async exists(key: string): Promise<number> {
    this.purgeKey(key)
    return this.strings.has(key) || this.sets.has(key) || this.sortedSets.has(key) ? 1 : 0
  }

  async sAdd(key: string, member: string): Promise<number> {
    this.purgeKey(key)
    const values = this.sets.get(key) ?? new Set<string>()
    const before = values.size
    values.add(member)
    this.sets.set(key, values)
    return values.size - before
  }

  async sMembers(key: string): Promise<string[]> {
    this.purgeKey(key)
    return [...(this.sets.get(key) ?? [])]
  }

  async zAdd(key: string, member: { score: number; value: string }): Promise<number> {
    this.purgeKey(key)
    const values = this.sortedSets.get(key) ?? new Map<string, number>()
    const added = values.has(member.value) ? 0 : 1
    values.set(member.value, member.score)
    this.sortedSets.set(key, values)
    return added
  }

  async zCard(key: string): Promise<number> {
    this.purgeKey(key)
    return this.sortedSets.get(key)?.size ?? 0
  }

  async zRem(key: string, member: string): Promise<number> {
    this.purgeKey(key)
    return this.sortedSets.get(key)?.delete(member) ? 1 : 0
  }

  async zRemRangeByScore(key: string, min: number | string, max: number | string): Promise<number> {
    this.purgeKey(key)
    const values = this.sortedSets.get(key)
    if (!values) return 0

    const lowerBound = Number(min)
    const upperBound = Number(max)
    let removed = 0
    for (const [member, score] of values) {
      if (score < lowerBound || score > upperBound) continue
      values.delete(member)
      removed += 1
    }
    return removed
  }

  async expire(key: string, seconds: number): Promise<boolean> {
    this.purgeKey(key)
    if (!this.strings.has(key) && !this.sets.has(key) && !this.sortedSets.has(key)) return false
    this.expirations.set(key, this.now() + seconds * 1000)
    return true
  }

  async eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown> {
    if (script.includes("campaign-renew-lease")) {
      const [leaseKey] = options.keys
      const [token, retentionSeconds] = options.arguments
      if (!leaseKey || !token || !retentionSeconds) return 0
      this.purgeKey(leaseKey)
      if (this.strings.get(leaseKey) !== token) return 0
      return (await this.expire(leaseKey, Number(retentionSeconds))) ? 1 : 0
    }

    if (script.includes("campaign-mark-current-review")) {
      const [currentReview, openReview] = options.keys
      const [fingerprint, attempts, retention] = options.arguments
      if (!currentReview || !openReview || !fingerprint || !attempts || !retention) return 0
      await this.set(currentReview, fingerprint, { EX: Number(retention) })
      await this.set(openReview, attempts, { EX: Number(retention) })
      return 1
    }

    if (script.includes("campaign-clear-current-review")) {
      const [currentReview, openReview] = options.keys
      const [fingerprint] = options.arguments
      if (!currentReview || !openReview || !fingerprint) return 0
      if ((await this.get(currentReview)) !== fingerprint) return 0
      await this.del(currentReview)
      await this.del(openReview)
      return 1
    }

    if (script.includes("campaign-record-confirmed")) {
      const [signature, user, confirmedAt, allowed, profileUsers, actorProfiles, signatureUsers, actorSignatures] =
        options.keys
      const [retention, observedAt, actorHash, profileHash, signatureHash] = options.arguments
      if (
        !signature ||
        !user ||
        !confirmedAt ||
        !allowed ||
        !profileUsers ||
        !actorProfiles ||
        !signatureUsers ||
        !actorSignatures ||
        !retention ||
        !observedAt ||
        !actorHash ||
        !profileHash ||
        !signatureHash
      )
        return 0
      await this.set(signature, "1", { EX: Number(retention) })
      await this.set(user, "1", { EX: Number(retention) })
      await this.set(confirmedAt, observedAt, { EX: Number(retention) })
      await this.del(allowed)
      await this.zAdd(profileUsers, { score: Number(observedAt), value: actorHash })
      await this.sAdd(actorProfiles, profileHash)
      await this.zAdd(signatureUsers, { score: Number(observedAt), value: actorHash })
      await this.sAdd(actorSignatures, signatureHash)
      for (const key of [profileUsers, actorProfiles, signatureUsers, actorSignatures]) {
        await this.expire(key, Number(retention))
      }
      return 1
    }

    if (script.includes("campaign-record-denied-actor")) {
      const [user, confirmedAt, allowed, profileUsers, actorProfiles] = options.keys
      const [retention, observedAt, actorHash, profileHash] = options.arguments
      if (
        !user ||
        !confirmedAt ||
        !allowed ||
        !profileUsers ||
        !actorProfiles ||
        !retention ||
        !observedAt ||
        !actorHash ||
        !profileHash
      )
        return 0
      await this.set(user, "1", { EX: Number(retention) })
      await this.set(confirmedAt, observedAt, { EX: Number(retention) })
      await this.del(allowed)
      await this.zAdd(profileUsers, { score: Number(observedAt), value: actorHash })
      await this.sAdd(actorProfiles, profileHash)
      await this.expire(profileUsers, Number(retention))
      await this.expire(actorProfiles, Number(retention))
      return 1
    }

    if (script.includes("campaign-record-denied-user")) {
      const [user, confirmedAt, allowed] = options.keys
      const [retention, observedAt] = options.arguments
      if (!user || !confirmedAt || !allowed || !retention || !observedAt) return 0
      await this.set(user, "1", { EX: Number(retention) })
      await this.set(confirmedAt, observedAt, { EX: Number(retention) })
      await this.del(allowed)
      return 1
    }

    if (script.includes("campaign-clear-confirmed")) {
      const [user, confirmedAt, allowed, completed, actorSignatures, actorProfiles, idempotency] = options.keys
      const [actorHash, currentProfile, retention, cutoff, prefix, releasedAt] = options.arguments
      if (
        !user ||
        !confirmedAt ||
        !allowed ||
        !completed ||
        !actorSignatures ||
        !actorProfiles ||
        !idempotency ||
        !actorHash ||
        currentProfile === undefined ||
        !retention ||
        !cutoff ||
        !prefix ||
        !releasedAt
      )
        return 0
      const signatures = await this.sMembers(actorSignatures)
      const profiles = new Set(await this.sMembers(actorProfiles))
      if (currentProfile) profiles.add(currentProfile)
      await this.del(user)
      await this.del(confirmedAt)
      await this.set(allowed, releasedAt, { EX: Number(retention) })
      await this.del(completed)
      await this.del(idempotency)
      for (const profile of profiles) await this.zRem(`${prefix}:profile-users:${profile}`, actorHash)
      for (const signature of signatures) {
        const usersKey = `${prefix}:signature-users:${signature}`
        await this.zRem(usersKey, actorHash)
        await this.zRemRangeByScore(usersKey, 0, cutoff)
        if ((await this.zCard(usersKey)) === 0) {
          await this.del(`${prefix}:signature:${signature}`)
          await this.del(usersKey)
        }
      }
      await this.del(actorSignatures)
      await this.del(actorProfiles)
      return 1
    }

    const [leaseKey, completedKey] = options.keys
    const [token, retentionSeconds] = options.arguments
    if (!leaseKey || !token) return 0
    this.purgeKey(leaseKey)
    if (this.strings.get(leaseKey) !== token) return 0

    if (completedKey && retentionSeconds) {
      this.strings.set(completedKey, "1")
      this.expirations.set(completedKey, this.now() + Number(retentionSeconds) * 1000)
    }
    await this.del(leaseKey)
    return 1
  }
}
