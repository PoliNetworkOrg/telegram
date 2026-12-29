import { setTimeout as delay } from "node:timers/promises"
import { type RedisClient, Worker } from "bullmq"
import { wait } from "@/utils/wait"

type RecoverableWorker = Pick<Worker, "run" | "isRunning" | "isPaused" | "closing" | "opts">

/** How long a worker waits after an error before it asks for the next job. Closing it can take as long. */
const FETCH_ERROR_DELAY_MS = 5000

/**
 * A worker that does not flood Redis and the logs while Redis answers with errors, e.g. because it is out of memory.
 * With jobs waiting, BullMQ asks for the next one again at once: thousands of errors per second.
 */
export class PatientWorker<Data, Result, Name extends string> extends Worker<Data, Result, Name> {
  protected override async moveToActive(client: RedisClient, token: string, name?: string) {
    try {
      return await super.moveToActive(client, token, name)
    } catch (error) {
      if (!this.closing) await wait(FETCH_ERROR_DELAY_MS)
      throw error
    }
  }
}

/** Restart an unexpectedly failed worker loop; respect deliberate shutdown and pause. */
export async function runWorkerWithRecovery(
  worker: RecoverableWorker,
  signal: AbortSignal,
  onError: (error: unknown) => void
): Promise<void> {
  while (!signal.aborted && !worker.closing && !worker.isPaused() && !worker.isRunning()) {
    try {
      await worker.run()
      return
    } catch (error) {
      onError(error)
      // The stalled-job check started by the first run outlives it: without this, each restart would add another one.
      worker.opts.skipStalledCheck = true
    }

    if (signal.aborted || worker.closing || worker.isPaused()) return
    try {
      await delay(1000, undefined, { signal })
    } catch (error) {
      if (signal.aborted) return
      throw error
    }
  }
}
