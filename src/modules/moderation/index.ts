import { Composer, type Context, type MiddlewareObj } from "grammy"
import type { Chat, ChatMember, ChatPermissions, Message, User } from "grammy/types"
import { err, ok, Result } from "neverthrow"
import type { Decision } from "@/access/decision"
import { serviceBackend } from "@/backend"
import { logger } from "@/logger"
import { MessageUserStorage } from "@/middlewares/message-user-storage"
import { groupMessagesByChat, RestrictPermissions } from "@/utils/chat"
import { type Duration, duration } from "@/utils/duration"
import { fmt, fmtUser } from "@/utils/format"
import { modules } from ".."
import type { AuditType } from "../audit"
import { bannedUntil, changeMember, readMember } from "./member-status"
import { type AutomaticMute, type AutomaticMuteOptions, type KeptRestriction, muteAutomatically } from "./restriction"
import type {
  DeleteMessagesError,
  ModerationAction,
  ModerationError,
  ModerationErrorCode,
  ModerationSuccess,
  Moderator,
  PreDeleteResult,
} from "./types"

// Telegram does not allow bots to delete messages older than 48 hours, even as admins:
// https://core.telegram.org/bots/api#deletemessage
const DELETE_MAX_AGE_S = 48 * 60 * 60

/** What an automatic mute did differently from what was asked. */
type Performed = { kept?: KeptRestriction[]; duration?: Duration }
type PerformResult = Result<Performed, Extract<ModerationErrorCode, "ALREADY_BANNED" | "PERFORM_ERROR">>

/** A person moderating through a command or menu that `decision` allowed. */
export function moderatorFor(user: User, decision: Decision): Moderator {
  // Moderation commands always declare permissions, so a pass always has a basis.
  return { user, basis: decision.basis ?? "idp_permission" }
}

/** The bot moderating on its own (RFC v3 §10.2). */
export function automaticModerator(bot: User): Moderator {
  return { user: bot, basis: "automatic" }
}

function deduceModerationAction(oldMember: ChatMember, newMember: ChatMember): ModerationAction["action"] | null {
  const prev = oldMember.status
  const curr = newMember.status

  if (prev === "left" && curr === "member") return null // join event
  if (prev === "member" && curr === "left") return null // left event

  if (prev === "kicked" && curr === "left") return "UNBAN"
  if (prev === "member" && curr === "kicked") return "BAN"
  if (prev === "member" && curr === "restricted" && !newMember.can_send_messages) return "MUTE"
  if (prev === "restricted" && curr === "member") return "UNMUTE"

  if (prev === "restricted" && curr === "restricted") {
    if (oldMember.can_send_messages && !newMember.can_send_messages) {
      return "MUTE"
    } else if (!oldMember.can_send_messages && newMember.can_send_messages) {
      return "UNMUTE"
    }
  }

  return null
}

const MAP_ACTIONS: Record<
  Exclude<ModerationAction["action"], "SILENT" | "MULTI_CHAT_SPAM"> | "BAN_ALL" | "UNBAN_ALL",
  AuditType
> = {
  MUTE: "mute",
  BAN: "ban",
  KICK: "kick",
  UNBAN: "unban",
  UNMUTE: "unmute",
  BAN_ALL: "ban_all",
  UNBAN_ALL: "unban_all",
}

/** The messages go before the action is performed, and an automatic mute may turn out not to be needed. */
function deletionReason(p: ModerationAction): string {
  const reason = "reason" in p ? p.reason : undefined
  if (p.action === "MUTE" && p.basis === "automatic") return reason ?? "Automatic moderation"
  return `${p.action}${reason ? ` -- ${reason}` : ""}`
}

class ModerationClass<C extends Context> implements MiddlewareObj<C> {
  private composer = new Composer<C>()
  private static instance: ModerationClass<Context> | null = null
  static getInstance<C extends Context>(): ModerationClass<C> {
    if (!ModerationClass.instance) {
      ModerationClass.instance = new ModerationClass()
    }
    return ModerationClass.instance as unknown as ModerationClass<C>
  }

