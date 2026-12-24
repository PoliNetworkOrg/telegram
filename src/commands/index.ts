import type { ConversationData, VersionedState } from "@grammyjs/conversations"
import { Point } from "@influxdata/influxdb-client"
import { type CommandScopedContext, ManagedCommands, type StoredCommandsMenu } from "@/lib/managed-commands"
import { RedisFallbackAdapter } from "@/lib/redis-fallback-adapter"
import { logger } from "@/logger"
import { modules } from "@/modules"
import type { TelemetryContextFlavor } from "@/modules/telemetry"
import { toExceptionLog } from "@/modules/tg-logger/types"
import { redis } from "@/redis"
import { fmt } from "@/utils/format"
import { ephemeral } from "@/utils/messages"
import type { Context } from "@/utils/types"
import { printCtxFrom } from "@/utils/users"
import { authorizeCommand, type CommandAccess, isOpenToGroupAdmins } from "./access"
import { invite } from "./invite"
import { management } from "./management"
import { moderation } from "./moderation"
import { pin } from "./pin"
import { report } from "./report"
import { search } from "./search"
import { testrich } from "./test/rich"

const adapter = new RedisFallbackAdapter<VersionedState<ConversationData>>({
  redis,
  prefix: "conv",
  logger,
})

const menuStorage = new RedisFallbackAdapter<StoredCommandsMenu>({
  redis,
  prefix: "managed-commands:menus",
  // a missing entry is taken as the default menu: a custom one must never be forgotten, or it could not be removed
  requireRedisForRead: true,
  ttl: ({ commands }) => (commands ? Number.POSITIVE_INFINITY : 60 * 60 * 24 * 30),
  logger,
})

type ConversationContext = TelemetryContextFlavor<CommandScopedContext>

export const commands = new ManagedCommands<Context, ConversationContext, CommandAccess>({
  adapter,
  menus: {
    storage: menuStorage,
    refreshAfterMs: 60 * 60 * 1000,
    isOpenToGroupAdmins,
    onError: (error) => logger.warn({ error }, "[ManagedCommands] could not update the commands menu"),
  },
  plugins: [
    (ctx, next) => {
      ctx.point = new Point("command_execution")
      return next()
    },
  ],
  hooks: {
    wrongScope: async ({ context, command }) => {
      await context.deleteMessage().catch(() => {})
      logger.info(
        `[ManagedCommands] Command '/${command.trigger}' with scope '${command.scope}' invoked by ${printCtxFrom(context)} in a '${context.chat.type}' chat`
      )
      void ephemeral(
        context,
        fmt(
          ({ n }) =>
            n`This command must be run in ${command.scope === "private" ? "private chat with the bot" : "groups"}.`
        )
      )
    },
    missingPermissions: async ({ context, command }) => {
      await context.deleteMessage().catch(() => {})
      logger.info(
        { command_permissions: command.permissions },
        `[ManagedCommands] Command '/${command.trigger}' invoked by ${printCtxFrom(context)} without permissions`
      )
      // Inform the user of restricted access

      void ephemeral(
        context,
        fmt(({ n }) => n`You are not allowed to execute this command`)
      )
    },
    conversationBegin: async ({ context, command, conversation }) => {
      const now = await conversation.now()
      context.point
        .tag("command", ManagedCommands.commandID(command))
        .tag("chat_type", context.chat.type)
        .stringField("invoked_by", context.from.id.toString(10))
        .stringField("invoked_from", context.chat.id.toString(10))
        .timestamp(new Date(now))
      context.stackTimes = { ...context.stackTimes, managedCommands: now }
      if (context.chat.type !== "private") {
        // silently delete the command trigger if the command is used in a group, to reduce noise
        await context.deleteMessage().catch(() => {})
      }
    },
    handlerError: async ({ context, command, error }) => {
      context.point.tag("error", "UNKNOWN").stringField("error", String(error))
      logger.error({ error }, `[ManagedCommands] Error in handler for command '/${command.trigger}'`)
      await modules
        .get("tgLogger")
        .exception(toExceptionLog(error), "managedCommands.handlerError() -- command handler")
        .catch(() => {})
      // TODO: we should figure out what to tell the user, maybe if we have some telemetry we can produce an error report id here?
      await context.reply(`An error occurred: ${String(error)}`).catch(() => {})
    },
    conversationEnd: async ({ context, command, conversation }) => {
      logger.debug(
        `[ManagedCommands] ${ManagedCommands.commandID(command)} execution finished for ${printCtxFrom(context)}`
      )
      context.point.intField("duration", (await conversation.now()) - context.stackTimes.managedCommands)
      modules.get("influx").writePoint(context.point)
    },
    commandMiddlewareStart: async ({ context, command }) => {
      context.stackTimes = { managedCommands: Date.now() }
      context.point.tag("command", ManagedCommands.commandID(command)).tag("chat_type", context.chat.type)
    },
    commandMiddlewareEnd: async ({ context, command }) => {
      logger.debug(`[ManagedCommands] Command '/${command.trigger}' invoked by ${printCtxFrom(context)}`)
      context.point.intField("managed_commands_duration", Date.now() - context.stackTimes.managedCommands)
    },
  },
  authorize: authorizeCommand,
})
  .createCommand({
    trigger: "ping",
    scope: "private",
    description: "Replies with pong",
    handler: async ({ context }) => {
      await context.reply("pong")
    },
  })
  .createCommand({
    trigger: "start",
    scope: "private",
    description: "Start the bot",
    handler: async ({ context }) => {
      await context.reply(
        fmt(
          ({ n }) => [
            n`Welcome to PoliNetwork! 💙`,
            n`I'm here to help you navigate the network and our services.\n`,
            n`🔍 /search [keyword]`,
            n`Find specific groups, bots, or tools.\n`,
            n`🚩 /report`,
            n`Reply to a message with this command to notify our team about spam or issues.\n`,
            n`Glad to have you with us!`,
          ],
          { sep: "\n" }
        )
      )
    },
  })
  .withCollection(report, search, management, moderation, pin, invite, testrich)
