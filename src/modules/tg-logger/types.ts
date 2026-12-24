import { GrammyError, HttpError } from "grammy"
import type { Chat, Message, User } from "grammy/types"

export type BanAllLog = {
  target: User
  from: User
} & (
  | {
      type: "BAN"
      reason?: string
    }
  | {
      type: "UNBAN"
    }
)

export type ExceptionLog =
  | { type: "UNHANDLED_PROMISE"; error: Error; promise: Promise<unknown> }
  | {
      type: "BOT_ERROR"
      error: GrammyError
    }
  | {
      type: "HTTP_ERROR"
      error: HttpError
    }
  | {
      type: "GENERIC"
      error: Error
    }
  | {
      type: "UNKNOWN"
      error: unknown
    }

/** Picks the report that fits a caught error. */
export function toExceptionLog(error: unknown): ExceptionLog {
  if (error instanceof GrammyError) return { type: "BOT_ERROR", error }
  if (error instanceof HttpError) return { type: "HTTP_ERROR", error }
  if (error instanceof Error) return { type: "GENERIC", error }
  return { type: "UNKNOWN", error }
}

export type GroupLinkRegenerationFailure = {
  telegramId: number
  title: string
  stage: "TELEGRAM" | "BACKEND"
  reason: string
}

export type GroupManagement =
  | ({
      chat: Chat
    } & (
      | {
          type: "LEAVE" | "LEAVE_FAIL"
          addedBy: User
        }
      | {
          type: "DELETE"
        }
      | {
          type: "CREATE" | "UPDATE"
          addedBy: User
          inviteLink: string
        }
      | {
          type: "UPDATE_FAIL" | "CREATE_FAIL"
          reason: string
          inviteLink?: string
        }
    ))
  | {
      type: "REGENERATE_LINKS_START"
      requestedBy: User
    }
  | {
      type: "REGENERATE_LINKS_COMPLETE"
      requestedBy: User
      total: number
      regenerated: number
      synchronized: number
      failures: GroupLinkRegenerationFailure[]
    }
  | {
      type: "REGENERATE_LINKS_ABORTED"
      requestedBy: User
      reason: string
    }

/** Who created or interrupted a grant: a Telegram user, or a dashboard user known by name only. */
export type GrantActor = User | { displayName: string; telegramId: number | null }

export type GrantLog = {} & (
  | {
      action: "USAGE"
      from: User
      message: Message
      chat: Chat
    }
  | {
      action: "CREATE"
      target: User
      by: GrantActor
      since: Date
      until: Date
      reason?: string
    }
  | {
      action: "INTERRUPT"
      target: User
      by: GrantActor
    }
)