  middleware() {
    return this.composer.middleware()
  }

  private constructor() {
    this.composer.on("chat_member", async (ctx) => {
      const { chat, from: admin, new_chat_member, old_chat_member } = ctx.chatMember
      if (admin.id === ctx.me.id) return

      const actionType = deduceModerationAction(old_chat_member, new_chat_member)
      if (!actionType) return

      const moderationAction = {
        action: actionType,
        from: admin,
        basis: "telegram_ui",
        target: new_chat_member.user,
        chat,
        reason: "Manual action via Telegram UI",
      } as ModerationAction

      if (
        (moderationAction.action === "BAN" || moderationAction.action === "MUTE") &&
        "until_date" in new_chat_member &&
        new_chat_member.until_date
      ) {
        moderationAction.duration = duration.fromUntilDate(new_chat_member.until_date)
      }

      await this.post(moderationAction, null)
    })
  }

  private getModerationError(p: ModerationAction, code: ModerationErrorCode, messagesDeleted = false): ModerationError {
    // biome-ignore lint/nursery/noUnnecessaryConditions: lying
    switch (code) {
      case "CANNOT_MOD_BOT":
        return {
          code,
          messagesDeleted,
          fmtError: fmt(({ b }) => b`@${p.from.username} you cannot moderate the bot!`),
          strError: "You cannot moderate the bot",
        }
      case "CANNOT_MOD_YOURSELF":
        return {
          code,
          messagesDeleted,
          fmtError: fmt(({ b }) => b`@${p.from.username} you cannot moderate yourself (smh)`),
          strError: "You cannot moderate yourself",
        }
      case "CANNOT_MOD_GROUPADMIN":
        return {
          code,
          messagesDeleted,
          fmtError: fmt(
            ({ b }) => b`@${p.from.username} the user ${fmtUser(p.target)} is a group admin and cannot be moderated`
          ),
          strError: "You cannot moderate a group admin",
        }
      case "ALREADY_BANNED":
        return {
          code,
          messagesDeleted,
          fmtError: fmt(({ n }) => n`${fmtUser(p.target)} is already banned or kicked from this group: that stays.`),
          strError: "The user is already banned or kicked from this group: that stays",
        }
      case "PERFORM_ERROR":
        return {
          code,
          messagesDeleted,
          fmtError: fmt(() => "TG: Cannot perform the moderation action"),
          strError: "There was an error performing the moderation action",
        }
    }
  }

  private async checkTargetValid(p: ModerationAction): Promise<Result<void, ModerationErrorCode>> {
    if (p.target.id === p.from.id) return err("CANNOT_MOD_YOURSELF")
    if (p.target.id === modules.shared.botInfo.id) return err("CANNOT_MOD_BOT")

    const chatMember = await readMember(modules.shared.api, p.chat.id, p.target.id).catch(() => null)
    if (chatMember?.status === "administrator" || chatMember?.status === "creator") return err("CANNOT_MOD_GROUPADMIN")

    return ok()
  }

  private async audit(p: ModerationAction) {
    if (p.action === "SILENT" || p.action === "MULTI_CHAT_SPAM") return
    // Nothing changed for the target: what stays in force has its own record.
    if (p.kept?.length) return

    await modules.get("audit").record({
      type: MAP_ACTIONS[p.action],
      targetId: p.target.id,
      groupId: p.chat.id,
      until: "duration" in p && p.duration ? p.duration.date : null,
      reason: "reason" in p ? p.reason : undefined,
      basis: p.basis,
      actorId: p.from.id,
    })
  }

