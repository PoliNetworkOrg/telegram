import { type Bot, type Context, MemorySessionStorage } from "grammy"
import type { Chat, User } from "grammy/types"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  type AccessControl,
  type CommandScopedContext,
  ManagedCommands,
  type ManagedCommandsFlavor,
  type ManagedCommandsHooks,
  type StoredCommandsMenu,
} from "@/lib/managed-commands"
import { FakeTelegram, FakeTelegramError } from "./harness/telegram"

vi.mock("@/modules", () => ({ modules: {} }))

type Ctx = ManagedCommandsFlavor<Context>

/** Mirrors the shape of the bot's own access control: permissions to hold, or the group admin shortcut */
interface TestAccess extends AccessControl {
  permissions: { required?: string[]; groupAdminsToo?: boolean }
  authorization: { allowed: boolean; basis: "permission" | "group_admin" | null }
}

type Scope = "private" | "group" | "both"
type Spec = {
  trigger: string
  scope: Scope
  collection?: string
  permissions?: TestAccess["permissions"] & { allowedGroupsId?: number[]; excludedGroupsId?: number[] }
}

function setup(
  options: {
    hooks?: ManagedCommandsHooks<Ctx, CommandScopedContext, TestAccess>
    refreshAfterMs?: number
    /** Leave out the commands limited by group allow/deny lists */
    withoutGroupLists?: boolean
  } = {}
) {
  const tg = new FakeTelegram()
  const users = {
    nobody: tg.user("Nobody"),
    secretHolder: tg.user("SecretHolder"),
    mod: tg.user("Mod"),
    admin: tg.user("Admin"),
    pinner: tg.user("Pinner"),
  }
  const groups = {
    allowed: tg.group("Allowed"),
    excluded: tg.group("Excluded"),
    plain: tg.group("Plain"),
  }

  const idp = new Map<number, string[]>([
    [users.secretHolder.id, ["secret"]],
    [users.mod.id, ["mod"]],
    [users.pinner.id, ["pin"]],
  ])
  const failingLookups = new Set<number>()
  let lookups = 0

  const allSpecs: Spec[] = [
    { trigger: "start", scope: "private" },
    { trigger: "search", scope: "both" },
    { trigger: "report", scope: "group" },
    { trigger: "secret", scope: "private", collection: "Management", permissions: { required: ["secret"] } },
    { trigger: "audit", scope: "both", collection: "Management", permissions: { required: ["secret"] } },
    {
      trigger: "ban",
      scope: "group",
      collection: "Moderation",
      permissions: { required: ["mod"], groupAdminsToo: true },
    },
    {
      trigger: "warn",
      scope: "both",
      collection: "Moderation",
      permissions: { required: ["mod"], groupAdminsToo: true },
    },
    { trigger: "local", scope: "group", permissions: { allowedGroupsId: [groups.allowed.id] } },
    { trigger: "notexcluded", scope: "group", permissions: { excludedGroupsId: [groups.excluded.id] } },
    {
      trigger: "nowhere",
      scope: "group",
      permissions: { allowedGroupsId: [groups.excluded.id], excludedGroupsId: [groups.excluded.id] },
    },
    {
      trigger: "pin",
      scope: "group",
      collection: "Moderation",
      permissions: { required: ["pin"], groupAdminsToo: true, allowedGroupsId: [groups.allowed.id] },
    },
  ]

  const specs = options.withoutGroupLists
    ? allSpecs.filter((s) => !s.permissions?.allowedGroupsId && !s.permissions?.excludedGroupsId)
    : allSpecs

  const ran: { trigger: string; userId: number; chatId: number; authorization: TestAccess["authorization"] }[] = []
  const commands = new ManagedCommands<Ctx, CommandScopedContext, TestAccess>({
    hooks: options.hooks ?? {},
    menus: {
      blocking: true,
      refreshAfterMs: options.refreshAfterMs ?? 0,
      isOpenToGroupAdmins: ({ permissions }) => !permissions?.required?.length || permissions.groupAdminsToo === true,
    },
    authorize: async ({ context, command, isGroupAdmin }) => {
      const required = command.permissions?.required ?? []
      if (!required.length) return { allowed: true, basis: null }
      const userId = context.from?.id ?? 0
      lookups++
      const held = failingLookups.has(userId) ? null : (idp.get(userId) ?? [])
      if (held && required.every((p) => held.includes(p))) return { allowed: true, basis: "permission" }
      if (command.permissions?.groupAdminsToo && (await isGroupAdmin())) return { allowed: true, basis: "group_admin" }
      return { allowed: false, basis: null }
    },
  })
  for (const spec of specs) {
    commands.createCommand(
      {
        trigger: spec.trigger,
        scope: spec.scope,
        description: `desc-${spec.trigger}`,
        permissions: spec.permissions,
        handler: async ({ context, authorization }) => {
          ran.push({ trigger: spec.trigger, userId: context.from.id, chatId: context.chat.id, authorization })
        },
      },
      spec.collection
    )
  }

  return {
    tg,
    users,
    groups,
    specs,
    idp,
    failingLookups,
    ran,
    lookups: () => lookups,
    bot: tg.createBot<Ctx>((bot) => bot.use(commands)),
  }
}

