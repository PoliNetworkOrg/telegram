import { Api, HttpError } from "grammy"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ModuleCoordinator } from "@/lib/modules"
import { logger } from "@/logger"
import { TgLogger } from "@/modules/tg-logger"
import { toExceptionLog } from "@/modules/tg-logger/types"
import type { ModuleShared } from "@/utils/types"

vi.hoisted(() => {
  process.env.BOT_TOKEN = "test-token"
  process.env.BACKEND_URL = "backend.test"
  process.env.NODE_ENV = "development"
  process.env.IDP_PUBLIC_URL = "https://auth.test"
  process.env.OAUTH_BACKEND_RESOURCE_URI = "https://backend.test"
  process.env.OAUTH_BOT_CLIENT_ID = "bot-id"
  process.env.OAUTH_BOT_PRIVATE_JWK = JSON.stringify({ alg: "EdDSA", kid: "test" })
})

vi.mock("@/backend", () => ({ serviceBackend: {}, backendAs: vi.fn(), backendFor: vi.fn() }))
vi.mock("@/lib/redis-fallback-adapter", () => ({ RedisFallbackAdapter: class {} }))
vi.mock("@/modules", () => ({ modules: {} }))
vi.mock("@/redis", () => ({ redis: {} }))

const SECRET = "AAFakeFakeFakeFakeFakeFakeFakeFake-"
const TOKEN = `123456789:${SECRET}`

/** The error of a request to an unreachable Telegram, whose cause contains the request URL. */
async function failedRequest(): Promise<HttpError> {
  const error = await new Api(TOKEN, { apiRoot: "http://127.0.0.1:9" }).getMe().catch((e: unknown) => e)
  if (!(error instanceof HttpError)) throw new Error("expected an HttpError")
  return error
}

describe("bot token redaction", () => {
  afterEach(() => vi.restoreAllMocks())

  it("starts from errors that do contain the token", async () => {
    expect(JSON.stringify(await failedRequest())).toContain(TOKEN)
  })

  it("keeps the token out of the application logs", async () => {
    const symbol = Object.getOwnPropertySymbols(logger).find((s) => s.description === "pino.stream")
    if (!symbol) throw new Error("pino stream not found")
    const stream = (logger as unknown as Record<symbol, { write(line: string): void }>)[symbol]
    const lines: string[] = []
    vi.spyOn(stream, "write").mockImplementation((line) => void lines.push(line))

    const error = await failedRequest()
    logger.error(error)
    logger.error({ error }, "nested")

    expect(lines).toHaveLength(2)
    for (const line of lines) {
      expect(line).toContain("[bot token]")
      expect(line).not.toContain(SECRET)
      expect(() => JSON.parse(line)).not.toThrow()
    }
  })

  it("keeps the token out of the error reports", async () => {
    const sendMessage = vi.fn(async (_chatId: number, _text: string) => ({ message_id: 1 }))
    const tgLogger = new TgLogger(-10099, {
      actionRequired: 10,
      adminActions: 5,
      autoModeration: 7,
      banAll: 13,
      deletedMessages: 130,
      exceptions: 3,
      grants: 402,
      groupManagement: 33,
    })
    const coordinator = new ModuleCoordinator({ tgLogger }, async () => {
      return { api: { sendMessage }, botInfo: { id: 7 } } as unknown as ModuleShared
    })
    await coordinator.ready()

    const error = await failedRequest()
    await tgLogger.exception(toExceptionLog(error))
    await tgLogger.exception({ type: "UNKNOWN", error })

    // MarkdownV2 escapes would otherwise hide the token from these checks
    const [classified, unknown] = sendMessage.mock.calls.map(([, text]) => text.replaceAll("\\", ""))
    expect(classified).toContain("grammY HTTP Error")
    expect(classified).toContain("ECONNREFUSED")
    expect(classified).not.toContain(SECRET)
    expect(unknown).toContain("[bot token]")
    expect(unknown).not.toContain(SECRET)
  })
})