  /**
   * Mass deletes the last 100 messages of a user in a specific chat, on best effort basis.
   *
   * Used when banning a user to delete all their messages in the chat
   */
  public async deleteAllLastMessages(
    userId: number,
    chatId: number,
    options: { requireSuccess?: boolean } = {}
  ): Promise<void> {
    const fail = (error: unknown, message: string, messagesCount?: number) => {
      logger.warn({ error, userId, chatId, messagesCount }, message)
      if (options.requireSuccess) throw error
    }

    try {
      await MessageUserStorage.getInstance().syncMessages()
    } catch (error) {
      fail(error, "[Moderation:deleteAllLastMessages] failed to flush stored messages")
      return
    }

    // both the limit of tRPC endpoint and Telegram API hard limit: https://core.telegram.org/bots/api#deletemessages
    let response: Awaited<ReturnType<typeof serviceBackend.tg.messages.getLastByUser.query>>
    try {
      response = await serviceBackend.tg.messages.getLastByUser.query({ userId, chatId, limit: 100 })
    } catch (error) {
      fail(error, "[Moderation:deleteAllLastMessages] failed to load stored messages")
      return
    }

    if (response.error) {
      if (response.error === "NOT_FOUND") return

      const error = new Error(`Backend returned ${response.error}`)
      fail(error, "[Moderation:deleteAllLastMessages] failed to load stored messages")
      return
    }

    const messageIds = response.messages.map((message) => message.messageId)
    if (messageIds.length === 0) return

    try {
      await modules.shared.api.deleteMessages(chatId, messageIds)
    } catch (error) {
      fail(error, "[Moderation:deleteAllLastMessages] failed to delete stored messages", messageIds.length)
    }
  }

  /**
   * Applies a kick or a change of permissions, unless it would lift or shorten a ban: Telegram replaces the status of
   * the user with the last one it gets, but the strongest action must win (ban > kick > mute).
   *
   * @param endsAt when the new action stops keeping the user out of the chat, in Unix time
   */
  private async performUnlessBanned(
    chatId: number,
    userId: number,
    endsAt: number,
    action: () => Promise<true>
  ): Promise<PerformResult> {
    try {
      return await changeMember(chatId, userId, async () => {
        const banEnd = await bannedUntil(modules.shared.api, chatId, userId)
        if (banEnd !== null && banEnd > endsAt) return err("ALREADY_BANNED")
        await action()
        return ok({})
      })
    } catch {
      return err("PERFORM_ERROR")
    }
  }

  private async restrict(
    chatId: number,
    userId: number,
    permissions: ChatPermissions,
    until_date?: number
  ): Promise<PerformResult> {
    return await this.performUnlessBanned(chatId, userId, Date.now() / 1000, () =>
      modules.shared.api.restrictChatMember(chatId, userId, permissions, { until_date })
    )
  }

  /** The bot muting on its own: keeps what is in force when it is stricter or lasts longer. */
  private async automaticMute(
    chatId: number,
    p: Extract<ModerationAction, { action: "MUTE" | "MULTI_CHAT_SPAM" }>
  ): Promise<Result<AutomaticMute, "PERFORM_ERROR">> {
    try {
      const isOwnHold = p.action === "MUTE" ? p.isOwnHold : undefined
      return ok(
        await muteAutomatically(modules.shared.api, chatId, p.target.id, p.duration?.timestamp_s, { isOwnHold })
      )
    } catch (error) {
      logger.warn({ error, chatId, userId: p.target.id }, "[Moderation] automatic mute not applied")
      return err("PERFORM_ERROR")
    }
  }

