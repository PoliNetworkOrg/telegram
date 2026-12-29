import { type Api, GrammyError, HttpError, InputFile } from "grammy"
import type { Message } from "grammy/types"
import type { Socket } from "socket.io-client"
import { z } from "zod/v4"
import { logger } from "@/logger"
import { networkErrorCode } from "@/utils/bot-resilience"
import { messageUrl } from "@/utils/chat"
import { wait, withTimeout } from "@/utils/wait"
import { retryOnRateLimit } from "./post-regulation"

// ---------------------------------------------------------------------------------------------------------------------
// TODO: temporary. Replace these three types with the ones of `@polinetwork/backend` once a release has `postPromotion`
// (PoliNetworkOrg/backend#322), and drop the cast in `websocket.ts`.
export type PostPromotionPayload = {
  /** New for each attempt. */
  sendId: string
  chatId: number
  /** Plain text, with the link already at the end. */
  text: string
  posterUrl: string | null
  /** ISO 8601, UTC. */
  notAfter: string
}

export type PostPromotionAnswer =
  | { status: "sent"; messageId: number; link: string | null }
  | {
      status: "refused"
      reason: "not_in_group" | "no_rights" | "rate_limited" | "late" | "invalid"
      retryable: boolean
    }
  | { status: "unknown" }

export type PromotionSocket = Socket<{
  postPromotion: (data: PostPromotionPayload, cb: (answer: PostPromotionAnswer) => void) => void
}>
// ---------------------------------------------------------------------------------------------------------------------

type Refused = Extract<PostPromotionAnswer, { status: "refused" }>

/** The backend stops waiting after 60 s. Everything but saving the answer happens within this time. */
const BUDGET_MS = 40_000
/** A send is not started with less than this left: cutting it short would make its outcome unknown. */
const MIN_SEND_MS = 10_000
const CLAIM_TIMEOUT_MS = 5_000
const POSTER_TIMEOUT_MS = 10_000
const SAVE_TIMEOUT_MS = 3_000

/** Telegram's limit for photos. */
const MAX_POSTER_BYTES = 10 * 1024 * 1024
const MAX_FILE_IDS = 100
const SEND_ID_TTL_SECONDS = 7 * 24 * 60 * 60

const payloadSchema = z.object({
  sendId: z.uuid(),
  // Only groups: a positive id is a person.
  chatId: z.number().int().negative(),
  text: z.string().refine((text) => text.trim().length > 0),
  posterUrl: z.string().nullable(),
  notAfter: z.iso.datetime().transform((date) => Date.parse(date)),
})
type Promotion = z.output<typeof payloadSchema>
type PromotionApi = Pick<Api, "sendMessage" | "sendPhoto">
/** grammY declares the `AbortSignal` of an old polyfill, and accepts Node's own. */
type GrammySignal = Parameters<Api["sendMessage"]>[3]

const refused = (reason: Refused["reason"], retryable = false): Refused => ({ status: "refused", reason, retryable })

/**
 * Nothing was sent, for a passing problem on our side (Redis or the storage). The contract has no reason of its own for
 * it: like a rate limit, it means "not now, try again later".
 */
const NOT_NOW = refused("rate_limited", true)

/** Stops before the message is sent, with the answer to give. */
class NotSent extends Error {
  constructor(
    readonly answer: Refused,
    message: string
  ) {
    super(message)
  }
}

/** The commands of the Redis client in use. */
type RedisCommands = {
  set(key: string, value: string, options: { EX: number; NX?: true }): Promise<unknown>
  get(key: string): Promise<string | null>
}

/** Remembers each send, also after a restart: its key is there from before the send, empty until the answer is known. */
export class PromotionSends {
  constructor(private readonly redis: RedisCommands) {}

  /** False if the send was already claimed. Atomic: of two copies of a command, one gets it. */
  async claim(sendId: string): Promise<boolean> {
    return (await this.redis.set(this.key(sendId), "", { EX: SEND_ID_TTL_SECONDS, NX: true })) === "OK"
  }

  async save(sendId: string, answer: PostPromotionAnswer): Promise<void> {
    await this.redis.set(this.key(sendId), JSON.stringify(answer), { EX: SEND_ID_TTL_SECONDS })
  }

