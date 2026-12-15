import { PERMISSION } from "@/access/catalog"
import type { CommandAccess } from "@/commands/access"
import { CommandsCollection } from "@/lib/managed-commands"
import { logger } from "@/logger"
import { fmt } from "@/utils/format"
import { getForwardedIdentity } from "@/utils/forwarded-identity"
import { getTelegramId } from "@/utils/telegram-id"

export const userid = new CommandsCollection<CommandAccess>("User IDs").createCommand({
  trigger: "userid",
  scope: "private",
  description: "Gets the ID of a username, or of the sender of a forwarded message (reply to it)",
  args: [{ key: "username", description: "The username to get the ID of", optional: true }],
  reply: "optional",
  // Open to everyone before the IdP migration; RFC v3 §10.2 restricts it.
  permissions: { requiredPermissions: [PERMISSION.usersRead] },
  handler: async ({ context, args, repliedTo }) => {
    // An explicit username always takes priority, even when replying to a message
    if (args.username) {
      const username = args.username.replace("@", "")
      const id = await getTelegramId(username)
      if (!id) {
        logger.warn(`[/userid] username @${username} not in our cache`)
        await context.reply(fmt(({ u }) => u`Username @${username} not in our cache`))
        return
      }

      await context.reply(fmt(({ code }) => [`Username: @${username}`, `\nid:`, code`${id}`]))
      return
    }

    if (!repliedTo) {
      await context.reply(fmt(({ n }) => n`Usage: /userid <username>, or reply to a forwarded message with /userid`))
      return
    }

    if (!repliedTo.forward_origin) {
      await context.reply(fmt(({ n }) => n`The message you replied to is not a forwarded message`))
      return
    }

    const identity = getForwardedIdentity(repliedTo.forward_origin)
    if (identity.kind === "hidden_user") {
      await context.reply(
        fmt(({ n }) => n`${identity.name} hides their account when forwarding, so their ID is not available`)
      )
      return
    }

    const label = identity.kind === "user" ? identity.name : (identity.title ?? "Chat")
    await context.reply(fmt(({ code }) => [`${label}`, `\nid:`, code`${identity.id}`]))
  },
})