/** Parses the private /help into trigger → availability mark */
function parsePrivateHelp(text: string): Map<string, string> {
  const lines = text.split("\n")
  const entries = new Map<string, string>()
  for (const [i, line] of lines.entries()) {
    const match = /^\/(\w+)/.exec(line)
    if (!match) continue
    const mark = /^\t(\S+) desc-/.exec(lines[i + 1] ?? "")
    entries.set(match[1], mark?.[1] ?? "")
  }
  return entries
}

function parseGroupHelp(text: string): string[] {
  return text
    .split("\n")
    .map((line) => /^\/(\w+)/.exec(line)?.[1])
    .filter((t): t is string => t !== undefined && t !== "help")
}

async function runs(env: ReturnType<typeof setup>, bot: Bot<Ctx>, user: User, trigger: string, chat?: Chat) {
  const before = env.ran.length
  await env.tg.send(bot, user, `/${trigger}`, { chat })
  return env.ran.length > before
}

describe("ManagedCommands: /help and menus tell exactly what can run", () => {
  it("agrees with execution for every user, chat, admin status and command", async () => {
    const env = setup()
    const { tg, users, groups, specs } = env
    const bot = await env.bot
    const allGroups = Object.values(groups)

    for (const user of Object.values(users)) {
      const truth = new Map<string, { private: boolean; asMember: boolean; asAdmin: boolean }>()
      for (const { trigger } of specs) truth.set(trigger, { private: false, asMember: false, asAdmin: false })

      // ground truth: actually run every command, in private and in each group, as a member and as an admin
      for (const { trigger } of specs) {
        const t = truth.get(trigger)
        if (!t) throw new Error("unreachable")
        t.private = await runs(env, bot, user, trigger)
      }
      for (const asAdmin of [false, true]) {
        for (const group of allGroups) {
          if (asAdmin) tg.setAdmin(group, user)
          else tg.removeAdmin(group, user)

          const inGroup = new Set<string>()
          for (const { trigger } of specs) if (await runs(env, bot, user, trigger, group)) inGroup.add(trigger)
          for (const trigger of inGroup) {
            const t = truth.get(trigger)
            if (t && asAdmin) t.asAdmin = true
            if (t && !asAdmin) t.asMember = true
          }

          // group /help and the menu in the group list exactly what runs there
          const help = await tg.send(bot, user, "/help", { chat: group })
          expect(help.replies).toHaveLength(1)
          expect(help.replies[0].ephemeralTo).toBe(user.id)
          const label = `${user.first_name} in ${group.title} (${asAdmin ? "admin" : "member"})`
          expect(parseGroupHelp(help.reply).sort(), label).toEqual([...inGroup].sort())
          expect(
            tg
              .menuCommandsOf(user, group)
              .filter((c) => c !== "help")
              .sort(),
            label
          ).toEqual([...inGroup].sort())
        }
      }

      // the private menu lists what runs in private
      await tg.send(bot, user, "hello")
      expect(
        tg
          .menuCommandsOf(user)
          .filter((c) => c !== "help")
          .sort(),
        `${user.first_name} private menu`
      ).toEqual(
        specs
          .map((s) => s.trigger)
          .filter((t) => truth.get(t)?.private)
          .sort()
      )

      // the private /help lists what runs somewhere, marking what needs group admin rights
      const help = parsePrivateHelp((await tg.send(bot, user, "/help")).reply)
      for (const { trigger } of specs) {
        const t = truth.get(trigger)
        if (!t) throw new Error("unreachable")
        const groupsMark = t.asMember ? "yes" : t.asAdmin ? "admin" : "no"
        const expected =
          !t.private && groupsMark === "no"
            ? undefined
            : `${t.private ? (groupsMark === "no" ? "👤" : "🌍") : "👥"}${groupsMark === "admin" ? "🛡️" : ""}`
        expect(help.get(trigger), `${user.first_name}: /${trigger} in private /help`).toBe(expected)
      }
    }
  })

  it("lists for an ordinary user the commands they could run as a group admin", async () => {
    const env = setup()
    const bot = await env.bot
    const help = await env.tg.send(bot, env.users.nobody, "/help")
    const entries = parsePrivateHelp(help.reply)

    expect(Object.fromEntries(entries)).toEqual({
      start: "👤",
      search: "🌍",
      report: "👥",
      ban: "👥🛡️",
      warn: "👥🛡️",
      local: "👥",
      notexcluded: "👥",
      pin: "👥🛡️",
    })
    expect(help.reply).toContain("🛡️ only in groups where you are an admin")
    expect(help.reply).toContain("Moderation:")
    expect(help.reply).not.toContain("Management:")
  })

  it("never applies the group admin shortcut outside of groups, even if the admin check says yes", async () => {
    const overrideGroupAdminCheck = vi.fn(async () => true)
    const env = setup({ hooks: { overrideGroupAdminCheck } })
    const bot = await env.bot

    expect(await runs(env, bot, env.users.nobody, "warn")).toBe(false)
    expect(overrideGroupAdminCheck).not.toHaveBeenCalled()

    expect(await runs(env, bot, env.users.nobody, "warn", env.groups.plain)).toBe(true)
    expect(env.ran.at(-1)?.authorization).toEqual({ allowed: true, basis: "group_admin" })
    expect(overrideGroupAdminCheck).toHaveBeenCalledWith(env.users.nobody.id, env.groups.plain.id, expect.anything())
  })

  it("passes the decision that allowed the command to the handler", async () => {
    const env = setup()
    const bot = await env.bot
    env.tg.setAdmin(env.groups.plain, env.users.admin)

    await runs(env, bot, env.users.mod, "ban", env.groups.plain)
    await runs(env, bot, env.users.admin, "ban", env.groups.plain)
    await runs(env, bot, env.users.nobody, "search", env.groups.plain)

    expect(env.ran.map((r) => [r.trigger, r.userId, r.authorization.basis])).toEqual([
      ["ban", env.users.mod.id, "permission"],
      ["ban", env.users.admin.id, "group_admin"],
      ["search", env.users.nobody.id, null],
    ])
  })

  it("runs commands limited by group lists only in the groups they allow", async () => {
    const env = setup()
    const bot = await env.bot
    const { nobody } = env.users
    const { allowed, excluded, plain } = env.groups

    expect(await runs(env, bot, nobody, "local", allowed)).toBe(true)
    expect(await runs(env, bot, nobody, "local", plain)).toBe(false)
    expect(await runs(env, bot, nobody, "notexcluded", plain)).toBe(true)
    expect(await runs(env, bot, nobody, "notexcluded", excluded)).toBe(false)
  })

  it("asks Telegram about the user's admin status at most once per update", async () => {
    const env = setup()
    const bot = await env.bot
    const help = await env.tg.send(bot, env.users.nobody, "/help", { chat: env.groups.allowed })
    expect(help.called("getChatMember")).toHaveLength(1)

    const ban = await env.tg.send(bot, env.users.nobody, "/ban", { chat: env.groups.plain })
    expect(ban.called("getChatMember")).toHaveLength(1)
  })

  it("hides commands whose permissions cannot be checked, and denies running them", async () => {
    const env = setup()
    const bot = await env.bot
    env.failingLookups.add(env.users.mod.id)

    expect(await runs(env, bot, env.users.mod, "ban", env.groups.plain)).toBe(false)
    expect(parsePrivateHelp((await env.tg.send(bot, env.users.mod, "/help")).reply).get("ban")).toBe("👥🛡️")
  })

  it("shows the usage only of commands the user can run", async () => {
    const env = setup()
    const bot = await env.bot

    expect((await env.tg.send(bot, env.users.nobody, "/help secret")).reply).toContain("Command not found")
    expect((await env.tg.send(bot, env.users.nobody, "/help doesnotexist")).reply).toContain("Command not found")

    const secret = (await env.tg.send(bot, env.users.secretHolder, "/help /secret")).reply
    expect(secret).toContain("desc-secret")
    expect(secret).toContain("Available to you: In private chat with the bot")

    const ban = (await env.tg.send(bot, env.users.nobody, "/help ban")).reply
    expect(ban).toContain("Available to you: In groups where you are an admin")

    const pin = (await env.tg.send(bot, env.users.pinner, "/help pin")).reply
    expect(pin).toContain("Available to you: In groups (only some groups)")

    const inGroup = await env.tg.send(bot, env.users.nobody, "/help ban", { chat: env.groups.plain })
    expect(inGroup.reply).toContain("Command not found")
    env.tg.setAdmin(env.groups.plain, env.users.nobody)
    const asAdmin = await env.tg.send(bot, env.users.nobody, "/help ban", { chat: env.groups.plain })
    expect(asAdmin.reply).toContain("Available to you: In this group")
    expect(asAdmin.replies[0].ephemeralTo).toBe(env.users.nobody.id)
    expect(asAdmin.called("deleteMessage")).toHaveLength(1)
  })

  it("points users to private chat only if they can use the private-only command", async () => {
    const { bot: pendingBot, tg, groups, users, failingLookups } = setup()
    const bot = await pendingBot
    const chat = groups.plain
    tg.setAdmin(chat, users.admin)
    const allowed = await tg.send(bot, users.secretHolder, "/help secret", { chat })
    // Telegram refuses a message with an unescaped period
    expect(allowed.replies[0].raw).toBe("Use this command in a private chat with me\\.")
    expect(allowed.replies[0].ephemeralTo).toBe(users.secretHolder.id)
    expect((await tg.send(bot, users.admin, "/help secret", { chat })).reply).toContain("Command not found")

    failingLookups.add(users.secretHolder.id)
    expect((await tg.send(bot, users.secretHolder, "/help secret", { chat })).reply).toContain("Command not found")
  })
})