  async answer(sendId: string): Promise<PostPromotionAnswer> {
    const saved = await this.redis.get(this.key(sendId))
    return saved ? (JSON.parse(saved) as PostPromotionAnswer) : { status: "unknown" }
  }

  private key(sendId: string) {
    return `promotion-send:${sendId}`
  }
}

/** The answer for a failed send. When it isn't certain that Telegram refused the message, it may have been posted. */
function answerFor(error: unknown): PostPromotionAnswer {
  if (error instanceof NotSent) return error.answer
  // Only a 4xx is a refusal. A proxy's JSON, which isn't Telegram's, has no code at all.
  if (!(error instanceof GrammyError) || !(error.error_code >= 400 && error.error_code < 500))
    return { status: "unknown" }

  const { error_code: code, description, parameters } = error
  if (code === 429) return refused("rate_limited", true)
  // The group became a supergroup, with a new id that the backend will use.
  if (parameters.migrate_to_chat_id !== undefined) return refused("not_in_group", true)
  if (/chat not found|not a member|kicked|deleted|deactivated|PEER_ID_INVALID|CHANNEL_PRIVATE/i.test(description))
    return refused("not_in_group")
  if (
    code === 403 ||
    /rights|_FORBIDDEN|CHAT_RESTRICTED|CHAT_ADMIN_REQUIRED|USER_BANNED_IN_CHANNEL|TOPIC_CLOSED/i.test(description)
  )
    return refused("no_rights")
  return refused("invalid")
}

/** For the logs. Never the error itself: grammY's one carries the text of the message. */
function describeError(error: unknown): string {
  if (error instanceof NotSent) return error.message
  if (error instanceof GrammyError) return `${error.error_code} ${error.description}`
  if (error instanceof HttpError) return `network error: ${networkErrorCode(error) ?? "unknown"}`
  return error instanceof Error ? error.name : "unknown error"
}

function linkTo(message: Message): string | null {
  if (message.chat.type !== "supergroup") return null
  return message.chat.username ? `https://t.me/${message.chat.username}/${message.message_id}` : messageUrl(message)
}

export type PromotionPosterOptions = {
  sends: PromotionSends
  /** The backend's storage container, with a final slash: the only place posters are downloaded from. */
  posterBaseUrl: string
  fetch?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  budgetMs?: number
  minSendMs?: number
}

/**
 * Posts an association's promotion in one group, when the backend asks (PoliNetworkOrg/telegram#177).
 * A missing message is better than a double one: only a 429 is tried again, as Telegram didn't perform that request.
 */
export class PromotionPoster {
  /** Posters already uploaded, by URL: the other groups of the promotion reuse them. */
  private readonly fileIds = new Map<string, string>()
  private readonly now: () => number

  constructor(private readonly options: PromotionPosterOptions) {
    this.now = options.now ?? Date.now
  }

  /** Never rejects. `api` must not retry by itself: each attempt has to pass the checks on the time. */
  async post(api: PromotionApi, payload: unknown): Promise<PostPromotionAnswer> {
    const deadline = this.now() + (this.options.budgetMs ?? BUDGET_MS)
    const parsed = payloadSchema.safeParse(payload)
    if (!parsed.success) {
      const fields = parsed.error.issues.map((issue) => issue.path.join("."))
      logger.error({ fields }, "[PROMOTION] invalid command")
      return refused("invalid")
    }
    const { sendId, chatId } = parsed.data

    let claimed: boolean
    try {
      claimed = await withTimeout(this.options.sends.claim(sendId), CLAIM_TIMEOUT_MS)
    } catch {
      // Without a record, another copy of the command could post again.
      logger.error({ sendId, chatId }, "[PROMOTION] not sent: Redis is unavailable")
      return NOT_NOW
    }
    if (!claimed) {
      const answer = await withTimeout(this.options.sends.answer(sendId), CLAIM_TIMEOUT_MS).catch(
        (): PostPromotionAnswer => ({ status: "unknown" })
      )
      logger.warn({ sendId, chatId, answer }, "[PROMOTION] repeated command, not sent again")
      return answer
    }

    let answer: PostPromotionAnswer
    try {
      const message = await this.send(api, parsed.data, deadline)
      answer = { status: "sent", messageId: message.message_id, link: linkTo(message) }
      logger.info({ sendId, chatId, answer }, "[PROMOTION] posted")
    } catch (error) {
      answer = answerFor(error)
      logger.error({ sendId, chatId, answer, error: describeError(error) }, "[PROMOTION] not confirmed as posted")
    }

    await withTimeout(this.options.sends.save(sendId, answer), SAVE_TIMEOUT_MS).catch(() =>
      logger.warn({ sendId }, "[PROMOTION] cannot save the answer, a repeated command will get `unknown`")
    )
    return answer
  }

