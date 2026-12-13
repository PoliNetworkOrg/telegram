import { PERMISSION } from "@/access/catalog"
import type { CommandAccess } from "@/commands/access"
import { CommandsCollection } from "@/lib/managed-commands"
import { logger } from "@/logger"
import { Moderation, moderatorFor } from "@/modules/moderation"
import { duration } from "@/utils/duration"
import { fmt } from "@/utils/format"
import { ephemeral } from "@/utils/messages"
import { getTelegramId } from "@/utils/telegram-id"
import { numberOrString } from "@/utils/types"
import { getOverloadUser, getUser } from "@/utils/users"

export const mute = new CommandsCollection<CommandAccess>("Muting")
  .createCommand({
    trigger: "tmute",
    args: [
      {
        key: "duration",
        type: duration.zod,
        optional: false,
        description: `How long to mute the user. ${duration.formatDesc}`,
      },
      {
        key: "reasonOrUser",
        optional: true,
        description:
          "If the message is a reply, this argument is the reason. Otherwise, it's the username or user id of the user to mute",
        type: numberOrString,
      },
      { key: "reason", optional: true, description: "Optional reason to mute the user" },
    ],
    description: "Temporary mute a user from a group",
    scope: "group",
    reply: "optional",
    permissions: {
      requiredPermissions: [PERMISSION.moderate],
      allowTelegramChatAdmins: true,
    },
    handler: async ({ args, context, repliedTo, authorization }) => {
      const userOverload = await getOverloadUser(context, repliedTo, args.reasonOrUser, args.reason)
      if (userOverload.isErr()) {
        void ephemeral(
          context,
          repliedTo
            ? fmt(({ n }) => n`There was an error`)
            : fmt(({ n }) => n`Target user not found, please try replying to their message`)
        )
        logger.error({ args, repliedTo }, `TMUTE: ${userOverload.error}`)
        return
      }

      const { user, reason } = userOverload.value

      const res = await Moderation.mute(
        user,
        context.chat,
        moderatorFor(context.from, authorization),
        args.duration,
        repliedTo ? [repliedTo] : undefined,
        reason
      )
      if (res.isErr()) void ephemeral(context, res.error.fmtError)
    },
  })
  .createCommand({
    trigger: "mute",
    args: [
      {
        key: "reasonOrUser",
        optional: true,
        description:
          "If the message is a reply, this argument is the reason. Otherwise, it's the username or user id of the user to mute",
        type: numberOrString,
      },
      { key: "reason", optional: true, description: "Optional reason to mute the user" },
    ],
    description: "Permanently mute a user from a group",
    scope: "group",
    reply: "optional",
    permissions: {
      requiredPermissions: [PERMISSION.moderate],
      allowTelegramChatAdmins: true,
    },
    handler: async ({ args, context, repliedTo, authorization }) => {
      const userOverload = await getOverloadUser(context, repliedTo, args.reasonOrUser, args.reason)
      if (userOverload.isErr()) {
        void ephemeral(
          context,
          repliedTo
            ? fmt(({ n }) => n`There was an error`)
            : fmt(({ n }) => n`Target user not found, please try replying to their message`)
        )
        logger.error({ args, repliedTo }, `MUTE: ${userOverload.error}`)
        return
      }

      const { user, reason } = userOverload.value

      const res = await Moderation.mute(
        user,
        context.chat,
        moderatorFor(context.from, authorization),
        null,
        repliedTo ? [repliedTo] : undefined,
        reason
      )
      if (res.isErr()) void ephemeral(context, res.error.fmtError)
    },
  })
  .createCommand({
    trigger: "unmute",
    args: [{ key: "username", type: numberOrString, description: "Username (or user id) to unmute" }],
    description: "Unmute a user from a group",
    scope: "group",
    permissions: {
      requiredPermissions: [PERMISSION.moderate],
      allowTelegramChatAdmins: true,
    },
    handler: async ({ args, context, authorization }) => {
      const userId: number | null =
        typeof args.username === "string" ? await getTelegramId(args.username.replaceAll("@", "")) : args.username
      if (!userId) {
        logger.debug(`unmute: no userId for username ${args.username}`)
        await ephemeral(
          context,
          fmt(({ b }) => b`@${context.from.username} user not found`)
        )
        return
      }

      const user = await getUser(userId, context)
      if (!user) {
        void ephemeral(
          context,
          fmt(({ n }) => n`Error: cannot find this user`)
        )
        logger.error({ userId }, "UNMUTE: cannot retrieve the user")
        return
      }

      const res = await Moderation.unmute(user, context.chat, moderatorFor(context.from, authorization))
      if (res.isErr()) void ephemeral(context, res.error.fmtError)
    },
  })
