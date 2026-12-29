import { createHash, randomUUID } from "node:crypto"
import { type ConnectionOptions, FlowProducer, type Job, Queue, type Worker } from "bullmq"
import { env } from "@/env"
import { Module } from "@/lib/modules"
import { logger } from "@/logger"
import { connectionLost, redis } from "@/redis"
import { serialize } from "@/utils/serialize"
import { throttleAsyncByKey } from "@/utils/throttle"
import type { ModuleShared } from "@/utils/types"
import { PatientWorker, runWorkerWithRecovery } from "@/utils/worker-recovery"
import { modules } from ".."
import type { AuditBasis } from "../audit"
import { type BanAll, type BanAllState, isBanAllState } from "../tg-logger/ban-all"
import { Moderation } from "."
import { executeBanAllJob } from "./ban-all-executor"
import {
  assertBanAllQueueCapacity,
  type BanAllFlow,
  type BanFlow,
  banAllFlowId,
  banAllTargetId,
  BAN_ALL_QUEUE_CONFIG as CONFIG,
  createBanAllFlow,
} from "./ban-all-flow"
import { getBanAllChatIds, type LatestBanAll } from "./ban-all-guard"
import { LatestBanAllStore } from "./ban-all-latest"

/**
 * Utility type that get the Worker type for a Job
 */
type WorkerFor<J extends Job> = J extends Job<infer D, infer R, infer C> ? Worker<D, R, C> : never

type JobForFlow<J extends { name: string; data?: unknown }> = J extends {
  name: infer N extends string
  data: infer D
}
  ? Job<D, void, N>
  : never

/** Job type for a single ban job */
type BanJob = JobForFlow<BanFlow>
/** Job type for a ban all job, only executed when all child jobs are completed (every ban executed) */
type BanAllJob = JobForFlow<BanAllFlow>

// redis connection options
const connection: ConnectionOptions = {
  host: env.REDIS_HOST,
  port: env.REDIS_PORT,
  username: env.REDIS_USERNAME,
  password: env.REDIS_PASSWORD,
}

// Commands and buttons wait for these connections. By default a call made after Redis goes away takes minutes to fail,
// holding its chat and the shutdown of the bot; the workers' connections must keep waiting instead. This option does
// nothing until the first connection, see `BanAllQueue.assertConnected`.
const producerConnection: ConnectionOptions = { ...connection, enableOfflineQueue: false }

/**
 * # BanAll Queue
 *
 * ### A queue system to handle `/ban_all` commands.
 *
 * Each command is a job in the orchestrator queue, which spawns a child job for
 * each PoliNetwork group in the executor queue.
 *
 * - [X] **Completely persistent**: all jobs are stored in Redis
 * - [X] **Resilient to crashes**: if the bot crashes or is restarted,
 * both jobs and side-effects will continue from where they left off
 * - [X] **Atomicity**: `ban_all`s are guaranteed to only be marked as completed
 * when all bans are executed
 */
export class BanAllQueue extends Module<ModuleShared> {
  private workerRecovery = new AbortController()
  /**
   * Worker that executes the actual ban/unban commands
   *
   * Has no context about the ban all, just executes the commands it receives
   */
  private executor: WorkerFor<BanJob> = new PatientWorker(
    CONFIG.EXECUTOR_QUEUE,
    async (job) =>
      executeBanAllJob(this.shared.api, job, (userId, chatId) =>
        Moderation.deleteAllLastMessages(userId, chatId, { requireSuccess: true })
      ),
    { connection, concurrency: 3, limiter: CONFIG.EXECUTOR_RATE_LIMIT, autorun: false }
  )

  /**
   * Worker that orchestrates the ban all jobs
   *
   * Listens for completed child jobs and updates the parent job progress
   * When all child jobs are completed, the parent job is marked as completed
   */
  private orchestrator: WorkerFor<BanAllJob> = new PatientWorker(
    CONFIG.ORCHESTRATOR_QUEUE,
    async (job) => {
      // Recover the enqueue audit after a crash; the key makes repeated recovery harmless.
      await this.auditFlow(job.data, job.timestamp)
      const state = await this.getProgress(job)
      await job.updateProgress(state)
      logger.info(
        `[BanAllQueue] Finished executing ${job.name} job for target ${typeof job.data.banAll.target === "number" ? job.data.banAll.target : job.data.banAll.target.id} in ${state.successCount} chats (failed: ${state.failedCount})`
      )
    },
    { connection, autorun: false }
  )

  /** queue for the orchestrator, each ban_all command is a job in this queue */
  private orchestrateQueue = new Queue<BanAllJob>(CONFIG.ORCHESTRATOR_QUEUE, { connection: producerConnection })

