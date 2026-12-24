import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BanAllFlow } from "@/modules/moderation/ban-all-flow"
import type { BanAll } from "@/modules/tg-logger/ban-all"

const state = vi.hoisted(() => ({
  add: vi.fn(),
  audit: vi.fn(),
  getJob: vi.fn(),
  getJobs: vi.fn(),
  getGroups: vi.fn(),
  latest: new Map<string, Record<string, string>>(),
  workers: new Map<string, (job: unknown) => Promise<unknown>>(),
  close: vi.fn(),
  connectionLost: vi.fn(),
  waitUntilReady: vi.fn(async () => {}),
}))
vi.mock("bullmq", () => ({
  Worker: class {
    constructor(name: string, processor: (job: unknown) => Promise<unknown>) {
      state.workers.set(name, processor)
    }
    on() {}
    close = state.close
  },
  Queue: class {
    on() {}
    waitUntilReady = state.waitUntilReady
    close = state.close
    getJob = state.getJob
    getJobs = state.getJobs
    async getJobCountByTypes() {
      return 0
    }
  },
  FlowProducer: class {
    on() {}
    waitUntilReady = state.waitUntilReady
    close = state.close
    add = state.add
  },
}))
vi.mock("@/redis", () => ({
  connectionLost: state.connectionLost,
  redis: {
    hGetAll: async (key: string) => state.latest.get(key) ?? {},
    // Mirrors the store's script: a later operation is never overwritten.
    eval: async (
      _: string,
      { keys: [key], arguments: [type, requestedAt] }: { keys: string[]; arguments: string[] }
    ) => {
      if (Number(state.latest.get(key)?.requestedAt ?? 0) > Number(requestedAt)) return 0
      state.latest.set(key, { type, requestedAt })
      return 1
    },
  },
}))
vi.mock("@/env", () => ({ env: { REDIS_PORT: 6379 } }))
vi.mock("@/backend", () => ({
  serviceBackend: { tg: { groups: { getAll: { query: state.getGroups } } } },
}))
vi.mock("@/modules", () => ({ modules: { get: () => ({ record: state.audit }) } }))
vi.mock("@/modules/moderation", () => ({ Moderation: {} }))

import { BanAllQueue } from "@/modules/moderation/ban-all"

const banAll: BanAll = {
  type: "BAN",
  target: 42,
  reporter: { id: 7, is_bot: false, first_name: "Reporter" },
  state: { jobCount: 0, successCount: 0, failedCount: 0 },
}

/** Lets pending promises settle, with fake timers too. */
async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

async function connectedQueue() {
  const queue = new BanAllQueue()
  await settle()
  return queue
}

beforeEach(() => {
  vi.clearAllMocks()
  state.latest.clear()
  state.getJob.mockResolvedValue(null)
  state.getJobs.mockResolvedValue([])
  state.getGroups.mockResolvedValue([{ telegramId: -1001, hide: false }])
  state.add.mockResolvedValue(undefined)
  state.audit.mockResolvedValue(undefined)
})

describe("ban-all enqueue audit recovery", () => {
  it("does not report a failed queue insertion as a ban-all action", async () => {
    state.add.mockRejectedValueOnce(new Error("Redis rejected flow"))
    const queue = await connectedQueue()
    await expect(queue.initiateBanAll(banAll, 99, "idp_permission", "operation")).rejects.toThrow("Redis rejected flow")
    expect(state.audit).not.toHaveBeenCalled()
    await queue.initiateBanAll(banAll, 100, "idp_permission", "operation")
    const first = state.add.mock.calls[0]?.[0] as BanAllFlow
    const retry = state.add.mock.calls[1]?.[0] as BanAllFlow
    expect(first.data.audit?.idempotencyKey).toBe(retry.data.audit?.idempotencyKey)
    expect(state.audit).toHaveBeenCalledOnce()
    expect(state.audit).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 7, targetId: 42, basis: "idp_permission" }),
      retry.data.audit?.idempotencyKey
    )
  })

  it("recovers an accepted flow after a caller retry without enqueueing again", async () => {
    const queue = await connectedQueue()
    await queue.initiateBanAll(banAll, 99, "telegram_chat_admin", "operation")
    const flow = state.add.mock.calls[0]?.[0] as BanAllFlow
    state.getJob.mockResolvedValue({ data: flow.data, timestamp: flow.opts?.timestamp })
    expect(await queue.initiateBanAll(banAll, 100, "idp_permission", "operation")).toEqual({
      alreadyExisted: true,
      messageId: 99,
    })
    expect(state.add).toHaveBeenCalledOnce()
    expect(state.audit.mock.calls[1]).toEqual(state.audit.mock.calls[0])
  })

  it("the resumed orchestrator recovers the original actor and audit key", async () => {
    const queue = await connectedQueue()
    await queue.initiateBanAll(banAll, 99, "automatic", "operation")
    const flow = state.add.mock.calls[0]?.[0] as BanAllFlow
    const process = state.workers.get("[ban_all.orchestrator]")
    expect(process).toBeDefined()
    await process?.({
      data: flow.data,
      timestamp: flow.opts?.timestamp,
      name: "ban_all",
      getDependenciesCount: async () => ({ processed: 1 }),
      updateProgress: vi.fn(async () => undefined),
    })
    expect(state.audit.mock.calls[1]).toEqual(state.audit.mock.calls[0])
  })
})

