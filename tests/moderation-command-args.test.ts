import { describe, expect, it, vi } from "vitest"
import { ban } from "@/commands/moderation/ban"
import { kick } from "@/commands/moderation/kick"
import { mute } from "@/commands/moderation/mute"
import { ManagedCommands } from "@/lib/managed-commands"

vi.mock("@/env", () => ({ env: { BOT_TOKEN: "test-token" } }))
vi.mock("@/backend", () => ({ serviceBackend: {}, backendFor: vi.fn() }))
vi.mock("@/redis", () => ({ redis: {} }))
vi.mock("@/modules", () => ({ modules: {} }))
vi.mock("@/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock("@/modules/moderation", () => ({ Moderation: {}, moderatorFor: vi.fn() }))
vi.mock("@/utils/telegram-id", () => ({ getTelegramId: vi.fn() }))
vi.mock("@/utils/users", () => ({ getOverloadUser: vi.fn(), getUser: vi.fn() }))

// The parser and the command list are internal: reach them the way the bot does at runtime.
function command(collection: unknown, trigger: string) {
  const commands = (collection as { commands: { trigger: string; reply?: string }[] }).commands
  const found = commands.find((c) => c.trigger === trigger)
  if (!found) throw new Error(`no /${trigger} command`)
  return found
}
function parse(collection: unknown, text: string) {
  const trigger = text.split(" ")[0]?.slice(1) ?? ""
  const parseArgs = (ManagedCommands as unknown as Record<string, (t: string, c: unknown) => unknown>).parseArgs
  return (
    parseArgs?.(text, command(collection, trigger)) as { _unsafeUnwrap(): Record<string, unknown> }
  )._unsafeUnwrap()
}

describe("moderation commands accept a user instead of a reply (#126)", () => {
  it.each([
    [kick, "kick"],
    [ban, "tban"],
    [mute, "tmute"],
  ])("/%s no longer requires a reply", (collection, trigger) => {
    expect(command(collection, trigger).reply).toBe("optional")
  })

  it("/kick @user reason", () => {
    expect(parse(kick, "/kick @spammer posting ads")).toEqual({ reasonOrUser: "@spammer", reason: "posting ads" })
  })

  it("/tban <duration> <user id> reason", () => {
    const args = parse(ban, "/tban 1d 123456 posting ads")

    expect(args.reasonOrUser).toBe("123456") // kept as text, read as an id only without a reply
    expect(args.reason).toBe("posting ads")
    expect(args.duration).toMatchObject({ raw: "1d" })
  })

  it.each([
    [kick, "/kick 0 warnings"],
    [ban, "/ban 007 warnings"],
    [mute, "/mute 1e3 times"],
  ])("does not turn a numeric first word into a number: %#", (collection, text) => {
    const [first] = text.split(" ").slice(1)
    expect(parse(collection, text).reasonOrUser).toBe(first)
  })

  it("/tmute <duration> as a reply keeps the words as the reason", () => {
    const args = parse(mute, "/tmute 1h stop spamming")

    expect(args).toMatchObject({ reasonOrUser: "stop", reason: "spamming" })
    expect(args.duration).toMatchObject({ raw: "1h" })
  })
})
