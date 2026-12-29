import type { Context } from "grammy"
import type { Message, User } from "grammy/types"
import { authorizeAction, type Decision, PERMISSION, type Permission } from "@/access"
import { backendFor } from "@/backend"
import { type CallbackCtx, MenuGenerator } from "@/lib/menu"
import { logger } from "@/logger"
import { fmt, fmtChat, fmtDate, fmtUser } from "@/utils/format"
import { modules } from ".."
import { Moderation, moderatorFor } from "../moderation"
import type { ItemChange } from "../moderation-items"
import { ITEM_MENU, type Translation } from "../moderation-items/contract"
import { cut } from "../moderation-items/item"

export type Report = {
  message: Message & { from: User }
  reporter: User
  /** The message in English, when it is in neither Italian nor English. */
  translation?: Translation
}

/** The card must also fit how it was resolved, within Telegram's 4096 characters. The dashboard shows it all. */
const MAX_TRANSLATION = 2000

const languageNames = new Intl.DisplayNames("en", { type: "language" })

/**
 * Generate the initial text for a user report notification.
 *
 * @param report - The report data including message and reporter.
 * @param invite_link - An "optional" chat invite link to format the chat as link.
 * @returns A formatted string describing the report.
 */
export const getReportText = ({ translation, ...report }: Report, invite_link: string | undefined) =>
  fmt(
    ({ n, b, quote }) => [
      b`⚠️ User Report`,
      n`${b`Group:`} ${fmtChat(report.message.chat, invite_link)}`,
      n`${b`Target:`} ${fmtUser(report.message.from)}`,
      n`${b`Reporter:`} ${fmtUser(report.reporter)}`,
      translation && b`Translated from ${languageNames.of(translation.from)}:`,
      translation &&
        quote`${cut(translation.text, MAX_TRANSLATION)}${translation.text.length > MAX_TRANSLATION ? "…" : ""}`,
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

/** The actions that can settle a report, from the weakest to the strongest. */
const STRENGTH = { delete: 1, kick: 2, ban: 3, ban_all: 4 }
type Sanction = keyof typeof STRENGTH

/** A report as kept by its buttons. */
type OpenReport = Report & {
  /** The action that settled the report. A press that was already on its way still acts, but only if it is stronger. */
  settledWith?: Sanction
}

const ALREADY_HANDLED = { feedback: "☑️ This report was already handled, or is too old" }

function isSettled(report: OpenReport, sanction: Sanction): boolean {
  return report.settledWith !== undefined && STRENGTH[report.settledWith] >= STRENGTH[sanction]
}

const OUTCOMES = { delete: "deleted", kick: "kicked", ban: "banned", ban_all: "ban_all" } as const

function settle(report: OpenReport, sanction: Sanction): { newData: OpenReport; outcome: ItemChange } {
  return { newData: { ...report, settledWith: sanction }, outcome: { outcome: OUTCOMES[sanction] } }
}

/** The reported message, unless the action that settled the report has already deleted it. */
function messagesToDelete(report: OpenReport): Message[] | undefined {
  return report.settledWith ? undefined : [report.message]
}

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
export const reportMenu = MenuGenerator.getInstance<Context>().create<OpenReport, ItemChange>(
  ITEM_MENU.report,
  (report) => report.message.from.id,
  [
    [
      {
        id: "ignore",
        text: "✅ Ignore",
        cb: async ({ data, ctx }) => {
          if (data.settledWith) return ALREADY_HANDLED
          await editReportMessage(data, ctx, "✅ Ignore")
          return { deleteData: true, outcome: { outcome: "ignored" } }
        },
      },
      {
        id: "delete",
        text: "🗑 Del",
        cb: async ({ data, ctx }) => {
          if (!(await authorizeReportAction(ctx, "del", PERMISSION.messagesDelete)).allowed) return NOT_ALLOWED
          if (isSettled(data, "delete")) return ALREADY_HANDLED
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
          return settle(data, "delete")
        },
      },
    ],
    [
      {
        id: "kick",
        text: "👢 Kick",
        cb: async ({ data, ctx }) => {
          const authorization = await authorizeReportAction(ctx, "kick", PERMISSION.moderate)
          if (!authorization.allowed) return NOT_ALLOWED
          if (isSettled(data, "kick")) return ALREADY_HANDLED
          const res = await Moderation.kick(
            data.message.from,
            data.message.chat,
            moderatorFor(ctx.from, authorization),
            messagesToDelete(data),
            "[REPORT] resolved with kick"
          )
          if (res.isErr() && res.error.code === "ALREADY_BANNED") {
            await editReportMessage(data, ctx, "👢 Kick (the user was already banned: the ban stays)")
            return {
              ...settle(data, "ban"),
              feedback: `☑️ ${res.error.strError}`,
              outcome: { outcome: "already_banned" },
            }
          }
          if (res.isErr())
            return {
              feedback: `❌ ${res.error.strError}`,
            }

          await editReportMessage(data, ctx, "👢 Kick")
          return settle(data, "kick")
        },
      },
      {
        id: "ban",
        text: "🚫 Ban",
        cb: async ({ data, ctx }) => {
          const authorization = await authorizeReportAction(ctx, "ban", PERMISSION.moderate)
          if (!authorization.allowed) return NOT_ALLOWED
          if (isSettled(data, "ban")) return ALREADY_HANDLED
          const res = await Moderation.ban(
            data.message.from,
            data.message.chat,
            moderatorFor(ctx.from, authorization),
            null,
            messagesToDelete(data),
            "[REPORT] resolved with ban"
          )
          if (res.isErr())
            return {
              feedback: `❌ ${res.error.strError}`,
            }

          await editReportMessage(data, ctx, "🚫 Ban")
          return settle(data, "ban")
        },
      },
    ],
    [
      {
        id: "ban_all",
        text: "🚨 Start BAN ALL 🚨",
        cb: async ({ data, ctx }) => {
          const authorization = await authorizeReportAction(ctx, "ban_all", PERMISSION.moderateGlobal)
          if (!authorization.allowed) return NOT_ALLOWED
          if (isSettled(data, "ban_all")) return ALREADY_HANDLED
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
          if (result.alreadyBanned) {
            await editReportMessage(data, ctx, "🚨 BAN ALL (already banned)")
            return { ...settle(data, "ban_all"), feedback: `☑️ ${result.message}` }
          }
          if (!result.started) return { feedback: `❌ ${result.message}` }
          await editReportMessage(data, ctx, "🚨 Start BAN ALL")
          return settle(data, "ban_all")
        },
      },
    ],
  ],
  () => ALREADY_HANDLED,
  { onOutcome: (keyboardId, outcome, ctx) => modules.get("moderationItems").settle(keyboardId, outcome, ctx) }
)