describe("ban-all before the first connection to Redis", () => {
  it("refuses at once instead of waiting for it, then works", async () => {
    const connection = Promise.withResolvers<void>()
    state.waitUntilReady.mockReturnValueOnce(connection.promise)
    const queue = await connectedQueue()
    await expect(queue.getLatestOperation(42)).rejects.toThrow("not connected")
    await expect(queue.initiateBanAll(banAll, 99, "idp_permission")).rejects.toThrow("not connected")
    expect(state.getJobs).not.toHaveBeenCalled()

    connection.resolve()
    await settle()
    await expect(queue.getLatestOperation(42)).resolves.toBeNull()
    await expect(queue.initiateBanAll(banAll, 99, "idp_permission")).resolves.toMatchObject({ messageId: 99 })
  })
})

describe("ban-all shutdown", () => {
  const never = new Promise<void>(() => {})

  it("does not wait for BullMQ to close while Redis is away", async () => {
    state.close.mockReturnValue(never)
    state.connectionLost.mockResolvedValue(undefined)
    await expect((await connectedQueue()).stop()).resolves.toBeUndefined()
    expect(state.close).toHaveBeenCalledTimes(5)
  })

  it("waits for the running jobs while Redis is there", async () => {
    const closing = Promise.withResolvers<void>()
    state.close.mockReturnValue(closing.promise)
    state.connectionLost.mockReturnValue(never)
    const stopped = vi.fn()
    const stop = (await connectedQueue()).stop().then(stopped)
    await new Promise((resolve) => setImmediate(resolve))
    expect(stopped).not.toHaveBeenCalled()
    closing.resolve()
    await stop
  })
})

describe("the latest operation on a target", () => {
  const unbanAll: BanAll = { ...banAll, type: "UNBAN" }
  const job = (type: BanAll["type"], timestamp: number, target: BanAll["target"] = 42) => ({
    timestamp,
    data: { banAll: { ...banAll, type, target }, messageId: timestamp },
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("joins a pending operation of the same type instead of duplicating it", async () => {
    state.getJobs.mockResolvedValue([undefined, job("BAN", 1)])
    expect(await (await connectedQueue()).initiateBanAll(banAll, 99, "idp_permission")).toEqual({
      alreadyExisted: true,
      messageId: 1,
    })
    expect(state.add).not.toHaveBeenCalled()
  })

  it("joins it from another report too, whose idempotency key is new", async () => {
    state.getJobs.mockResolvedValue([job("BAN", 1)])
    expect(await (await connectedQueue()).initiateBanAll(banAll, 99, "idp_permission", "report-2")).toEqual({
      alreadyExisted: true,
      messageId: 1,
    })
    expect(state.add).not.toHaveBeenCalled()
  })

  it("can revert the latest pending operation", async () => {
    state.getJobs.mockResolvedValue([job("BAN", 1), job("UNBAN", 2)])
    expect(await (await connectedQueue()).initiateBanAll(banAll, 99, "idp_permission")).toMatchObject({
      alreadyExisted: false,
    })
    expect(state.add).toHaveBeenCalledOnce()
  })

  it("ignores operations on other users", async () => {
    state.getJobs.mockResolvedValue([job("BAN", 1, { id: 43, is_bot: false, first_name: "Other" })])
    expect(await (await connectedQueue()).getLatestOperation(42)).toBeNull()
    expect(await (await connectedQueue()).getLatestOperation(43)).toMatchObject({ pendingMessageId: 1 })
  })

  it("is known as soon as the flow is accepted and after it left the queue", async () => {
    const queue = await connectedQueue()
    await queue.initiateBanAll(banAll, 99, "idp_permission")
    await queue.initiateBanAll(unbanAll, 100, "idp_permission")
    expect(await queue.getLatestOperation(42)).toMatchObject({ type: "UNBAN", pendingMessageId: null })
  })

  it("is not an older operation that is still running", async () => {
    const queue = await connectedQueue()
    await queue.initiateBanAll(unbanAll, 100, "idp_permission")
    state.getJobs.mockResolvedValue([job("BAN", 1)])
    expect(await queue.getLatestOperation(42)).toMatchObject({ type: "UNBAN", pendingMessageId: null })
  })

  it("keeps the order of operations requested in the same millisecond", async () => {
    vi.useFakeTimers()
    const queue = await connectedQueue()
    await queue.initiateBanAll(banAll, 99, "idp_permission")
    await queue.initiateBanAll(unbanAll, 100, "idp_permission")
    const [ban, unban] = state.add.mock.calls.map(([flow]) => (flow as BanAllFlow).opts?.timestamp ?? 0)
    expect(unban).toBe(ban + 1)
  })

  it("does not audit a reverted BanAll again when it completes", async () => {
    const queue = await connectedQueue()
    await queue.initiateBanAll(banAll, 99, "idp_permission")
    await queue.initiateBanAll(unbanAll, 100, "idp_permission")
    expect(state.audit).toHaveBeenCalledTimes(2)
    const flow = state.add.mock.calls[0]?.[0] as BanAllFlow
    await state.workers.get("[ban_all.orchestrator]")?.({
      data: flow.data,
      timestamp: flow.opts?.timestamp,
      name: "ban_all",
      getDependenciesCount: async () => ({ processed: 1 }),
      updateProgress: vi.fn(async () => undefined),
    })
    expect(state.audit).toHaveBeenCalledTimes(2)
    expect(await queue.getLatestOperation(42)).toMatchObject({ type: "UNBAN" })
  })
})