  private async perform(p: ModerationAction): Promise<PerformResult> {
    const { api } = modules.shared
    switch (p.action) {
      case "SILENT":
        return ok({})
      case "KICK": {
        const until_date = Date.now() / 1000 + duration.values.m
        return await this.performUnlessBanned(p.chat.id, p.target.id, until_date, () =>
          api.banChatMember(p.chat.id, p.target.id, { until_date, revoke_messages: true })
        )
      }
      case "BAN": {
        const [success] = await Promise.all([
          changeMember(p.chat.id, p.target.id, () =>
            api.banChatMember(p.chat.id, p.target.id, { until_date: p.duration?.timestamp_s })
          ).catch(() => false),
          this.deleteAllLastMessages(p.target.id, p.chat.id),
        ])
        return success ? ok({}) : err("PERFORM_ERROR")
      }

      case "UNBAN": {
        const success = await changeMember(p.chat.id, p.target.id, () =>
          api.unbanChatMember(p.chat.id, p.target.id, { only_if_banned: true })
        ).catch(() => false)
        return success ? ok({}) : err("PERFORM_ERROR")
      }
      case "MUTE": {
        if (p.basis === "automatic") {
          const mute = await this.automaticMute(p.chat.id, p)
          if (mute.isErr()) return err(mute.error)
          const { kept, until } = mute.value
          if (kept) return kept.kind === "ban" ? err("ALREADY_BANNED") : ok({ kept: [kept] })
          if (until === p.duration?.timestamp_s) return ok({})
          return ok({ duration: until === undefined ? undefined : duration.fromUntilDate(until) })
        }
        return await this.restrict(p.chat.id, p.target.id, RestrictPermissions.mute, p.duration?.timestamp_s)
      }
      case "UNMUTE":
        return await this.restrict(p.chat.id, p.target.id, RestrictPermissions.unmute)
      case "MULTI_CHAT_SPAM": {
        const results = await Promise.all(
          groupMessagesByChat(p.messages)
            .keys()
            .map((chatId) => this.automaticMute(chatId, p))
        )
        return Result.combine(results).map((mutes) => ({
          kept: mutes.flatMap(({ kept }) => kept ?? []),
        }))
      }
    }
  }

  private async post(p: ModerationAction, preDeleteRes: PreDeleteResult | null) {
    // TODO: handle errors?
    await Promise.allSettled([
      modules.get("tgLogger").moderationAction({
        ...p,
        preDeleteRes: preDeleteRes,
      }),
      this.audit(p),
    ])
  }

  public async deleteMessages(
    messages: Message[],
    executor: User,
    reason: string
  ): Promise<Result<PreDeleteResult | null, DeleteMessagesError>> {
    if (messages.length === 0) return ok(null)

    const minDate = Date.now() / 1000 - DELETE_MAX_AGE_S
    const deletable = messages.filter((m) => m.date > minDate)
    if (deletable.length < messages.length) {
      logger.warn(
        {
          tooOldMessages: messages.filter((m) => m.date <= minDate).map((m) => [m.chat.id, m.message_id]),
          executor,
        },
        "[Moderation:deleteMessages] skipping message(s) older than 48h, bots cannot delete them"
      )
    }
    if (deletable.length === 0) return err("TOO_OLD")

    const tgLogger = modules.get("tgLogger")
    const preRes = await tgLogger.preDelete(deletable, reason, executor)
    if (preRes === null || preRes.count === 0) return err("NOT_FOUND")

    let delCount = 0
    for (const [chatId, mIds] of groupMessagesByChat(deletable)) {
      const delOk = await modules.shared.api.deleteMessages(chatId, mIds).catch((error: unknown) => {
        logger.error(
          { err: error, chatId, messageIds: mIds },
          "[Moderation:deleteMessages] Telegram refused to delete message(s)"
        )
        return false
      })
      if (delOk) delCount += mIds.length
    }

    if (delCount === 0) {
      logger.error(
        { initialMessages: deletable, executor, forwardedCount: preRes.count, deletedCount: 0 },
        "[Moderation:deleteMessages] no message(s) could be deleted"
      )
      if (preRes.logMessageIds.length > 0)
        void modules.shared.api.deleteMessages(tgLogger.groupId, preRes.logMessageIds)
      return err("DELETE_ERROR")
    }

    if (delCount / preRes.count < 0.2) {
      logger.warn(
        {
          initialMessages: deletable,
          executor,
          forwardedCount: preRes.count,
          deletedCount: delCount,
          deletedPercentage: (delCount / preRes.count).toFixed(3),
        },
        "[Moderation:deleteMessages] delete count is much lower than forwarded count"
      )
    }

    return ok(preRes)
  }