  /** queue used to inspect executor backlog before accepting another flow */
  private execQueue = new Queue<BanJob>(CONFIG.EXECUTOR_QUEUE, { connection: producerConnection })

  private latestOperations = new LatestBanAllStore(redis)

  /** Flow producer to create parent/child job batch in a single ban_all command */
  private flowProducer = new FlowProducer({ connection: producerConnection })

  /** Whether the queues above and the flow producer have connected to Redis, since the bot started. */
  private hasConnected = false

  constructor() {
    super()
    this.executor.on("error", (error) => logger.error({ error }, "[BanAllQueue] Executor worker error"))
    this.orchestrator.on("error", (error) => logger.error({ error }, "[BanAllQueue] Orchestrator worker error"))
    this.execQueue.on("error", (error) => logger.error({ error }, "[BanAllQueue] Executor queue error"))
    this.orchestrateQueue.on("error", (error) => logger.error({ error }, "[BanAllQueue] Orchestrator queue error"))
    this.flowProducer.on("error", (error) => logger.error({ error }, "[BanAllQueue] Flow producer error"))
    void Promise.all([
      this.execQueue.waitUntilReady(),
      this.orchestrateQueue.waitUntilReady(),
      this.flowProducer.waitUntilReady(),
    ]).then(
      () => {
        this.hasConnected = true
      },
      (error: unknown) => logger.error({ error }, "[BanAllQueue] Cannot connect to Redis")
    )
  }

  /** Every BullMQ call waits for the first connection, for as long as it takes: fail at once instead. */
  private assertConnected() {
    if (!this.hasConnected) throw new Error("The BanAll queues have not connected to Redis yet")
  }

  private enqueueBanAll = serialize(
    async (banAll: BanAll, messageId: number, basis: AuditBasis, idempotencyKey?: string) => {
      if (idempotencyKey) {
        const existing = await this.orchestrateQueue.getJob(banAllFlowId(banAll.type, idempotencyKey))
        if (existing) {
          await this.auditFlow(existing.data, existing.timestamp)
          return { alreadyExisted: true, messageId: existing.data.messageId }
        }
      }

      // Two moderators can request the same operation at once: the second one joins the first.
      const latest = await this.getLatestOperation(banAllTargetId(banAll))
      if (latest?.type === banAll.type && latest.pendingMessageId !== null)
        return { alreadyExisted: true, messageId: latest.pendingMessageId }

      const chats = await getBanAllChatIds()
      const outstandingJobs = await this.execQueue.getJobCountByTypes(
        "active",
        "waiting",
        "paused",
        "delayed",
        "prioritized"
      )
      assertBanAllQueueCapacity(outstandingJobs, chats.length)

      const audit = {
        basis,
        idempotencyKey: idempotencyKey
          ? `tg-bot:ban-all:${createHash("sha256").update(banAllFlowId(banAll.type, idempotencyKey)).digest("hex")}`
          : `tg-bot:ban-all:${randomUUID()}`,
      }
      // Operations on one target stay in order even when the clock does not move between them.
      const requestedAt = Math.max(Date.now(), (latest?.requestedAt ?? 0) + 1)
      const flow = createBanAllFlow(banAll, messageId, chats, idempotencyKey, audit, requestedAt)
      // Store the recovery data atomically with the flow. Do not audit an insertion that failed.
      await this.flowProducer.add(flow)
      await this.auditFlow({ ...flow.data, audit }, requestedAt)
      return { alreadyExisted: false, messageId }
    }
  )

  public async initiateBanAll(banAll: BanAll, messageId: number, basis: AuditBasis, idempotencyKey?: string) {
    this.assertConnected()
    return await this.enqueueBanAll(banAll, messageId, basis, idempotencyKey)
  }

  /** The latest operation accepted for this target, and whether it is still queued or running. */
  public async getLatestOperation(targetId: number): Promise<LatestBanAll | null> {
    this.assertConnected()
    // In this order, an operation that completes in between is still found in the second lookup.
    const pending = await this.getPendingJob(targetId)
    const recorded = await this.latestOperations.get(targetId)
    if (pending && pending.timestamp >= (recorded?.requestedAt ?? 0))
      return {
        type: pending.data.banAll.type,
        requestedAt: pending.timestamp,
        pendingMessageId: pending.data.messageId,
      }
    return recorded && { ...recorded, pendingMessageId: null }
  }

  private async getPendingJob(targetId: number): Promise<BanAllJob | undefined> {
    const jobs = await this.orchestrateQueue.getJobs([
      "active",
      "waiting",
      "waiting-children",
      "delayed",
      "prioritized",
    ])
    return (
      jobs
        // BullMQ leaves a hole for a job removed during the lookup
        .filter((job) => job?.data && banAllTargetId(job.data.banAll) === targetId)
        .sort((a, b) => b.timestamp - a.timestamp)[0]
    )
  }

