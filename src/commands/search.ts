import { InlineKeyboard } from "grammy"
import { serviceBackend } from "@/backend"
import type { CommandAccess } from "@/commands/access"
import { CommandsCollection } from "@/lib/managed-commands"
import { isFromGroupChat } from "@/utils/chat"
import { fmt, fmtUser } from "@/utils/format"
import { ephemeral } from "@/utils/messages"

const LIMIT = 9

type Group = Awaited<ReturnType<typeof serviceBackend.tg.groups.search.query>>["groups"][number]
type LinkedGroup = Group & { link: string }

export const search = new CommandsCollection<CommandAccess>().createCommand({
  trigger: "search",
  scope: "both",
  description: "Search groups by title",
  args: [{ key: "query", optional: false, description: "Search query" }],
  reply: "optional",
  handler: async ({ context, args, repliedTo }) => {
    const res = await serviceBackend.tg.groups.search.query({ query: args.query, limit: LIMIT })
    if (res.count === 0) {
      // only the requester sees it in groups
      await ephemeral(
        context,
        fmt(({ n, b, i, code }) => [b`🔎 Group Search`, n`${i`Query:`} ${code`${args.query}`}`, b`❌ No results`], {
          sep: "\n",
        }),
        {
          link_preview_options: { is_disabled: true },
          reply_parameters: repliedTo ? { message_id: repliedTo.message_id } : undefined,
        }
      )
      return
    }

    const noInviteLink = res.groups.filter((g) => g.link === null)
    const reply = fmt(
      ({ n, b, i, code }) => [
        b`🔎 Group Search`,
        // in code, so that Telegram does not turn the query into links
        n`${i`Query:`} ${code`${args.query}`}`,
        isFromGroupChat(context) ? n`${i`Requested by:`} ${fmtUser(context.from)}` : undefined,
        n`${i`Count:`} ${b`${res.count}`} (max ${LIMIT})`,
        ...(noInviteLink.length ? [b`\nGroups without invite link:`, ...noInviteLink.map((g) => n`- ${g.title}`)] : []),
      ],
      {
        sep: "\n",
      }
    )

    const inlineKeyboard = new InlineKeyboard()
    res.groups
      .filter((g): g is LinkedGroup => g.link !== null)
      .forEach((g, i) => {
        if (i % 3 === 0) inlineKeyboard.row()
        inlineKeyboard.url(g.title, g.link)
      })

    await context.reply(reply, {
      link_preview_options: { is_disabled: true },
      reply_markup: inlineKeyboard,
      reply_parameters: repliedTo ? { message_id: repliedTo.message_id } : undefined,
    })
  },
})
