import type { BanAll } from "../tg-logger/ban-all"

export type BanAllOperation = {
  type: BanAll["type"]
  /** When it was requested. Grows with every operation on the same target. */
  requestedAt: number
}

export type LatestBanAllRedis = {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
  hGetAll(key: string): Promise<Record<string, string>>
}

/** As long as the queue remembers a completed operation, see `createBanAllFlow`. */
const RETENTION_SECONDS = 30 * 86_400

const RECORD_SCRIPT = `local latest = redis.call('HGET', KEYS[1], 'requestedAt')
if latest and tonumber(latest) > tonumber(ARGV[2]) then return 0 end
redis.call('HSET', KEYS[1], 'type', ARGV[1], 'requestedAt', ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[3])
return 1`

/**
 * The latest BanAll or UnbanAll accepted for each target. The audit log cannot tell it on its own, because its
 * records are delivered later, and in a different order when a delivery is retried.
 */
export class LatestBanAllStore {
  constructor(private readonly redis: LatestBanAllRedis) {}

  /** Returns false, and changes nothing, when a later operation on the same target is already recorded. */
  async record(targetId: number, operation: BanAllOperation): Promise<boolean> {
    const recorded = await this.redis.eval(RECORD_SCRIPT, {
      keys: [this.key(targetId)],
      arguments: [operation.type, String(operation.requestedAt), String(RETENTION_SECONDS)],
    })
    return recorded === 1
  }

  async get(targetId: number): Promise<BanAllOperation | null> {
    const { type, requestedAt } = await this.redis.hGetAll(this.key(targetId))
    if (type !== "BAN" && type !== "UNBAN") return null
    return { type, requestedAt: Number(requestedAt) }
  }

  private key(targetId: number): string {
    return `ban-all:latest:${targetId}`
  }
}
