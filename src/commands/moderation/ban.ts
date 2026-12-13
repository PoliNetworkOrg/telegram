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

export const ban = new CommandsCollection<CommandAccess>("Banning")
  .createCommand({
    trigger: "ban",
    args: [
      {
        key: "reasonOrUser",
        optional: true,
        description:
          "If the message is a reply, this argument is the reason. Otherwise, it's the username or user id of the user to ban",
        type: numberOrString,
      },
      { key: "reason", optional: true, description: "Optional reason to ban the user" },
    ],
    description: "Permanently ban a user from a group",
    scope: "group",
    reply: "optional",
    permissions: {
      requiredPermissions: [PERMISSION.moderate],
      allowTelegramChatAdmins: true,
    },
    handler: async ({ args, context, repliedTo, authorization }) => {
      const userOverload = await getOverloadUser(context, repliedTo, args.reasonOrUser, args.reason)
      if (userOverload.isErr()) {
        const text = repliedTo ? "There was an error" : "Target user not found, please try replying to their message"
        void ephemeral(context, text)

        logger.error({ args, repliedTo }, `BAN: ${userOverload.error}`)
        return
      }

      const { user, reason } = userOverload.value

      const res = await Moderation.ban(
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
    trigger: "tban",
    args: [
      {
        key: "duration",
        type: duration.zod,
        optional: false,
        description: `How long to ban the user. ${duration.formatDesc}`,
      },
      {
        key: "reasonOrUser",
        optional: true,
        description:
          "If the message is a reply, this argument is the reason. Otherwise, it's the username or user id of the user to ban",
        type: numberOrString,
      },
      { key: "reason", optional: true, description: "Optional reason to ban the user" },
    ],
    description: "Temporary ban a user from a group",
    scope: "group",
    reply: "optional",
    permissions: {
      requiredPermissions: [PERMISSION.moderate],
      allowTelegramChatAdmins: true,
    },
    handler: async ({ args, context, repliedTo, authorization }) => {
      const userOverload = await getOverloadUser(context, repliedTo, args.reasonOrUser, args.reason)
      if (userOverload.isErr()) {
        const text = repliedTo ? "There was an error" : "Target user not found, please try replying to their message"
        void ephemeral(context, text)

        logger.error({ args, repliedTo }, `TBAN: ${userOverload.error}`)
        return
      }

      const { user, reason } = userOverload.value

      const res = await Moderation.ban(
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
    trigger: "unban",
    args: [{ key: "username", type: numberOrString, description: "Username (or user id) to unban" }],
    description: "Unban a user from a group",
    scope: "group",
    permissions: {
      requiredPermissions: [PERMISSION.moderate],
      allowTelegramChatAdmins: true,
    },
    handler: async ({ args, context, authorization }) => {
      const userId: number | null =
        typeof args.username === "string" ? await getTelegramId(args.username.replaceAll("@", "")) : args.username

      if (!userId) {
        logger.debug(`unban: no userId for username ${args.username}`)
        return void ephemeral(
          context,
          fmt(({ b }) => b`@${context.from.username} user not found`)
        )
      }

      const user = await getUser(userId, context)
      if (!user) {
        logger.error({ userId }, "UNBAN: cannot retrieve the user")
        return void ephemeral(
          context,
          fmt(({ n }) => [n`Error: cannot find this user`])
        )
      }

      const res = await Moderation.unban(user, context.chat, moderatorFor(context.from, authorization))
      if (res.isErr()) void ephemeral(context, res.error.fmtError)
    },
  })
