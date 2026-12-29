export { CommandsCollection } from "./collection"
export type { AccessControl, CommandScopedContext, DefaultAccessControl, PermissionCheck } from "./command"
export { isAllowedInGroups, isAllowedInPrivate, isAllowedInPrivateOnly } from "./command"
export * from "./context"
export type { CommandAvailability, GroupAvailability } from "./help"

import type { ConversationData, ConversationStorage } from "@grammyjs/conversations"
import { conversations, createConversation } from "@grammyjs/conversations"
import { hydrate } from "@grammyjs/hydrate"
import { hydrateReply, parseMode } from "@grammyjs/parse-mode"
import type { Api, CommandContext, Context, Middleware, MiddlewareObj, StorageAdapter } from "grammy"
import { Composer, GrammyError, MemorySessionStorage } from "grammy"
import type { BotCommand, BotCommandScope, Chat, Message } from "grammy/types"
import type { Result } from "neverthrow"
import { err, ok } from "neverthrow"
import z from "zod"
import { explicitReply, isFromPrivateChat } from "@/utils/chat"
import { fmt } from "@/utils/format"
import { KeyedQueue } from "@/utils/keyed-queue"
import { ephemeral, scheduleDelete } from "@/utils/messages"
import { withTimeout } from "@/utils/wait"
import type { CommandsCollection } from "./collection"
import type {
  AccessControl,
  AnyCommand,
  ArgumentMap,
  ArgumentOptions,
  Command,
  CommandArgs,
  CommandConversation,
  CommandReplyTo,
  CommandScope,
  CommandScopedContext,
  DefaultAccessControl,
  PermissionCheck,
  RepliedTo,
} from "./command"
import { commandTriggers, isAllowedInGroups, isAllowedInPrivate, isTypedArgumentOptions } from "./command"
import type { ManagedCommandsFlavor } from "./context"
import {
  type CommandAvailability,
  formatHelpFromPrivate,
  formatHelpInGroup,
  formatUsageFromPrivate,
  formatUsageInGroup,
  type GroupAvailability,
  HELP_TRIGGER,
  type HelpSection,
  isAvailable,
  sameMenu,
  toMenu,
} from "./help"

export type Hook<C extends Context, Params = unknown, TAccess extends AccessControl = DefaultAccessControl> = (
  params: Params & {
    context: CommandContext<C>
    command: AnyCommand<Context, TAccess>
  }
) => Promise<void>
export type InternalHook<C extends Context, Params = unknown, TAccess extends AccessControl = DefaultAccessControl> = (
  params: Params & {
    context: CommandContext<C>
    command: AnyCommand<Context, TAccess>
    conversation: CommandConversation
  }
) => Promise<void> | void
export type ManagedCommandsHooks<
  OC extends Context,
  C extends Context,
  TAccess extends AccessControl = DefaultAccessControl,
> = {
  /**
   * Called when a command is invoked in the wrong scope (e.g. a private-only command is invoked in a group)
   */
  wrongScope?: Hook<OC, unknown, TAccess>
  /**
   * Called when a user without the required permissions invokes a command
   */
  missingPermissions?: Hook<OC, unknown, TAccess>
  /**
   * Called before executing the command handler, can be used to implement custom pre-handler logic, for example logging or analytics
   */
  conversationBegin?: InternalHook<C, unknown, TAccess>
  /**
   * Called when an error is thrown in the command handler
   */
  handlerError?: InternalHook<C, { error: unknown }, TAccess>
  /**
   * Called after executing the command handler, can be used to implement custom post-handler logic, for example logging or analytics
   */
  conversationEnd?: InternalHook<C, unknown, TAccess>
  /**
   * A function to override what counts as a "Group Admin", by default it considers users with Telegram Chat Role of
   * "administrator" or "creator" as group admins, but you can override this to implement your own logic,
   *  for example by checking an external database of admins
   */
  overrideGroupAdminCheck?: (userId: number, chatId: number, context: OC) => Promise<boolean>
  /**
   * Called when a command is invoked, before any processing is done, can be used to implement custom logic that should
   * run before checking permissions or requirements, for example logging or analytics
   */
  commandMiddlewareStart?: Hook<OC, unknown, TAccess>
  /**
   * Called when a command is invoked, after the conversation has entered and the first update is fully processed
   * (i.e after `await ctx.conversation.enter()` returns)
   */
  commandMiddlewareEnd?: Hook<OC, unknown, TAccess>
}

/**
 * Decides whether the sender of an update may run a command.
 *
 * The same function decides both whether a command runs and what `/help` and the commands menu show, so they cannot
 * drift apart. To make that possible it must not look at the chat of the update to decide whether group admin
 * privileges apply: `/help` in private chat asks it about running group commands, and answers `isGroupAdmin`
 * hypothetically, since the bot cannot know in advance which groups the user administers.
 */