  private async moderate(
    p: ModerationAction,
    messagesToDelete?: Message[]
  ): Promise<Result<ModerationSuccess, ModerationError>> {
    const check = await this.checkTargetValid(p)
    if (check.isErr()) return err(this.getModerationError(p, check.error))

    const preDeleteRes =
      messagesToDelete !== undefined ? await this.deleteMessages(messagesToDelete, p.from, deletionReason(p)) : ok(null)

    const deleted = preDeleteRes.unwrapOr(null)
    const messagesDeleted = deleted !== null

    const performed = await this.perform(p)
    if (performed.isErr()) return err(this.getModerationError(p, performed.error, messagesDeleted))

    const { kept = [] } = performed.value
    const done: ModerationAction = { ...p, ...performed.value, kept }
    await this.post(done, deleted)
    return ok({ messagesDeleted, kept, duration: "duration" in done ? done.duration : undefined })
  }

  public async ban(
    target: User,
    chat: Chat,
    moderator: Moderator,
    duration: Duration | null,
    messagesToDelete?: Message[],
    reason?: string,
    options: { notifyInChat?: boolean } = {}
  ): Promise<Result<ModerationSuccess, ModerationError>> {
    return await this.moderate(
      {
        action: "BAN",
        from: moderator.user,
        basis: moderator.basis,
        target,
        chat,
        duration: duration ?? undefined,
        reason,
        notifyInChat: options.notifyInChat,
      },
      messagesToDelete
    )
  }

  public async unban(
    target: User,
    chat: Chat,
    moderator: Moderator
  ): Promise<Result<ModerationSuccess, ModerationError>> {
    return await this.moderate({ action: "UNBAN", from: moderator.user, basis: moderator.basis, target, chat })
  }

  /**
   * Mutes a user. The mute of a person replaces any restriction in force, an automatic one keeps it when it is stricter
   * or lasts longer: see `kept` in the result.
   */
  public async mute(
    target: User,
    chat: Chat,
    moderator: Moderator,
    duration: Duration | null,
    messagesToDelete?: Message[],
    reason?: string,
    options: AutomaticMuteOptions = {}
  ): Promise<Result<ModerationSuccess, ModerationError>> {
    return await this.moderate(
      {
        action: "MUTE",
        from: moderator.user,
        basis: moderator.basis,
        target,
        chat,
        duration: duration ?? undefined,
        reason,
        isOwnHold: options.isOwnHold,
      },
      messagesToDelete
    )
  }

  public async unmute(
    target: User,
    chat: Chat,
    moderator: Moderator
  ): Promise<Result<ModerationSuccess, ModerationError>> {
    return await this.moderate({ action: "UNMUTE", from: moderator.user, basis: moderator.basis, target, chat })
  }

  public async kick(
    target: User,
    chat: Chat,
    moderator: Moderator,
    messagesToDelete?: Message[],
    reason?: string
  ): Promise<Result<ModerationSuccess, ModerationError>> {
    return await this.moderate(
      { action: "KICK", from: moderator.user, basis: moderator.basis, target, chat, reason },
      messagesToDelete
    )
  }

  public async multiChatSpam(
    target: User,
    messagesToDelete: Message[],
    duration: Duration
  ): Promise<Result<ModerationSuccess, ModerationError>> {
    if (messagesToDelete.length === 0)
      throw new Error("[Moderation:multiChatSpam] passed an empty messagesToDelete array")

    return await this.moderate(
      {
        action: "MULTI_CHAT_SPAM",
        from: modules.shared.botInfo,
        basis: "automatic",
        target,
        messages: messagesToDelete,
        duration,
        chat: messagesToDelete[0].chat,
      },
      messagesToDelete
    )
  }
}

export const Moderation = ModerationClass.getInstance()
