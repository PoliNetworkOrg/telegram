import type { Context } from "grammy"
import type { Message, User } from "grammy/types"
import { authorizeAction, type Decision, PERMISSION, type Permission } from "@/access"
import { backendFor } from "@/backend"
import { type CallbackCtx, MenuGenerator } from "@/lib/menu"
import { logger } from "@/logger"
import { fmt, fmtChat, fmtDate, fmtUser } from "@/utils/format"
import { modules } from ".."
import { Moderation, moderatorFor } from "../moderation"

export type Report = {
  message: Message & { from: User }
  reporter: User
}

/**
 * Generate the initial text for a user report notification.
 *
 * @param report - The report data including message and reporter.
 * @param invite_link - An "optional" chat invite link to format the chat as link.
 * @returns A formatted string describing the report.
 */
export const getReportText = (report: Report, invite_link: string | undefined) =>
  fmt(
    ({ n, b }) => [
      b`⚠️ User Report`,
      n`${b`Group:`} ${fmtChat(report.message.chat, invite_link)}`,
      n`${b`Target:`} ${fmtUser(report.message.from)}`,
      n`${b`Reporter:`} ${fmtUser(report.reporter)}`,
    ],
    { sep: "\n" }
  )

/**
 * Edit an existing report message to mark it as resolved.
 * Updates the original message and appends resolution details and removes the menu.
 * Never throws: the action has already run, so a message that cannot be edited must not make it look failed.
 *
 * @typeParam C - The bot context type (extends grammy Context).
 *
 * @param report - {@link Report}
 * @param ctx - The callback context from the menu action.
 * @param actionText - A short description of the action taken, appended to the message.
 *
 * @returns A promise that resolves when the message has been edited.
 */
async function editReportMessage<C extends Context>(report: Report, ctx: CallbackCtx<C>, actionText: string) {
  try {
    const { invite_link } = await ctx.api.getChat(report.message.chat.id)
    const reportText = getReportText(report, invite_link)
    await ctx.editMessageText(
      fmt(
        ({ b, n, skip }) => [
          skip`${reportText}`,
          n`--------------------------------`,
          n`✅ Resolved by ${fmtUser(ctx.from)}`,
          n`${b`Action:`} ${actionText}`,
          n`${b`Date:`} ${fmtDate(new Date())}`,
        ],
        { sep: "\n" }
      ),

      { reply_markup: undefined, link_preview_options: { is_disabled: true } }
    )
  } catch (error) {
    logger.warn({ err: error }, "[REPORT] Cannot record the resolution on the report message")
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {})
  }
}

const RESOLVED = { deleteData: true }
const NOT_ALLOWED = { feedback: "❌ You don't have enough permissions" }

/** RFC v3 §10.2: each report-menu action needs its own permission. */
function authorizeReportAction(ctx: CallbackCtx<Context>, button: string, permission: Permission): Promise<Decision> {
  return authorizeAction({
    check: `report_menu:${button}`,
    actorId: ctx.from.id,
    backend: backendFor(ctx.from),
    required: [permission],
  })
}

/**
 * Interactive menu for handling user reports.
 *
 * Provides buttons to ignore, delete the message,
 * kick, ban, or (future) ban all reported user.
 *
 * @param report - {@link Report}
 */
export const reportMenu = MenuGenerator.getInstance<Context>().create<Report>(
  "report-command",
  [
    [
      {
        text: "✅ Ignore",
        action: "ignore_report",
        cb: async ({ data, ctx }) => {
          await editReportMessage(data, ctx, "✅ Ignore")
          return RESOLVED
        },
      },
      {
        text: "🗑 Del",
        action: "delete_message",
        cb: async ({ data, ctx }) => {
          if (!(await authorizeReportAction(ctx, "del", PERMISSION.messagesDelete)).allowed) return NOT_ALLOWED
          const res = await Moderation.deleteMessages([data.message], ctx.from, "[REPORT] resolved with delete")
          if (res.isErr())
            return {
              feedback: {
                DELETE_ERROR: "❌ There was an error deleting the message(s)",
                NOT_FOUND: "☑️ Message(s) already deleted or unreachable",
                TOO_OLD: "⏳ Message older than 48h, bots cannot delete it: delete it manually",
              }[res.error],
            }

          await editReportMessage(data, ctx, "🗑 Delete")
          return RESOLVED
        },
      },
    ],
    [
      {
        text: "👢 Kick",
        action: "kick",
        cb: async ({ data, ctx }) => {
          const authorization = await authorizeReportAction(ctx, "kick", PERMISSION.moderate)
          if (!authorization.allowed) return NOT_ALLOWED
          const res = await Moderation.kick(
            data.message.from,
            data.message.chat,
            moderatorFor(ctx.from, authorization),
            [data.message],
            "[REPORT] resolved with kick"
          )
          if (res.isErr())
            return {
              feedback: `❌ ${res.error.strError}`,
            }

          await editReportMessage(data, ctx, "👢 Kick")
          return RESOLVED
        },
      },
      {
        text: "🚫 Ban",
        action: "ban",
        cb: async ({ data, ctx }) => {
          const authorization = await authorizeReportAction(ctx, "ban", PERMISSION.moderate)
          if (!authorization.allowed) return NOT_ALLOWED
          const res = await Moderation.ban(
            data.message.from,
            data.message.chat,
            moderatorFor(ctx.from, authorization),
            null,
            [data.message],
            "[REPORT] resolved with ban"
          )
          if (res.isErr())
            return {
              feedback: `❌ ${res.error.strError}`,
            }

          await editReportMessage(data, ctx, "🚫 Ban")
          return RESOLVED
        },
      },
    ],
    [
      {
        text: "🚨 Start BAN ALL 🚨",
        action: "ban_all",
        cb: async ({ data, ctx }) => {
          const authorization = await authorizeReportAction(ctx, "ban_all", PERMISSION.moderateGlobal)
          if (!authorization.allowed) return NOT_ALLOWED
          await ctx.api.deleteMessage(data.message.chat.id, data.message.message_id).catch(() => {})
          const result = await modules.get("tgLogger").banAll(
            data.message.from,
            moderatorFor(ctx.from, authorization),
            "BAN",
            "report_menu",
            `Started after report by ${data.reporter.username ?? data.reporter.id}`,
            // the same report can never start two network bans, not even across restarts
            `report-${ctx.callbackQuery.message?.message_id ?? ctx.callbackQuery.id}`
          )
          if (!result.started) return { feedback: `❌ ${result.message}` }
          await editReportMessage(data, ctx, "🚨 Start BAN ALL")
          return RESOLVED
        },
      },
    ],
  ],
  () => ({ feedback: "☑️ This report was already handled, or is too old" })
)