export type Authorize<OC extends Context, TAccess extends AccessControl = DefaultAccessControl> = (params: {
  /** The update being handled, to identify the user */
  context: CommandContext<OC>
  command: AnyCommand<Context, TAccess>
  /**
   * Whether the user is an admin of the group where the command would run (see `overrideGroupAdminCheck`), always
   * false outside of groups. Only call it when the answer matters: it may query Telegram.
   */
  isGroupAdmin: () => Promise<boolean>
  /** The built-in group admin check */
  check: () => Promise<PermissionCheck>
}) => Promise<TAccess["authorization"]>

type AuthorizeOptions<OC extends Context, TAccess extends AccessControl> = {
  /**
   * Decides whether the user may run a command, its result is passed to the handler as `authorization`.
   * Defaults to the built-in group admin check, which it receives as `check`.
   *
   * Required when {@link AccessControl} is extended, to read the additional `permissions` and build the `authorization`.
   */
  authorize: Authorize<OC, TAccess>
}

export interface IManagedCommandsOptions<
  OC extends Context,
  C extends Context,
  TAccess extends AccessControl = DefaultAccessControl,
> {
  /**
   * The storage adapter to use for persisting conversations.
   * - {@link https://grammy.dev/plugins/conversations#persisting-conversations conversations plugin documentation}
   * - {@link https://grammy.dev/plugins/session sessions documentation}
   * @default MemorySessionStorage
   */
  adapter?: ConversationStorage<OC, ConversationData>

  /**
   * Additional plugins to apply to the conversation inner composer.
   */
  plugins?: Middleware<C>[]

  /**
   * Hooks to execute on specific events
   */
  hooks?: ManagedCommandsHooks<OC, C, TAccess>

  /**
   * Keeps the Telegram commands menu of each user in line with the commands they can run, or `false` to leave the
   * menus alone. See {@link CommandsMenuOptions}.
   */
  menus?: CommandsMenuOptions<TAccess> | false
}

/** The menu last given to a user in a chat: their own commands, or `null` for the default menu of the chat type */
export type StoredCommandsMenu = { commands: BotCommand[] | null; checkedAt: number }

/**
 * Private chats and groups get a default menu with the commands anyone can run (the ones without `permissions`), and
 * group admins one that adds the commands open to them: Telegram itself knows who they are.
 *
 * The commands a user can run in a chat are computed with the same checks that gate their execution, and if they
 * differ from the default the user gets their own menu there. This happens when they write in private chat, but only
 * when they use a command in groups: ordinary messages in large groups cost nothing.
 */
export interface CommandsMenuOptions<TAccess extends AccessControl = DefaultAccessControl> {
  /**
   * Whether any group admin may run a command that has `permissions`, to list it in the default menu of group admins.
   * It must agree with `authorize`: the menus stay right if it does not, but every user who runs a command gets their
   * own. Commands limited by group allow/deny lists are never listed there.
   * @default the commands with `allowGroupAdmins`
   */
  isOpenToGroupAdmins?: (command: AnyCommand<Context, TAccess>) => boolean
  /**
   * Remembers the menu last given to each user in each chat, so that it is sent to Telegram only when it changes.
   *
   * A missing entry means the user has the default menu. Reads must reject when storage is unavailable. Entries with
   * `commands: null` may expire, but the others must stay so their custom menus can be removed.
   * @default MemorySessionStorage
   */
  storage?: StorageAdapter<StoredCommandsMenu>
  /**
   * How long a user's menu is trusted before it is computed again, to pick up changes in their permissions.
   * @default 1 hour
   */
  refreshAfterMs?: number
  /**
   * Waits for the menu to be updated before handling the rest of the update, instead of doing it in the background.
   * Meant for tests.
   * @default false
   */
  blocking?: boolean
  /**
   * How long to wait after updating a menu fails before trying again, separately for the default menus and for each
   * user in each chat. Longer if Telegram asks to wait longer.
   * @default 1 minute
   */
  retryAfterMs?: number
  /** Called when updating a menu fails, the menu is retried on a later update once {@link retryAfterMs} has passed */
  onError?: (error: unknown) => void
}

/** At most this many users are waiting to retry their menu, the ones that failed first are let go early */
const MAX_MENU_RETRY_WAITS = 10_000
/** When a menu update that failed can be tried again: `at`, or already at `allowedAt` if the user asks for it */
type MenuRetry = { at: number; allowedAt: number }
/** A storage that never answers must not hold back the later menu updates of the same user */
const MENU_STORAGE_TIMEOUT_MS = 2_000

export type ManagedCommandsOptions<
  OC extends Context,
  C extends Context,
  TAccess extends AccessControl = DefaultAccessControl,
> = IManagedCommandsOptions<OC, C, TAccess> &
  (DefaultAccessControl extends TAccess ? Partial<AuthorizeOptions<OC, TAccess>> : AuthorizeOptions<OC, TAccess>)

