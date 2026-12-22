import { logger } from "@/logger"

/** Runs the operations that share a key one at a time, in arrival order. Different keys do not wait for each other. */
export class KeyedQueue {
  private tails = new Map<string, Promise<void>>()

  /** @param maxTurnMs how long an operation can hold its queue: a hung one keeps running, but the next one starts. */
  constructor(private readonly maxTurnMs: number) {}

  run<R>(key: string, operation: () => Promise<R>): Promise<R> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const result = previous.then(operation)
    this.tails.set(
      key,
      previous.then(() => this.turnEnd(key, result))
    )
    return result
  }

  private turnEnd(key: string, result: Promise<unknown>): Promise<void> {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        logger.warn({ key, maxTurnMs: this.maxTurnMs }, "[KeyedQueue] operation still running, starting the next one")
        resolve()
      }, this.maxTurnMs)
      const end = () => {
        clearTimeout(timeout)
        resolve()
      }
      result.then(end, end)
    })
  }
}
