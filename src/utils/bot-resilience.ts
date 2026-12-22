import type { AutoRetryOptions } from "@grammyjs/auto-retry"
import { type Context, HttpError, type Transformer } from "grammy"
import { logger } from "@/logger"
import { wait } from "./wait"

export const AUTOMATIC_LOG_INTERVAL_MS = 15_000

export const TELEGRAM_API_RETRY_OPTIONS = {
  // The plugin sleeps before checking its retry counter. One retry at the
  // longest accepted delay keeps an interactive request below Telegram's
  // callback-query deadline.
  maxDelaySeconds: 3,
  maxRetryAttempts: 1,
  rethrowHttpErrors: true,
  rethrowInternalServerErrors: true,
} satisfies AutoRetryOptions

const READ_RETRY_DELAY_MS = 500
// A slower failure is a hung request, not a dropped connection: retrying it would only hold the chat's queue longer.
const READ_RETRY_MAX_ELAPSED_MS = 5_000

/**
 * The kind of network failure behind an HttpError (e.g. `ECONNRESET`, or `timeout` for a hung request).
 * Report this rather than the underlying message, which is not meant to be shared.
 */
export function networkErrorCode(error: HttpError): string | undefined {
  const cause = error.error
  if (typeof cause !== "object" || cause === null) return undefined
  if ("code" in cause && typeof cause.code === "string") return cause.code
  if ("type" in cause && typeof cause.type === "string") return cause.type
  // grammY's own timeout is a plain error, recognizable only by its message
  if (cause instanceof Error && cause.message.includes("timed out after")) return "timeout"
  return undefined
}

/**
 * Retries once the reads (`getChatMember`, `getChat`, ...) that fail on the network. autoRetry cannot do it, as
 * its HttpError retries are unbounded. Writes are not repeated: Telegram may have applied them before the failure.
 * `getUpdates` is excluded too, the runner has its own retries.
 */
export function retryReadsOnNetworkError({
  delayMs = READ_RETRY_DELAY_MS,
  maxElapsedMs = READ_RETRY_MAX_ELAPSED_MS,
} = {}): Transformer {
  return async (prev, method, payload, signal) => {
    const startedAt = Date.now()
    try {
      return await prev(method, payload, signal)
    } catch (error) {
      const isRead = method.startsWith("get") && method !== "getUpdates"
      if (!(error instanceof HttpError) || !isRead || signal?.aborted) throw error

      const failure = { method, code: networkErrorCode(error), elapsedMs: Date.now() - startedAt }
      if (failure.elapsedMs > maxElapsedMs) {
        logger.warn(failure, "[TG API] read failed on the network, too slowly to retry it")
        throw error
      }

      logger.warn(failure, "[TG API] read failed on the network, retrying once")
      await wait(delayMs)
      return await prev(method, payload, signal)
    }
  }
}

/** A non-blocking fixed-interval gate for best-effort operations. */
export class IntervalGate {
  private nextAllowedAt = 0

  constructor(
    private readonly intervalMs: number,
    private readonly now: () => number = Date.now
  ) {}

  tryEnter(): boolean {
    const now = this.now()
    if (now < this.nextAllowedAt) return false

    this.nextAllowedAt = now + this.intervalMs
    return true
  }
}

/**
 * Keep ordering where updates can mutate the same state without making one
 * slow report action block every callback in the management chat.
 */
export function getUpdateConcurrencyKeys(ctx: Context): string[] {
  const callbackMessage = ctx.callbackQuery?.message
  if (callbackMessage) return [`callback:${callbackMessage.chat.id}:${callbackMessage.message_id}`]

  if (ctx.callbackQuery) return ctx.from ? [`callback-user:${ctx.from.id}`] : []

  return [ctx.chat ? `chat:${ctx.chat.id}` : undefined, ctx.from ? `user:${ctx.from.id}` : undefined].filter(
    (key): key is string => key !== undefined
  )
}