  private async auditFlow(data: BanAllFlow["data"], requestedAt: number): Promise<void> {
    if (!data.audit) return // Jobs from the preceding bot release already wrote their audit.
    const { banAll, audit } = data
    const targetId = banAllTargetId(banAll)

    const isLatest = await this.latestOperations
      .record(targetId, { type: banAll.type, requestedAt })
      .catch((error: unknown) => {
        logger.error({ error, targetId }, "[BanAllQueue] Failed to record the latest operation")
        return true
      })
    if (!isLatest) {
      // The backend deletes the record of a BanAll when it is reverted: recording it again would bring the ban back.
      logger.info({ targetId, type: banAll.type }, "[BanAllQueue] Superseded operation, its audit is not repeated")
      return
    }

    await modules.get("audit").record(
      {
        type: banAll.type === "BAN" ? "ban_all" : "unban_all",
        targetId,
        groupId: null,
        until: null,
        reason: banAll.reason,
        basis: audit.basis,
        actorId: banAll.reporter.id,
      },
      audit.idempotencyKey
    )
  }

  private async getProgress(job: BanAllJob): Promise<BanAllState> {
    const counts = await job.getDependenciesCount({
      processed: true,
      failed: true,
      ignored: true,
      unprocessed: true,
    })
    const { failed = 0, ignored = 0, processed = 0, unprocessed = 0 } = counts

    return {
      jobCount: processed + unprocessed + ignored + failed,
      successCount: processed,
      failedCount: failed + ignored,
    }
  }

  /**
   * Register event listeners when the module is loaded
   */
  override async start() {
    const reportProgress = throttleAsyncByKey(
      async (job: BanJob) => {
        // this listener recomputes the progress for the parent job every time a child job is completed
        const parentID = job.parent?.id
        if (!parentID) return
        const parent = await this.orchestrateQueue.getJob(parentID)
        if (parent) await parent.updateProgress(await this.getProgress(parent))
      },
      (job) => job.parent?.id ?? job.id,
      CONFIG.PROGRESS_REFRESH_THROTTLE_MS,
      (error, parentID) => logger.warn({ error, parentID }, "[BanAllQueue] Failed to report progress")
    )

    this.executor.on("completed", (job) => reportProgress(job))
    this.executor.on("failed", (job) => {
      if (job) void reportProgress(job)
    })

    // throttled call to update the message, to avoid spamming Telegram API
    const updateMessage = throttleAsyncByKey(
      async (job: BanAllJob, progress: BanAllState) => {
        logger.debug("[BanAllQueue] Updating ban all progress message")
        const banAll = { ...job.data.banAll, state: progress }
        const results = await Promise.allSettled([
          modules.get("tgLogger").banAllProgress(banAll, job.data.messageId),
          job.updateData({ ...job.data, banAll }),
        ])
        const failure = results.find((result) => result.status === "rejected")
        if (failure) throw failure.reason
      },
      (job) => job.id,
      CONFIG.UPDATE_MESSAGE_THROTTLE_MS,
      (error, jobId) => logger.warn({ error, jobId }, "[BanAllQueue] Failed to update ban all progress message")
    )

    const handleProgress = (job: BanAllJob, progress: unknown) => {
      // on progress of a ban_all job (in the orchestrator queue),
      // update the message with the new progress (throttled)
      if (!isBanAllState(progress)) return
      updateMessage(job, progress)
    }

    this.orchestrateQueue.on("progress", handleProgress)
    this.orchestrator.on("progress", handleProgress)
    void runWorkerWithRecovery(this.executor, this.workerRecovery.signal, (error) =>
      logger.error({ error }, "[BanAllQueue] Executor stopped; restarting after delay")
    )
    void runWorkerWithRecovery(this.orchestrator, this.workerRecovery.signal, (error) =>
      logger.error({ error }, "[BanAllQueue] Orchestrator stopped; restarting after delay")
    )
  }

  /**
   * Gracefully close all the queues and workers, unless Redis is away: BullMQ would wait for it to come back. Leaving
   * them open is then as safe as a crash, the jobs still running are picked up at the next start.
   */
  override async stop() {
    this.workerRecovery.abort()
    const closed = Promise.allSettled([
      this.executor.close(),
      this.orchestrator.close(),
      this.execQueue.close(),
      this.orchestrateQueue.close(),
      this.flowProducer.close(),
    ])
    await Promise.race([closed, connectionLost()])
  }
}