describe("ManagedCommands: commands menus", () => {
  let env: ReturnType<typeof setup>
  let bot: Bot<Ctx>

  beforeEach(async () => {
    env = setup({ refreshAfterMs: 60_000, withoutGroupLists: true })
    bot = await env.bot
  })

  it("sets default menus with the commands anyone can run", async () => {
    const first = await env.tg.send(bot, env.users.nobody, "hello")
    expect(first.called("setMyCommands").map((c) => (c.payload.scope as { type: string }).type)).toEqual([
      "all_private_chats",
      "all_group_chats",
      "all_chat_administrators",
    ])
    expect(env.tg.menuCommandsOf(env.users.nobody)).toEqual(["start", "search", "help"])
    expect(env.tg.menuCommandsOf(env.users.nobody, env.groups.plain)).toEqual(["search", "report", "help"])
    env.tg.setAdmin(env.groups.plain, env.users.admin)
    expect(env.tg.menuCommandsOf(env.users.admin, env.groups.plain)).toEqual([
      "search",
      "report",
      "ban",
      "warn",
      "help",
    ])

    // only once
    const second = await env.tg.send(bot, env.users.mod, "/search", { chat: env.groups.plain })
    expect(second.called("setMyCommands").map((c) => (c.payload.scope as { type: string }).type)).toEqual([
      "chat_member",
    ])
  })

  it("gives users who can run more commands their own menu, only where it differs", async () => {
    const inPrivate = await env.tg.send(bot, env.users.nobody, "hello")
    expect(inPrivate.called("setMyCommands")).toHaveLength(3) // the defaults only
    const inGroup = await env.tg.send(bot, env.users.nobody, "/search", { chat: env.groups.plain })
    expect(inGroup.calls).toEqual([])

    await env.tg.send(bot, env.users.mod, "/search", { chat: env.groups.plain })
    expect(env.tg.menuCommandsOf(env.users.mod, env.groups.plain)).toEqual(["search", "report", "ban", "warn", "help"])
    await env.tg.send(bot, env.users.mod, "hello")
    expect(env.tg.menuCommandsOf(env.users.mod)).toEqual(["start", "search", "warn", "help"])
    // other chats are untouched
    expect(env.tg.menuCommandsOf(env.users.mod, env.groups.allowed)).toEqual(["search", "report", "help"])
  })

  it("leaves group admins to Telegram, without asking who they are", async () => {
    const { admin } = env.users
    const { plain } = env.groups
    env.tg.setAdmin(plain, admin)
    const search = await env.tg.send(bot, admin, "/search", { chat: plain })
    expect(search.called("getChatMember")).toEqual([])
    expect(env.tg.menuCommandsOf(admin, plain)).toContain("ban")

    // no refresh needed when they are demoted
    env.tg.removeAdmin(plain, admin)
    expect(env.tg.menuCommandsOf(admin, plain)).toEqual(["search", "report", "help"])
  })

  it("gives an admin with more permissions a menu with both", async () => {
    const { secretHolder } = env.users
    const { plain } = env.groups
    env.tg.setAdmin(plain, secretHolder)
    const search = await env.tg.send(bot, secretHolder, "/search", { chat: plain })
    expect(search.called("getChatMember")).toHaveLength(1)
    expect(env.tg.menuCommandsOf(secretHolder, plain)).toEqual(["search", "report", "audit", "ban", "warn", "help"])
  })

  it("does nothing for messages in groups that are not commands of the bot", async () => {
    await env.tg.send(bot, env.users.nobody, "hello") // sets the defaults
    const lookups = env.lookups()
    for (const text of ["hello", "/unknown", "/search@another_bot", "see /search"]) {
      const { calls } = await env.tg.send(bot, env.users.mod, text, { chat: env.groups.plain })
      expect(calls, text).toEqual([])
    }
    expect(env.lookups()).toBe(lookups)

    await env.tg.send(bot, env.users.mod, "/search@test_bot", { chat: env.groups.plain })
    expect(env.tg.menuCommandsOf(env.users.mod, env.groups.plain)).toContain("ban")
  })

  it("does not recompute a menu until it is due, unless the user asks for /help", async () => {
    const { mod } = env.users
    const { plain } = env.groups
    await env.tg.send(bot, mod, "/search", { chat: plain })
    expect(env.tg.menuCommandsOf(mod, plain)).toContain("ban")

    env.idp.delete(mod.id)
    const second = await env.tg.send(bot, mod, "/search", { chat: plain })
    expect(second.calls).toEqual([])
    expect(env.tg.menuCommandsOf(mod, plain)).toContain("ban")

    // /help refreshes the menu, back to the default one
    const help = await env.tg.send(bot, mod, "/help", { chat: plain })
    expect(help.called("deleteMyCommands")).toHaveLength(1)
    expect(env.tg.menuCommandsOf(mod, plain)).toEqual(["search", "report", "help"])
  })

  it("picks up permission changes once the menu is due again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      await env.tg.send(bot, env.users.nobody, "hello")
      expect(env.tg.menuCommandsOf(env.users.nobody)).not.toContain("secret")

      env.idp.set(env.users.nobody.id, ["secret"])
      vi.setSystemTime(Date.now() + 61_000)
      await env.tg.send(bot, env.users.nobody, "hello")
      expect(env.tg.menuCommandsOf(env.users.nobody)).toEqual(["start", "search", "secret", "audit", "help"])

      env.idp.delete(env.users.nobody.id)
      vi.setSystemTime(Date.now() + 61_000)
      await env.tg.send(bot, env.users.nobody, "hello")
      expect(env.tg.menuCommandsOf(env.users.nobody)).toEqual(["start", "search", "help"])
    } finally {
      vi.useRealTimers()
    }
  })

  it("retries the default menus if setting them fails, once the retry wait is over", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      let fail = true
      env.tg.on("setMyCommands", () => {
        if (fail) throw new Error("network down")
        return true
      })
      await env.tg.send(bot, env.users.nobody, "hello")
      fail = false

      const waiting = await env.tg.send(bot, env.users.nobody, "hello")
      expect(waiting.called("setMyCommands")).toEqual([])

      vi.setSystemTime(Date.now() + 61_000)
      const retry = await env.tg.send(bot, env.users.nobody, "hello")
      expect(retry.called("setMyCommands").map((c) => (c.payload.scope as { type: string }).type)).toEqual([
        "all_private_chats",
        "all_group_chats",
        "all_chat_administrators",
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it("waits before retrying a user's menu that failed, without holding back other users", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      let fail = true
      env.tg.on("setMyCommands", (payload) => {
        if (fail && (payload.scope as { type: string }).type === "chat_member") {
          throw new FakeTelegramError("Too Many Requests", 429)
        }
        return true
      })
      const failed = await env.tg.send(bot, env.users.mod, "/search", { chat: env.groups.plain })
      expect(failed.called("setMyCommands")).toHaveLength(4) // the defaults and the user's own
      fail = false

      // no Telegram calls and no permission checks for this user and chat while waiting
      const lookups = env.lookups()
      const waiting = await env.tg.send(bot, env.users.mod, "/search", { chat: env.groups.plain })
      expect(waiting.calls).toEqual([])
      expect(env.lookups()).toBe(lookups)

      // the same user elsewhere, and other users in the same chat, are not held back
      const other = await env.tg.send(bot, env.users.secretHolder, "/search", { chat: env.groups.plain })
      expect(other.called("setMyCommands")).toHaveLength(1)

      vi.setSystemTime(Date.now() + 61_000)
      const retry = await env.tg.send(bot, env.users.mod, "/search", { chat: env.groups.plain })
      expect(retry.called("getChatMember")).toHaveLength(1)
      expect(retry.called("setMyCommands")).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("ManagedCommands: menus under failures and concurrency", () => {
  function moderated(
    isModerator: () => Promise<{ allowed: boolean; unavailable?: boolean }>,
    blocking = true,
    storage = new MemorySessionStorage<StoredCommandsMenu>()
  ) {
    const tg = new FakeTelegram()
    const onError = vi.fn()
    const commands = new ManagedCommands<Ctx, CommandScopedContext, AccessControl>({
      authorize: async ({ command }) => (command.permissions ? isModerator() : { allowed: true }),
      menus: { blocking, refreshAfterMs: 60_000, onError, storage },
    })
      .createCommand({ trigger: "hi", scope: "group", handler: async () => {} })
      .createCommand({ trigger: "ban", scope: "group", permissions: {}, handler: async () => {} })
    return { tg, onError, bot: tg.createBot<Ctx>((b) => b.use(commands)), user: tg.user("Mod"), group: tg.group("G") }
  }

  it.each([
    ["is unavailable", async () => ({ allowed: false, unavailable: true })],
    ["throws", () => Promise.reject(new Error("offline"))],
  ])("keeps the menu when the decision %s, and retries", async (_, failure) => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      let decide: () => Promise<{ allowed: boolean; unavailable?: boolean }> = async () => ({ allowed: true })
      const { tg, onError, user, group, ...env } = moderated(() => decide())
      const bot = await env.bot
      await tg.send(bot, user, "/hi", { chat: group })
      expect(tg.menuCommandsOf(user, group)).toEqual(["hi", "ban", "help"])

      decide = failure
      vi.setSystemTime(Date.now() + 61_000)
      const outage = await tg.send(bot, user, "/hi", { chat: group })
      expect(outage.calls).toEqual([])
      expect(onError).toHaveBeenCalledTimes(1)
      expect(tg.menuCommandsOf(user, group)).toEqual(["hi", "ban", "help"])

      // an actual denial, once the wait is over, removes the command
      decide = async () => ({ allowed: false })
      vi.setSystemTime(Date.now() + 61_000)
      await tg.send(bot, user, "/hi", { chat: group })
      expect(tg.menuCommandsOf(user, group)).toEqual(["hi", "help"])
    } finally {
      vi.useRealTimers()
    }
  })

  it("never lets an older decision overwrite a newer one", async () => {
    let decideFirst: (decision: { allowed: boolean }) => void = () => {}
    const first = new Promise<{ allowed: boolean }>((resolve) => {
      decideFirst = resolve
    })
    const isModerator = vi.fn(async () => ({ allowed: false })).mockReturnValueOnce(first)
    const { tg, user, group, ...env } = moderated(isModerator, false)
    const bot = await env.bot

    await tg.send(bot, user, "/hi", { chat: group })
    await vi.waitFor(() => expect(isModerator).toHaveBeenCalledTimes(1))
    // access is revoked while the first refresh is still pending
    await tg.send(bot, user, "/help", { chat: group })

    decideFirst({ allowed: true })
    await vi.waitFor(() => expect(tg.calls.map((c) => c.method)).toContain("deleteMyCommands"))
    expect(tg.menuCommandsOf(user, group)).toEqual(["hi", "help"])
  })

  it("sends a user's menu once when /help is what triggers it", async () => {
    const { tg, user, group, ...env } = moderated(async () => ({ allowed: true }))
    const help = await tg.send(await env.bot, user, "/help", { chat: group })
    const scopes = help.called("setMyCommands").map((c) => (c.payload.scope as { type: string }).type)
    expect(scopes.filter((s) => s === "chat_member")).toHaveLength(1)
  })

  it("/help repairs a menu whose saved state was lost", async () => {
    let allowed = true
    const storage = new MemorySessionStorage<StoredCommandsMenu>()
    const { tg, user, group, ...env } = moderated(async () => ({ allowed }), true, storage)
    const bot = await env.bot
    await tg.send(bot, user, "/hi", { chat: group })
    expect(tg.menuCommandsOf(user, group)).toContain("ban")

    // the bot stopped before the storage had the custom menu: it still says that the user has the default one
    storage.write(`${group.id}:${user.id}`, { commands: null, checkedAt: 0 })
    allowed = false
    await tg.send(bot, user, "/help", { chat: group })
    expect(tg.menuCommandsOf(user, group)).toEqual(["hi", "help"])
  })

  it.each([
    ["right away after a failure", {}, true],
    ["but not before Telegram allows it", { retry_after: 30 }, false],
  ])("/help updates the menu %s", async (_, parameters, updated) => {
    const { tg, user, group, ...env } = moderated(async () => ({ allowed: true }))
    const bot = await env.bot
    let fail = true
    tg.on("setMyCommands", (payload) => {
      if (fail && (payload.scope as { type: string }).type === "chat_member")
        throw new FakeTelegramError("Failed", 429, parameters)
      return true
    })
    await tg.send(bot, user, "/hi", { chat: group })
    fail = false

    expect((await tg.send(bot, user, "/hi", { chat: group })).called("setMyCommands")).toEqual([])
    const help = await tg.send(bot, user, "/help", { chat: group })
    expect(help.called("setMyCommands")).toHaveLength(updated ? 1 : 0)
  })

  it.each(["read", "write"] as const)("gives up on a storage %s that never answers, and retries", async (method) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    try {
      const storage = new MemorySessionStorage<StoredCommandsMenu>()
      const { tg, onError, user, group, ...env } = moderated(async () => ({ allowed: true }), true, storage)
      const bot = await env.bot
      const stalled = vi.spyOn(storage, method).mockReturnValue(new Promise<never>(() => {}) as never)

      const sent = tg.send(bot, user, "/hi", { chat: group })
      await vi.advanceTimersByTimeAsync(2_000)
      await sent
      expect(onError).toHaveBeenCalledTimes(1)

      stalled.mockRestore()
      vi.setSystemTime(Date.now() + 61_000)
      await tg.send(bot, user, "/hi", { chat: group })
      expect(onError).toHaveBeenCalledTimes(1)
      expect(tg.menuCommandsOf(user, group)).toEqual(["hi", "ban", "help"])
      expect(storage.read(`${group.id}:${user.id}`)?.commands).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it("waits as long as the most limited of the default menus", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const { tg, onError, user, ...env } = moderated(async () => ({ allowed: false }))
      tg.on("setMyCommands", (payload) => {
        const isGroup = (payload.scope as { type: string }).type === "all_group_chats"
        throw new FakeTelegramError("Too Many Requests", 429, isGroup ? { retry_after: 120 } : {})
      })
      const bot = await env.bot
      await tg.send(bot, user, "hello")
      expect(onError).toHaveBeenCalledTimes(3)

      vi.setSystemTime(Date.now() + 61_000)
      expect((await tg.send(bot, user, "hello")).called("setMyCommands")).toEqual([])
      vi.setSystemTime(Date.now() + 60_000)
      expect((await tg.send(bot, user, "hello")).called("setMyCommands")).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it("answers /help publicly to anonymous admins, who cannot get ephemeral messages", async () => {
    const { tg, group, ...env } = moderated(async () => ({ allowed: false }))
    const anonymous: User = { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" }
    const update = tg.messageUpdate(anonymous, "/help", { chat: group })
    Object.assign(update.message ?? {}, { sender_chat: group })

    const { replies } = await tg.handle(await env.bot, update)
    expect(replies).toHaveLength(1)
    expect(replies[0].ephemeralTo).toBeNull()
    expect(replies[0].text).toContain("in private chat with me")
  })
})

describe("ManagedCommands: registration", () => {
  it("reserves the /help trigger", () => {
    const commands = new ManagedCommands()
    expect(() => commands.createCommand({ trigger: "help", handler: async () => {} })).toThrow(/already registered/)
  })

  it("still reports commands run in the wrong chat type", async () => {
    const wrongScope = vi.fn(async () => {})
    const env = setup({ hooks: { wrongScope } })
    const bot = await env.bot
    await env.tg.send(bot, env.users.secretHolder, "/secret", { chat: env.groups.plain })
    await env.tg.send(bot, env.users.mod, "/ban")
    expect(wrongScope).toHaveBeenCalledTimes(2)
    expect(env.ran).toEqual([])
  })

  it("the default authorization reports group admins through the built-in check", async () => {
    const tg = new FakeTelegram()
    const ran: unknown[] = []
    const commands = new ManagedCommands({ menus: false }).createCommand({
      trigger: "kick",
      scope: "group",
      permissions: { allowGroupAdmins: true },
      handler: async ({ authorization }) => {
        ran.push(authorization)
      },
    })
    const bot = await tg.createBot<Ctx>((b) => b.use(commands))
    const group = tg.group("Group")
    const admin = tg.user("Admin")
    const member = tg.user("Member")
    tg.setAdmin(group, admin)

    await tg.send(bot, admin, "/kick", { chat: group })
    const memberRun = await tg.send(bot, member, "/kick", { chat: group })
    expect(ran).toEqual([
      { allowed: true, via: "group_admin" },
      { allowed: true, via: "unrestricted" },
    ])
    expect(memberRun.called("setMyCommands")).toEqual([])
  })
})