/**
 * A class to manage commands in a grammY bot, with support for argument parsing, permission handling, and hooks for various events.
 * You can create commands with specific triggers, arguments, and permissions, and the class will handle the parsing and execution of the commands, as well as checking permissions and executing hooks.
 *
 * To use, create an instance of the class and pass it as middleware to your bot. Then, use the `createCommand` method to add commands to the instance.
 * @example
 * ```ts
 * const commands = new ManagedCommands()
 * commands.createCommand({
 *   trigger: "ping",
 *   description: "Replies with pong",
 *   handler: async ({ context }) => {
 *     await context.reply("pong")
 *   },
 * })
 *
 * bot.use(commands)
 * ```
 *
 * @typeParam C The context type for the bot, used in the hooks and permission handler. Defaults to `Context`.
 * @typeParam TAccess The application-defined access control, see {@link AccessControl}
 * @see Command for the options available when creating a command
 */
export class ManagedCommands<
  OC extends ManagedCommandsFlavor<Context> = ManagedCommandsFlavor<Context>,
  C extends CommandScopedContext = CommandScopedContext,
  TAccess extends AccessControl = DefaultAccessControl,
> implements MiddlewareObj<OC>
{
  private composer = new Composer<OC>()
  private commands: Record<string, AnyCommand<Context, TAccess>[]> = {}
  private authorize: Authorize<OC, TAccess>
  private hooks: ManagedCommandsHooks<OC, C, TAccess>
  private adapter: ConversationStorage<OC, ConversationData>
  private registeredTriggers = new Set<string>()
  private menus: Required<CommandsMenuOptions<TAccess>> | null
  private defaultMenus: Promise<void> | null = null
  /** When the default menus can be tried again after failing */
  private defaultMenusRetryAt = 0
  /** When the menu of a user in a chat (`chat.id:from.id`) can be tried again after failing */
  private userMenuRetryAt = new Map<string, MenuRetry>()
  /** Updates the menu of a user in a chat one at a time, so that an older decision never overwrites a newer one */
  private userMenuUpdates = new KeyedQueue()
  private groupAdminChecks = new WeakMap<object, Promise<boolean>>()

  /**
   * Parses the `reply_to_message` field from the message object
   * @param msg The message object to parse
   * @param cmd The command object to check for requirement
   * @returns A Result containing the parsed `reply_to_message` or an error message
   */
  private static parseReplyTo<R extends CommandReplyTo, TAccess extends AccessControl>(
    msg: Message,
    cmd: Command<CommandArgs, R, CommandScope, Context, TAccess>
  ): Result<RepliedTo<R>, string> {
    const repliedTo = explicitReply(msg)
    if (cmd.reply === "required" && !repliedTo) {
      return err("This command requires a reply")
    }
    return ok((repliedTo ?? null) as RepliedTo<R>)
  }

  /**
   * Checks if a specific word is a valid argument for the given options, returns the correct parsed type of the argument.
   * @param value The single word (or words if last) to be parsed as an argument
   * @param argument The options object describing the argument
   * @returns a Result containing either the string or the parsed value from zod or undefined if not required and not
   * provided, or an error if either missing and required or the zod parsing fails in case of a typed argument
   */
  private static parseSingleArg(value: string | undefined, argument: ArgumentOptions) {
    const { key, optional } = argument
    if (!value) {
      if (optional) {
        return ok(undefined)
      } else {
        return err(`Missing argument: ${key}`)
      }
    } else {
      if (isTypedArgumentOptions(argument)) {
        const data = argument.type.safeParse(value)
        if (!data.success) return err(z.prettifyError(data.error))
        else return ok(data.data)
      }
      return ok(value)
    }
  }

  /**
   * Parses the arguments from the command message
   * @param msgText The message string to parse
   * @param cmd The command object to check for arguments requirement
   * @returns A Result containing the parsed arguments as an {@link ArgumentMap} or an error message
   */
  private static parseArgs<TAccess extends AccessControl>(
    msgText: string,
    cmd: Command<CommandArgs, CommandReplyTo, CommandScope, Context, TAccess>
  ): Result<ArgumentMap, string> {
    const args: ArgumentMap = {}
    if (!cmd.args || cmd.args.length === 0) return ok(args)
    const l = cmd.args.length
    const words = msgText.split(" ").slice(1)

    for (const [i, argument] of cmd.args.entries()) {
      const value = i === l - 1 ? words.slice(i).join(" ") : words[i]
      const res = ManagedCommands.parseSingleArg(value, argument)
      if (res.isErr()) return res
      args[argument.key] = res.value
    }

    return ok(args)
  }

  /**
   * Parses all required values for the command to be invoked
   * @param msg The message object to parse
   * @param cmd The command opbect to check for arguments and `reply_to_message` requirements
   * @returns A Result containing the parsed arguments and `reply_to_message`, see {@link Command}
   */
  private static parseCommand<R extends CommandReplyTo, TAccess extends AccessControl>(
    msg: Message,
    cmd: Command<CommandArgs, R, CommandScope, Context, TAccess>
  ): Result<{ args: ArgumentMap; repliedTo: RepliedTo<R> }, string[]> {
    const text = msg.text ?? msg.caption
    if (!text) return err(["Cannot parse arguments"])
    const args = ManagedCommands.parseArgs(text, cmd)
    const repliedTo = ManagedCommands.parseReplyTo(msg, cmd)
    if (args.isOk() && repliedTo.isOk()) {
      return ok({ args: args.value, repliedTo: repliedTo.value })
    }
    const errors: string[] = []
    if (args.isErr()) errors.push(args.error)
    if (repliedTo.isErr()) errors.push(repliedTo.error)
    return err(errors)
  }

  /**
   * Generate a unique ID for a command based on its trigger(s), used for conversation IDs.
   * @param cmd The command
   * @returns a unique ID for the command based on its trigger(s)
   */
  public static commandID<TAccess extends AccessControl>(cmd: AnyCommand<Context, TAccess>) {
    // only available characters in command triggers are a-z, 0-9 and _
    // https://core.telegram.org/bots/features#commands
    return typeof cmd.trigger === "string" ? cmd.trigger : cmd.trigger.join("-")
  }

  /**
   * Creates a new instance of ManagedCommands, which can be used as a middleware
   * @example
   * ```ts
   * const commands = new ManagedCommands()
   * commands.createCommand({
   *   trigger: "ping",
   *   description: "Replies with pong",
   *   handler: async ({ context }) => {
   *     await context.reply("pong")
   *   },
   * })
   *
   * bot.use(commands)
   * ```
   *
   * @param options The options to use for the ManagedCommands instance
   */
  constructor(options?: ManagedCommandsOptions<OC, C, TAccess>) {
    // without an `authorize` option, TAccess is the default and its authorization is the PermissionCheck
    this.authorize = options?.authorize ?? ((({ check }) => check()) as Authorize<OC, TAccess>)
    this.hooks = options?.hooks ?? {}
    this.adapter = options?.adapter ?? new MemorySessionStorage()
    this.menus =
      options?.menus === false
        ? null
        : {
            storage: options?.menus?.storage ?? new MemorySessionStorage<StoredCommandsMenu>(),
            refreshAfterMs: options?.menus?.refreshAfterMs ?? 60 * 60 * 1000,
            blocking: options?.menus?.blocking ?? false,
            retryAfterMs: options?.menus?.retryAfterMs ?? 60 * 1000,
            onError: options?.menus?.onError ?? (() => {}),
            isOpenToGroupAdmins:
              options?.menus?.isOpenToGroupAdmins ??
              ((cmd) => isAllowedInGroups(cmd) && cmd.permissions?.allowGroupAdmins === true),
          }
    // /help is handled below, no command can take its trigger
    this.registeredTriggers.add(HELP_TRIGGER)

    if (this.menus) {
      const { blocking } = this.menus
      this.composer.use(async (ctx, next) => {
        const defaults = this.setDefaultMenus(ctx.api)
        const user = this.mayNeedOwnMenu(ctx) ? this.syncUserMenu(ctx) : Promise.resolve()
        if (blocking) await Promise.all([defaults, user])
        return next()
      })
    }

    this.composer.use(
      conversations<OC, C>({
        storage: this.adapter,
        plugins: [
          hydrate<CommandScopedContext>(),
          hydrateReply,
          async (ctx, next) => {
            ctx.api.config.use(parseMode("MarkdownV2"))
            await next()
          },
          ...(options?.plugins ?? []),
        ],
      })
    )

    this.composer.command(HELP_TRIGGER, (ctx) => this.help(ctx))
  }

  public getCommands() {
    const cmds: AnyCommand<Context, TAccess>[] = []
    for (const collection in this.commands) {
      cmds.push(...this.commands[collection])
    }
    return cmds
  }

  private findCommand(trigger: string): AnyCommand<Context, TAccess> | undefined {
    return this.getCommands().find((cmd) => commandTriggers(cmd).includes(trigger))
  }

  /** Whether the command can run in this type of chat at all */
  private static isInScope<TAccess extends AccessControl>(
    command: AnyCommand<Context, TAccess>,
    chatType: Chat["type"]
  ): boolean {
    if (chatType === "private") return isAllowedInPrivate(command)
    if (chatType === "group" || chatType === "supergroup") return isAllowedInGroups(command)
    return false
  }

  /** Group allow/deny lists: whether the command is enabled in a group, whoever runs it */
  private static isEnabledInGroup<TAccess extends AccessControl>(
    command: AnyCommand<Context, TAccess>,
    chatId: number
  ): boolean {
    if (!isAllowedInGroups(command)) return false
    const { allowedGroupsId, excludedGroupsId } = command.permissions ?? {}
    if (allowedGroupsId && !allowedGroupsId.includes(chatId)) return false
    if (excludedGroupsId?.includes(chatId)) return false
    return true
  }

  /** Group allow/deny lists: whether there is any group where the command is enabled */
  private static isEnabledInSomeGroup<TAccess extends AccessControl>(command: AnyCommand<Context, TAccess>): boolean {
    if (!isAllowedInGroups(command)) return false
    const { allowedGroupsId, excludedGroupsId } = command.permissions ?? {}
    if (!allowedGroupsId) return true
    return allowedGroupsId.some((id) => !excludedGroupsId?.includes(id))
  }

  /** Whether the sender of the update is an admin of its group, asked to Telegram at most once per update */
  private isGroupAdminHere(ctx: OC): () => Promise<boolean> {
    return () => {
      const from = ctx.from
      const chat = ctx.chat
      if (!from || !chat || (chat.type !== "group" && chat.type !== "supergroup")) return Promise.resolve(false)
      let check = this.groupAdminChecks.get(ctx)
      if (!check) {
        check = this.hooks.overrideGroupAdminCheck
          ? this.hooks.overrideGroupAdminCheck(from.id, chat.id, ctx)
          : ctx.getChatMember(from.id).then(({ status }) => status === "administrator" || status === "creator")
        this.groupAdminChecks.set(ctx, check)
      }
      return check
    }
  }

  /** The built-in group admin check */
  private async checkPermissions(
    command: AnyCommand<Context, TAccess>,
    ctx: CommandContext<OC>,
    isGroupAdmin: () => Promise<boolean>
  ): Promise<PermissionCheck> {
    if (!command.permissions) return { allowed: true, via: "unrestricted" }
    if (!ctx.from) return { allowed: false }
    if (isAllowedInGroups(command) && command.permissions.allowGroupAdmins && (await isGroupAdmin()))
      return { allowed: true, via: "group_admin" }
    return { allowed: true, via: "unrestricted" }
  }

  private authorizeWith(
    command: AnyCommand<Context, TAccess>,
    ctx: CommandContext<OC>,
    isGroupAdmin: () => Promise<boolean>
  ): Promise<TAccess["authorization"]> {
    return this.authorize({
      context: ctx,
      command,
      isGroupAdmin,
      check: () => this.checkPermissions(command, ctx, isGroupAdmin),
    })
  }

  /**
   * The decision on running a command in the chat of the update, `null` when it is not enabled in that group.
   * Scope is checked separately, see {@link ManagedCommands.isInScope}.
   *
   * This is the only path to running a command, and `/help` and the menus use it too.
   * @param isGroupAdmin replaces the actual admin status of the user, to decide on a hypothetical one
   */
  private async decideHere(
    command: AnyCommand<Context, TAccess>,
    ctx: CommandContext<OC>,
    isGroupAdmin = this.isGroupAdminHere(ctx)
  ): Promise<TAccess["authorization"] | null> {
    const chat = ctx.chat
    if ((chat.type === "group" || chat.type === "supergroup") && !ManagedCommands.isEnabledInGroup(command, chat.id))
      return null
    return this.authorizeWith(command, ctx, isGroupAdmin)
  }

  /** Whether the sender of the update can run the command in the chat of the update, exactly as when invoking it */
  private async isAvailableHere(command: AnyCommand<Context, TAccess>, ctx: CommandContext<OC>): Promise<boolean> {
    if (!ManagedCommands.isInScope(command, ctx.chat.type)) return false
    try {
      return (await this.decideHere(command, ctx))?.allowed ?? false
    } catch {
      return false
    }
  }

  /**
   * Whether the sender of the update could run the command in a group, from anywhere (e.g. a private chat).
   *
   * Runs the same decision as {@link ManagedCommands.decideHere}, but as the bot doesn't know which groups the user
   * administers, it first decides as if they were not an admin, and if that is denied after asking, as if they were.
   */
  private async availabilityInGroups(
    command: AnyCommand<Context, TAccess>,
    ctx: CommandContext<OC>
  ): Promise<GroupAvailability> {
    if (!ManagedCommands.isEnabledInSomeGroup(command)) return "no"
    try {
      let asked = false
      const notAdmin = async () => {
        asked = true
        return false
      }
      if ((await this.authorizeWith(command, ctx, notAdmin)).allowed) return "yes"
      if (!asked) return "no"
      if ((await this.authorizeWith(command, ctx, async () => true)).allowed) return "if_group_admin"
      return "no"
    } catch {
      return "no"
    }
  }

  /** Where the sender of the update can run the command, as known from a private chat */
  private async availabilityFromPrivate(
    command: AnyCommand<Context, TAccess>,
    ctx: CommandContext<OC>
  ): Promise<CommandAvailability> {
    const [inPrivate, groups] = await Promise.all([
      isAllowedInPrivate(command) ? this.isAvailableHere(command, ctx) : false,
      this.availabilityInGroups(command, ctx),
    ])
    return { private: inPrivate, groups }
  }

  /** Commands grouped by collection, keeping those for which `evaluate` gives a value */
  private async sections<T>(
    evaluate: (cmd: AnyCommand<Context, TAccess>) => Promise<T | null>
  ): Promise<HelpSection<T>[]> {
    const sections = await Promise.all(
      Object.entries(this.commands).map(async ([collection, cmds]) => ({
        collection,
        entries: (await Promise.all(cmds.map(evaluate))).filter((e): e is Awaited<T> => e !== null),
      }))
    )
    return sections.filter((s) => s.entries.length > 0)
  }

  /**
   * The menu with the commands the sender of the update can run in its chat. Unlike `/help`, which hides what cannot
   * be decided right now, it throws: the result is remembered, and must not turn an outage into a denial.
   */
  private async menuHere(ctx: CommandContext<OC>, isGroupAdmin?: () => Promise<boolean>): Promise<BotCommand[]> {
    const available: AnyCommand<Context, TAccess>[] = []
    // one at a time, to stop at the first failure
    for (const cmd of this.getCommands()) {
      if (!ManagedCommands.isInScope(cmd, ctx.chat.type)) continue
      const decision = await this.decideHere(cmd, ctx, isGroupAdmin)
      if (decision?.unavailable)
        throw new Error(`Cannot decide on /${ManagedCommands.commandID(cmd)} for the commands menu`)
      if (decision?.allowed) available.push(cmd)
    }
    return toMenu(available)
  }

  /** The menu the sender of the update needs in its chat, `null` when the default one is right */
  private async ownMenuHere(ctx: CommandContext<OC>): Promise<BotCommand[] | null> {
    if (ctx.chat.type === "private") {
      const menu = await this.menuHere(ctx)
      return sameMenu(menu, this.defaultMenu("private")) ? null : menu
    }

    const asMember = await this.menuHere(ctx, async () => false)
    const asAdmin = await this.menuHere(ctx, async () => true)
    const ownAsMember = sameMenu(asMember, this.defaultMenu("group")) ? null : asMember
    const ownAsAdmin = sameMenu(asAdmin, this.defaultMenu("group_admin")) ? null : asAdmin
    // almost everyone: the defaults are right whether they are an admin or not, no need to ask Telegram
    if (!ownAsMember && !ownAsAdmin) return null
    return (await this.isGroupAdminHere(ctx)()) ? ownAsAdmin : ownAsMember
  }

  /** Whether an update is worth checking the menu of its sender, see {@link CommandsMenuOptions} */
  private mayNeedOwnMenu(ctx: OC): boolean {
    if (!ctx.message) return false
    // refreshes the menu on its own
    if (ctx.hasCommand(HELP_TRIGGER)) return false
    return isFromPrivateChat(ctx) || ctx.hasCommand([...this.registeredTriggers])
  }

  private async help(ctx: CommandContext<OC>) {
    const isPrivate = ctx.chat.type === "private"
    if (!ctx.from || ctx.chat.type === "channel") return
    // the user is looking for their commands, make sure their menu is up to date too
    if (this.menus) {
      const sync = this.syncUserMenu(ctx, true)
      if (this.menus.blocking) await sync
    }

    const reply = (text: string) => (isPrivate ? ctx.reply(text) : ephemeral(ctx, text))
    if (!isPrivate) await ctx.deleteMessage().catch(() => {})

    // an anonymous admin or a channel: `ctx.from` is a placeholder, with no permissions and nobody to answer privately
    if (!isPrivate && ctx.senderChat) {
      const notice = fmt(
        ({ n, code }) =>
          n`I can't tell who you are when you write anonymously. Send ${code`/help`} in private chat with me.`
      )
      void scheduleDelete(ctx.reply(notice))
      return
    }

    const trigger = ctx.match.trim().split(/\s+/)[0]?.replace(/^\//, "").toLowerCase()
    if (trigger) {
      const cmd = this.findCommand(trigger)
      const notFound = fmt(({ n, code }) => n`Command not found. See ${code`/help`} for the commands you can use.`)
      if (!cmd) return reply(notFound)
      if (isPrivate) {
        const availability = await this.availabilityFromPrivate(cmd, ctx)
        return reply(isAvailable(availability) ? formatUsageFromPrivate(cmd, availability) : notFound)
      }
      if (cmd.scope === "private") {
        const decision = await this.authorizeWith(cmd, ctx, async () => false).catch(() => null)
        return reply(decision?.allowed ? fmt(({ n }) => n`Use this command in a private chat with me.`) : notFound)
      }
      return reply((await this.isAvailableHere(cmd, ctx)) ? formatUsageInGroup(cmd) : notFound)
    }

    if (isPrivate) {
      const sections = await this.sections(async (cmd) => {
        const availability = await this.availabilityFromPrivate(cmd, ctx)
        return isAvailable(availability) ? { cmd, availability } : null
      })
      return reply(formatHelpFromPrivate(sections))
    }
    const sections = await this.sections(async (cmd) => ((await this.isAvailableHere(cmd, ctx)) ? cmd : null))
    return reply(formatHelpInGroup(sections))
  }

  /**
   * The menu for users who can run only the commands that anyone can run (the ones without `permissions`), and for
   * group admins also the ones open to them in every group.
   */
  private defaultMenu(audience: "private" | "group" | "group_admin"): BotCommand[] {
    // with an override, who Telegram shows the admins' menu to is not who counts as an admin
    const forAdmins = audience === "group_admin" && !this.hooks.overrideGroupAdminCheck
    return toMenu(
      this.getCommands().filter((cmd) => {
        if (audience === "private") return isAllowedInPrivate(cmd) && !cmd.permissions
        if (!isAllowedInGroups(cmd)) return false
        if (!cmd.permissions) return true
        const { allowedGroupsId, excludedGroupsId } = cmd.permissions
        return forAdmins && !allowedGroupsId && !excludedGroupsId && this.menus?.isOpenToGroupAdmins(cmd) === true
      })
    )
  }

  /** When a menu update that failed with `error` can be tried again. Telegram's own wait always holds. */
  private retryAfter(error: unknown): MenuRetry {
    const now = Date.now()
    const asked = error instanceof GrammyError ? (error.parameters.retry_after ?? 0) * 1000 : 0
    return { at: now + Math.max(this.menus?.retryAfterMs ?? 0, asked), allowedAt: now + asked }
  }

  /** Sets the default menus, once, retrying on a later update if it fails */
  private setDefaultMenus(api: Api): Promise<void> {
    if (!this.defaultMenus && Date.now() < this.defaultMenusRetryAt) return Promise.resolve()
    this.defaultMenus ??= Promise.allSettled([
      api.setMyCommands(this.defaultMenu("private"), { scope: { type: "all_private_chats" } }),
      api.setMyCommands(this.defaultMenu("group"), { scope: { type: "all_group_chats" } }),
      api.setMyCommands(this.defaultMenu("group_admin"), { scope: { type: "all_chat_administrators" } }),
    ]).then((results) => {
      const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []))
      if (!errors.length) return
      this.defaultMenus = null
      this.defaultMenusRetryAt = Math.max(...errors.map((error) => this.retryAfter(error).at))
      for (const error of errors) this.menus?.onError(error)
    })
    return this.defaultMenus
  }

  /**
   * Gives the sender of the update their own menu in its chat, if their commands differ from the default.
   * Never throws.
   * @param force recompute the menu even if it was checked recently or has just failed, and send it to Telegram even
   * if the saved one is the same: the saved one is wrong if the bot stopped before the storage had the latest
   */
  private async syncUserMenu(ctx: OC, force = false): Promise<void> {
    const { from, chat } = ctx
    if (!from || from.is_bot || !chat || chat.type === "channel") return
    const key = `${chat.id}:${from.id}`
    await this.userMenuUpdates.run(key, () => this.updateUserMenu(ctx, key, from.id, chat, force))
  }

  private async updateUserMenu(ctx: OC, key: string, userId: number, chat: Chat, force: boolean): Promise<void> {
    const menus = this.menus
    if (!menus) return
    const now = Date.now()
    const retry = this.userMenuRetryAt.get(key)
    if (retry) {
      if (now < (force ? retry.allowedAt : retry.at)) return
      this.userMenuRetryAt.delete(key)
    }

    try {
      const saved = await withTimeout(Promise.resolve(menus.storage.read(key)), MENU_STORAGE_TIMEOUT_MS)
      if (!force && saved && now - saved.checkedAt < menus.refreshAfterMs) return

      // the update may not be a command, but only its sender and chat are looked at
      const commands = await this.ownMenuHere(ctx as CommandContext<OC>)

      // without a saved menu, the user is assumed to have the default one
      if (force || !sameMenu(commands, saved?.commands ?? null)) {
        const scope: BotCommandScope =
          chat.type === "private"
            ? { type: "chat", chat_id: chat.id }
            : { type: "chat_member", chat_id: chat.id, user_id: userId }
        if (commands) await ctx.api.setMyCommands(commands, { scope })
        else await ctx.api.deleteMyCommands({ scope })
      }
      await withTimeout(
        Promise.resolve(menus.storage.write(key, { commands, checkedAt: now })),
        MENU_STORAGE_TIMEOUT_MS
      )
    } catch (error) {
      this.waitToRetryUserMenu(key, this.retryAfter(error))
      menus.onError(error)
    }
  }

  private waitToRetryUserMenu(key: string, retry: MenuRetry) {
    const waits = this.userMenuRetryAt
    if (waits.size >= MAX_MENU_RETRY_WAITS) {
      const now = Date.now()
      for (const [k, { at }] of waits) if (at <= now) waits.delete(k)
      // still full: let go of the oldest waits (a Map iterates in insertion order)
      for (const k of waits.keys()) {
        if (waits.size < MAX_MENU_RETRY_WAITS) break
        waits.delete(k)
      }
    }
    waits.delete(key)
    waits.set(key, retry)
  }

  /**
   * Creates a new command and adds it to the list of commands
   * @param cmd The options for the command to create, see {@link Command}
   * @returns The ManagedCommands instance for chaining
   */
  createCommand<const A extends CommandArgs, const R extends CommandReplyTo, const S extends CommandScope>(
    cmd: Command<A, R, S, Context, TAccess>,
    collection: string = "default"
  ): this {
    const triggers = Array.isArray(cmd.trigger) ? cmd.trigger : [cmd.trigger]
    for (const trigger of triggers) {
      if (this.registeredTriggers.has(trigger)) {
        throw new Error(
          `[ManagedCommands] Trigger '${trigger}' is already registered (aliases: [${triggers.join(", ")}])`
        )
      }
      this.registeredTriggers.add(trigger)
    }

    cmd.scope = cmd.scope ?? ("both" as S) // default to both
    this.commands[collection] = this.commands[collection] ?? []
    this.commands[collection].push(cmd)
    // TODO: rethink sorting
    // this.commands.sort((a, b) => a.trigger.localeCompare(b.trigger)) // sort the commands by alphabetical order of the trigger
    const id = ManagedCommands.commandID(cmd)

    // create a conversation that handles the command execution
    this.composer.use(
      createConversation(
        async (
          conv: CommandConversation<S>,
          ctx: CommandScopedContext<S>,
          args: ArgumentMap<A>,
          repliedTo: RepliedTo<R>,
          authorization: TAccess["authorization"]
        ) => {
          const hookParams: Parameters<InternalHook<C, unknown, TAccess>>[0] = {
            context: ctx as CommandContext<C>,
            command: cmd,
            // We cast the conversation type to unknown cause hooks cannot be aware of the scope of the specific command
            conversation: conv as unknown as CommandConversation,
          }

          if (this.hooks.conversationBegin) await this.hooks.conversationBegin(hookParams)

          // execute the handler
          await cmd
            .handler({
              context: ctx,
              conversation: conv,
              args: args as ArgumentMap<A>,
              repliedTo,
              authorization,
            })
            .catch(async (error) => {
              // errors should be handled by the hook, if not rethrow them to avoid silent failures
              if (this.hooks.handlerError) await this.hooks.handlerError({ ...hookParams, error })
              else throw error
            })

          if (this.hooks.conversationEnd) await this.hooks.conversationEnd(hookParams)
        },
        { id }
      )
    )
    this.composer.command(cmd.trigger, async (ctx) => {
      if (this.hooks.commandMiddlewareStart) await this.hooks.commandMiddlewareStart({ context: ctx, command: cmd })

      // silently delete the command call if the scope is invalid
      const isPrivate = isFromPrivateChat(ctx)
      if (!ManagedCommands.isInScope(cmd, ctx.chat.type)) {
        if (this.hooks.wrongScope) await this.hooks.wrongScope({ context: ctx, command: cmd })
        return
      }

      // delete the command call if the user is not allowed to use it
      const authorization = await this.decideHere(cmd, ctx)
      if (!authorization?.allowed) {
        if (this.hooks.missingPermissions) await this.hooks.missingPermissions({ context: ctx, command: cmd })
        return
      }

      // check for the requirements in the command invocation
      const requirements = ManagedCommands.parseCommand(ctx.msg, cmd)
      if (requirements.isErr()) {
        // Command messages that don't meet requirements
        // AND are sent in a group/supergroup are deleted from here because
        // they don't reach command handler so they would remain in chat.
        // In private chats we keep them, we don't care
        if (!isPrivate) await ctx.deleteMessage().catch(() => {})

        if (!isPrivate) {
          await ephemeral(
            ctx,
            fmt(({ b, code }) => [
              `Error:`,
              b`${requirements.error.join("\n")}`,
              `\nSee usage with:`,
              code`/help ${Array.isArray(cmd.trigger) ? cmd.trigger[0] : cmd.trigger}`,
            ])
          )
          return
        }

        await ctx.reply(
          fmt(({ b, code }) => [
            `Error:`,
            b`${requirements.error.join("\n")}`,
            `\nSee usage with:`,
            code`/help ${Array.isArray(cmd.trigger) ? cmd.trigger[0] : cmd.trigger}`,
          ])
        )
        return
      }

      const { args, repliedTo } = requirements.value

      // enter the conversation that handles the command execution
      await ctx.conversation.enter(id, args, repliedTo, authorization)
      if (this.hooks.commandMiddlewareEnd) await this.hooks.commandMiddlewareEnd({ context: ctx, command: cmd })
    })
    return this
  }

  /**
   * Adds all the commands from a CommandsCollection to the ManagedCommands instance
   * @param collection The CommandsCollection to add
   * @returns The ManagedCommands instance for chaining
   * @example
   * ```ts
   * const collection = new CommandsCollection()
   *   .createCommand({
   *     trigger: "ping",
   *     description: "Replies with pong",
   *     handler: async ({ context }) => {
   *       await context.reply("pong")
   *     },
   *   })
   *
   * const commands = new ManagedCommands()
   * commands.withCollection(collection)
   *
   * bot.use(commands)
   * ```
   */
  withCollection(...collections: CommandsCollection<TAccess>[]): this {
    collections.forEach((c) => {
      c.flush().forEach((cmd) => {
        this.createCommand(cmd, c.name)
      })
    })
    return this
  }

  /**
   * @deprecated For internal use in grammY, do not call this method directly.
   * Pass the instance of ManagedCommands to the bot instead.
   * @example
   * const commands = new ManagedCommands();
   * bot.use(commands);
   * @returns The middleware function to be used in the bot
   */
  middleware() {
    return this.composer.middleware()
  }
}
