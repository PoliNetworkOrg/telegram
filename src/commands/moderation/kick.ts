import { PERMISSION } from "@/access/catalog"
import type { CommandAccess } from "@/commands/access"
import { CommandsCollection } from "@/lib/managed-commands"
import { logger } from "@/logger"
import { Moderation, moderatorFor } from "@/modules/moderation"
import { ephemeral } from "@/utils/messages"
import { numberOrString } from "@/utils/types"
import { getOverloadUser } from "@/utils/users"

export const kick = new CommandsCollection<CommandAccess>("Kicking").createCommand({
  trigger: "kick",
  args: [
    {
      key: "reasonOrUser",
      optional: true,
      description:
        "If the message is a reply, this argument is the reason. Otherwise, it's the username or user id of the user to kick",
      type: numberOrString,
    },
    { key: "reason", optional: true, description: "Optional reason to kick the user" },
  ],
  description: "Kick a user from a group",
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

      logger.error({ args, repliedTo }, `KICK: ${userOverload.error}`)
      return
    }

    const { user, reason } = userOverload.value

    const res = await Moderation.kick(
      user,
      context.chat,
      moderatorFor(context.from, authorization),
      repliedTo ? [repliedTo] : undefined,
      reason
    )
    if (res.isErr()) void ephemeral(context, res.error.fmtError)
  },
})
