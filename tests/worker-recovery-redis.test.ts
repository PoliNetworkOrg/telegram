import { randomUUID } from "node:crypto"
import { setTimeout as wait } from "node:timers/promises"
import { Queue } from "bullmq"
import { createClient } from "redis"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PatientWorker, runWorkerWithRecovery } from "@/utils/worker-recovery"

/** Opt in only against a disposable Redis, never a deployed bot's database: these tests make it refuse writes. */
const redisUrl = process.env.AUDIT_TEST_REDIS_URL

describe.skipIf(!redisUrl)("BullMQ workers while Redis answers with errors", () => {
  const url = new URL(redisUrl ?? "redis://127.0.0.1")
  const connection = {
    host: url.hostname,
    port: Number(url.port || 6379),
    db: Number(url.pathname.slice(1) || 0),
    username: decodeURIComponent(url.username) || undefined,
    password: decodeURIComponent(url.password) || undefined,
    tls: url.protocol === "rediss:" ? {} : undefined,
  }
  const admin = createClient({ url: redisUrl })
  const onError = vi.fn()
  let queue: Queue
  let worker: PatientWorker<unknown, number, string>
  let runs: string[]
  let recovery: AbortController

  beforeEach(async () => {
    await admin.connect()
    onError.mockClear()
    runs = []
    recovery = new AbortController()
    const name = `test-${randomUUID()}`
    queue = new Queue(name, { connection })
    const run = async ({ name }: { name: string }) => runs.push(name)
    // As the executor of the BanAlls: only a concurrency above 1 is affected
    worker = new PatientWorker(name, run, { connection, concurrency: 3, autorun: false })
    worker.on("error", onError)
    await worker.waitUntilReady()
  })

  afterEach(async () => {
    await admin.configSet("maxmemory", "0")
    // A failed test may leave them running.
    recovery.abort()
    await worker.close()
    await queue.obliterate({ force: true })
    await queue.close()
    await admin.quit()
  })

  const start = () => void runWorkerWithRecovery(worker, recovery.signal, onError)

  it("goes on when the errors came while it was idle, and closes", async () => {
    start()
    await wait(500)
    await admin.configSet("maxmemory", "1")
    await wait(8_000)
    await admin.configSet("maxmemory", "0")

    const names = ["a", "b", "c", "d", "e"]
    await queue.addBulk(names.map((name) => ({ name, data: {} })))
    await vi.waitFor(() => expect(runs.toSorted()).toEqual(names), { timeout: 30_000 })
    expect(onError).toHaveBeenCalled()
    await Promise.race([worker.close(), wait(6_000).then(() => Promise.reject(new Error("Still closing")))])
  }, 60_000)

  it("does not flood Redis when the errors come with jobs waiting, and closes meanwhile", async () => {
    await queue.add("waiting", {})
    await admin.configSet("maxmemory", "1")
    start()
    await wait(6_000)
    expect(onError).toHaveBeenCalled()
    expect(onError.mock.calls.length).toBeLessThan(5)
    await Promise.race([worker.close(), wait(6_000).then(() => Promise.reject(new Error("Still closing")))])
    expect(runs).toEqual([])
    expect(await queue.getWaitingCount()).toBe(1)
  }, 20_000)
})
