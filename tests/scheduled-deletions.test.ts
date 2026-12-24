import { GrammyError, HttpError } from "grammy"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ModuleCoordinator } from "@/lib/modules"
import { logger } from "@/logger"
import { ScheduledDeletions } from "@/modules/scheduled-deletions"
import type { ModuleShared } from "@/utils/types"

vi.mock("@/redis", () => ({ redis: {} }))
vi.mock("@/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }))

class FakeRedis {
  readonly entries = new Map<string, number>()
  zAdd = vi.fn(async (_key: string, { score, value }: { score: number; value: string }) => {
    this.entries.set(value, score)
  })
  zRangeByScore = vi.fn(async (_key: string, min: number, max: number) =>
    [...this.entries].filter(([, score]) => score >= min && score <= max).map(([value]) => value)
  )
  zRem = vi.fn(async (_key: string, value: string) => {
    this.entries.delete(value)
  })
}

const running: ScheduledDeletions[] = []

async function boot(store: FakeRedis, deleteMessage = vi.fn().mockResolvedValue(true)) {
  const deletions = new ScheduledDeletions(store)
  const coordinator = new ModuleCoordinator(
    { deletions },
    async () => ({ api: { deleteMessage } }) as unknown as ModuleShared
  )
  await coordinator.ready()
  running.push(deletions)
  return { deletions, deleteMessage }
}

const telegramError = (error_code: number, description: string) =>
  new GrammyError("failed", { ok: false, error_code, description }, "deleteMessage", {})

describe("ScheduledDeletions", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
  })
  afterEach(async () => {
    await Promise.all(running.splice(0).map((d) => d.stop()))
    vi.useRealTimers()
  })

  it("deletes a message once, when it is due", async () => {
    const store = new FakeRedis()
    const { deletions, deleteMessage } = await boot(store)
    await deletions.schedule(-1001, 5, 120_000)

    await vi.advanceTimersByTimeAsync(119_000)
    expect(deleteMessage).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(deleteMessage).toHaveBeenCalledExactlyOnceWith(-1001, 5)
    expect(store.entries.size).toBe(0)
  })

  it("deletes messages that expired while the bot was down", async () => {
    const store = new FakeRedis()
    const first = await boot(store)
    await first.deletions.schedule(-1001, 5, 120_000)
    await first.deletions.stop()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(first.deleteMessage).not.toHaveBeenCalled()

    const second = await boot(store)
    await vi.advanceTimersByTimeAsync(0)
    expect(second.deleteMessage).toHaveBeenCalledExactlyOnceWith(-1001, 5)
  })

  it.each([
    ["network failure", new HttpError("offline", new Error("offline"))],
    ["rate limit", telegramError(429, "Too Many Requests")],
    ["server error", telegramError(502, "Bad Gateway")],
  ])("logs and retries after a %s", async (_name, error) => {
    const store = new FakeRedis()
    const { deletions, deleteMessage } = await boot(store, vi.fn().mockRejectedValueOnce(error).mockResolvedValue(true))
    await deletions.schedule(-1001, 5, 0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(deleteMessage).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(31_000)
    expect(deleteMessage).toHaveBeenCalledTimes(2)
    expect(store.entries.size).toBe(0)
  })

  it("logs a refusal and gives up", async () => {
    const store = new FakeRedis()
    const refusal = telegramError(400, "Bad Request: message can't be deleted")
    const { deletions, deleteMessage } = await boot(store, vi.fn().mockRejectedValue(refusal))
    await deletions.schedule(-1001, 5, 0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(deleteMessage).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(store.entries.size).toBe(0)
  })

  it("does not report a message that is already gone", async () => {
    const store = new FakeRedis()
    const gone = telegramError(400, "Bad Request: message to delete not found")
    const { deletions } = await boot(store, vi.fn().mockRejectedValue(gone))
    await deletions.schedule(-1001, 5, 0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(store.entries.size).toBe(0)
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it("falls back to memory when Redis does not answer", async () => {
    const store = new FakeRedis()
    store.zAdd.mockReturnValue(new Promise(() => {}))
    const { deletions, deleteMessage } = await boot(store)
    const scheduled = deletions.schedule(-1001, 5, 120_000)
    await vi.advanceTimersByTimeAsync(2_000)
    await scheduled
    expect(logger.warn).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(deleteMessage).toHaveBeenCalledExactlyOnceWith(-1001, 5)
  })
})
