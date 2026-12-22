import { TRPCClientError } from "@trpc/client"
import type { Context } from "grammy"
import type { Message, User } from "grammy/types"
import { authorizeAction, PERMISSION } from "@/access"
import { type ApiOutput, backendAs, backendFor } from "@/backend"
import { type CallbackCtx, MenuGenerator } from "@/lib/menu"
import { logger } from "@/logger"
import { modules } from ".."
import { Moderation } from "../moderation"
import type { ItemChange } from "../moderation-items"
import { ITEM_MENU } from "../moderation-items/contract"

type GrantedMessage = {
  message: Message
  chatId: number
  target: User
  deleted: boolean
  interrupted: boolean
}

type InterruptResult = ApiOutput["tg"]["grants"]["interrupt"]

/**
 * Interrupting is checked by the backend (RFC v3 §10.2): it acts for the user, who needs
 * `tg:grants:manage`.
 */
async function interruptGrant(from: User, target: User): Promise<InterruptResult> {
  return backendAs(from.id)
    .tg.grants.interrupt.mutate({ userId: target.id })
    .catch((error: unknown) => {
      if (error instanceof TRPCClientError && error.data?.code === "FORBIDDEN")
        return { success: false, error: "UNAUTHORIZED" } as const
      throw error
    })
}

async function handleInterrupt(ctx: CallbackCtx<Context>, target: User) {
  const res = await interruptGrant(ctx.from, target)
  logger.debug({ res }, "handleInterrupt function in grants menu")
  if (!res.success) {
    return { error: res.error }
  }

  await modules.get("tgLogger").grants({ action: "INTERRUPT", by: ctx.from, target: target })
  return { error: null }
}

type Error =
  | ApiOutput["tg"]["grants"]["interrupt"]["error"]
  | "DELETE_ERROR"
  | "DELETE_NOT_FOUND"
  | "DELETE_TOO_OLD"
  | null
const getFeedback = (error: Error): string | null => {
  switch (error) {
    case null:
      return null
    case "NOT_FOUND":
      return "☑️ Grant already expired or interrupted"
    case "UNAUTHORIZED":
      return "❌ You don't have enough permissions"
    case "INTERNAL_SERVER_ERROR":
      return "⁉️ Backend error, please check logs"
    case "DELETE_NOT_FOUND":
      return "☑️ Message already deleted or is unreachable"
    case "DELETE_ERROR":
      return "⁉️ Cannot delete message, please check logs"
    case "DELETE_TOO_OLD":
      return "⏳ Message older than 48h, bots cannot delete it: delete it manually"
  }
}

async function handleDelete(ctx: CallbackCtx<Context>, data: GrantedMessage): Promise<{ error: Error }> {
  const authorization = await authorizeAction({
    check: "grants_menu:delete",
    actorId: ctx.from.id,
    backend: backendFor(ctx.from),
    required: [PERMISSION.grantsManage],
  })
  if (!authorization.allowed) return { error: "UNAUTHORIZED" }

  const res = await Moderation.deleteMessages(
    [data.message],
    ctx.from,
    "[GRANT] Manual deletion of message sent by granted user"
  )

  if (res.isErr()) {
    return {
      error: ({ NOT_FOUND: "DELETE_NOT_FOUND", TOO_OLD: "DELETE_TOO_OLD", DELETE_ERROR: "DELETE_ERROR" } as const)[
        res.error
      ],
    }
  }

  return { error: null }
}

/**
 * Interactive menu for interacting with granted message.
 *
 * @param data - {@link GrantedMessage} grant info
 */
export const grantMessageMenu = MenuGenerator.getInstance<Context>().create<GrantedMessage, ItemChange>(
  ITEM_MENU.granted_message,
  ({ target }) => target.id,
  [
    [
      {
        id: "delete",
        text: "🗑",
        cb: async ({ ctx, data }) => {
          if (data.deleted) return { feedback: "☑️ Message already deleted" }
          const { error } = await handleDelete(ctx, data)
          if (!error && data.interrupted) await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {})
          return {
            feedback: getFeedback(error) ?? "✅ Message deleted",
            newData: !error ? { ...data, deleted: true } : undefined,
            outcome: !error ? { done: "delete" } : undefined,
          }
        },
      },
      {
        id: "interrupt",
        text: "🛑",
        cb: async ({ ctx, data }) => {
          if (data.interrupted) return { feedback: "☑️ Grant already interrupted" }
          const { error } = await handleInterrupt(ctx, data.target)
          const noError = !error || error === "NOT_FOUND"
          if (noError && data.deleted) await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {})
          return {
            feedback: getFeedback(error) ?? "✅ Grant Interrupted",
            newData: noError ? { ...data, interrupted: true } : undefined,
            outcome: noError ? { done: "interrupt" } : undefined,
          }
        },
      },
    ],
  ],
  undefined,
  { onOutcome: (keyboardId, outcome, ctx) => modules.get("moderationItems").settle(keyboardId, outcome, ctx) }
)

/**
 * Interactive menu for interacting with newly created grant.
 *
 * @param data - {@link User} granted grammy's User
 */
export const grantCreatedMenu = MenuGenerator.getInstance<Context>().create<User>("grants-create", (user) => user.id, [
  [
    {
      text: "🛑 Interrupt",
      cb: async ({ ctx, data }) => {
        const { error } = await handleInterrupt(ctx, data)
        logger.info({ error }, "handleInterrupt error output in created menu")
        const interrupted = !error || error === "NOT_FOUND"
        if (interrupted) await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {})
        return {
          deleteData: interrupted,
          feedback: getFeedback(error) ?? "✅ Grant Interrupted",
        }
      },
    },
  ],
])
