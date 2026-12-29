import type { Chat, Message, User } from "grammy/types"
import type { AuditBasis } from "@/modules/audit"
import type { Duration } from "@/utils/duration"
import type { AutomaticMuteOptions, KeptRestriction } from "./restriction"

/** Who performs an action and why they may: the audit `basis` (RFC v3 §10.2). */
export type Moderator = { user: User; basis: AuditBasis }

export type PreDeleteResult = {
  count: number
  logMessageIds: number[]
  link?: string
}

export type ModerationAction = {
  from: User
  basis: AuditBasis
  target: User
  chat: Chat
  preDeleteRes?: PreDeleteResult | null
  /** Whether to post the temporary notice in the group where the action happened. Defaults to true. */
  notifyInChat?: boolean
  /** Where an automatic mute was not applied, because what was in force stays. */
  kept?: KeptRestriction[]
} & (
  | {
      action: "BAN"
      duration?: Duration
      reason?: string
    }
  | {
      action: "MUTE"
      duration?: Duration
      reason?: string
      /** Only for automatic mutes. */
      isOwnHold?: AutomaticMuteOptions["isOwnHold"]
    }
  | {
      action: "KICK"
      reason?: string
    }
  | {
      action: "UNBAN" | "UNMUTE"
    }
  | {
      action: "MULTI_CHAT_SPAM"
      duration: Duration
      messages: Message[]
    }
  | {
      action: "SILENT"
      reason?: string
    }
)

export type ModerationOutcome = {
  /** Whether Telegram confirmed deleting the messages passed with the action, or at least some of them. */
  messagesDeleted: boolean
}

export type ModerationSuccess = ModerationOutcome & {
  /** Where an automatic mute was not applied, because what was in force stays. */
  kept: KeptRestriction[]
  /** How long the action lasts, which for an automatic mute can be longer than asked; undefined if it never ends. */
  duration?: Duration
}

export type DeleteMessagesError = "DELETE_ERROR" | "NOT_FOUND" | "TOO_OLD"

export type ModerationErrorCode =
  | "CANNOT_MOD_YOURSELF"
  | "CANNOT_MOD_BOT"
  | "CANNOT_MOD_GROUPADMIN"
  /** A stronger action is in force on the target, and this one would have replaced it. */
  | "ALREADY_BANNED"
  | "PERFORM_ERROR"
export type ModerationError = ModerationOutcome & { code: ModerationErrorCode; fmtError: string; strError: string }