  private async send(
    api: PromotionApi,
    { chatId, text, posterUrl, notAfter }: Promotion,
    deadline: number
  ): Promise<Message> {
    const minSendMs = this.options.minSendMs ?? MIN_SEND_MS
    const checkNotLate = (at = this.now()) => {
      if (at > notAfter) throw new NotSent(refused("late"), "too late")
    }
    const sleep = this.options.sleep ?? wait
    /** Checks the time right before each attempt, and before waiting for one that could no longer start. */
    const attempt = <T>(call: (signal: GrammySignal) => Promise<T>) =>
      retryOnRateLimit(
        () => {
          checkNotLate()
          const left = deadline - this.now()
          if (left < minSendMs) throw new NotSent(NOT_NOW, "no time left")
          return call(AbortSignal.timeout(left) as unknown as GrammySignal)
        },
        {
          // Slow answers use up the time too, not only the waits: `sleep` decides on what is really left.
          maxTotalWaitMs: Number.POSITIVE_INFINITY,
          sleep: async (ms) => {
            const end = this.now() + ms
            checkNotLate(end)
            if (end > deadline - minSendMs) throw new NotSent(NOT_NOW, "rate limited, no time to wait")
            await sleep(ms)
          },
        }
      )

    checkNotLate()
    // An explicit `parse_mode`, even undefined, keeps the bot's default MarkdownV2 out.
    if (posterUrl === null)
      return await attempt((signal) => api.sendMessage(chatId, text, { parse_mode: undefined }, signal))

    const fileId = this.fileIds.get(posterUrl)
    const photo = fileId ?? new InputFile(await this.download(posterUrl), posterUrl.split("/").at(-1))
    try {
      const message = await attempt((signal) =>
        api.sendPhoto(chatId, photo, { caption: text, parse_mode: undefined }, signal)
      )
      this.remember(posterUrl, message.photo.at(-1)?.file_id)
      return message
    } catch (error) {
      const answer = answerFor(error)
      if (fileId === undefined || answer.status !== "refused" || answer.reason !== "invalid") throw error
      // Perhaps only the file id is no longer good: the next attempt uploads the poster again.
      this.fileIds.delete(posterUrl)
      throw new NotSent(refused("invalid", true), describeError(error))
    }
  }

  private remember(posterUrl: string, fileId: string | undefined) {
    if (fileId === undefined) return
    this.fileIds.set(posterUrl, fileId)
    const oldest = this.fileIds.keys().next().value
    if (this.fileIds.size > MAX_FILE_IDS && oldest !== undefined) this.fileIds.delete(oldest)
  }

  private async download(posterUrl: string): Promise<Uint8Array> {
    const { posterBaseUrl, fetch: fetchPoster = fetch } = this.options
    if (!posterUrl.startsWith(posterBaseUrl) || !/^[\w-]+\.(png|jpe?g)$/.test(posterUrl.slice(posterBaseUrl.length)))
      throw new NotSent(refused("invalid"), "the poster is not in the backend's storage")

    const chunks: Uint8Array[] = []
    try {
      const response = await fetchPoster(posterUrl, {
        // Not followed: a redirect is refused below like any other answer without the file.
        redirect: "manual",
        signal: AbortSignal.timeout(POSTER_TIMEOUT_MS),
      })
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        const passing = response.status >= 500 || response.status === 429 || response.status === 408
        throw new NotSent(passing ? NOT_NOW : refused("invalid"), `the storage answered ${response.status}`)
      }
      let size = 0
      // Leaving the loop closes the connection.
      for await (const chunk of response.body) {
        size += chunk.byteLength
        if (size > MAX_POSTER_BYTES) throw new NotSent(refused("invalid"), "the poster is too big")
        chunks.push(chunk)
      }
    } catch (error) {
      if (error instanceof NotSent) throw error
      throw new NotSent(NOT_NOW, "cannot download the poster")
    }
    return Buffer.concat(chunks)
  }
}
