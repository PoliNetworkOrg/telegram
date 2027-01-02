import { GrammyError, InlineKeyboard } from "grammy"
import type { Message, MessageEntity, User } from "grammy/types"
import { newKeyboardId } from "@/lib/menu"
import { Module } from "@/lib/modules"
import { RedisFallbackAdapter } from "@/lib/redis-fallback-adapter"
import { logger } from "@/logger"
import { redis } from "@/redis"
import { AUTOMATIC_LOG_INTERVAL_MS, IntervalGate, networkErrorCode } from "@/utils/bot-resilience"
import { describeUnforwardable, groupMessagesByChat, messageUrl, stripChatId } from "@/utils/chat"
import { fmt, fmtChat, fmtDate, fmtUser } from "@/utils/format"
import { redactBotToken } from "@/utils/redact"
import type { ModuleShared } from "@/utils/types"
import { modules } from ".."
import { BanAllQueueCapacityError } from "../moderation/ban-all-flow"
import { findBanAllRejection } from "../moderation/ban-all-guard"
import { type BanAllEntryPoint, isBanAllImmune } from "../moderation/ban-all-immunity"
import type { KeptRestriction } from "../moderation/restriction"
import type { ModerationAction, Moderator, PreDeleteResult } from "../moderation/types"
import { grantedMessageItem, reportItem } from "../moderation-items/item"
import type { ScheduledDeletions } from "../scheduled-deletions"
import { type BanAll, getBanAllText } from "./ban-all"
import { grantCreatedMenu, grantMessageMenu } from "./grants"
import { getReportText, type Report, reportMenu } from "./report"
import type * as Types from "./types"

/** How long moderation notices stay in the group. */
const IN_CHAT_NOTICE_TTL_MS = 120_000

type REPORT_RESULT = "SENT" | "ALREADY_SENT" | "ERROR"

export type BanAllStartResult = {
  started: boolean
  /** Not started because the target is already banned from the whole network. */
  alreadyBanned?: boolean
  message: string
}

type Topics = {
  actionRequired: number
  banAll: number
  autoModeration: number
  deletedMessages: number
  adminActions: number
  exceptions: number
  groupManagement: number
  grants: number
}

function fmtGrantActor(actor: Types.GrantActor): string {
  if ("id" in actor) return fmtUser(actor)
  // Plain text: the template it is put in escapes it once.
  return actor.telegramId === null
    ? actor.displayName
    : fmtUser({ id: actor.telegramId, first_name: actor.displayName })
}

const MOD_ACTION_TITLE = (props: ModerationAction) =>
  ({
    MUTE: props.kept?.length
      ? fmt(({ b }) => b`🤫 Mute not needed`)
      : fmt(({ b }) => b`🤫 ${"duration" in props && props.duration ? "Temp" : "PERMA"} Mute`),
    KICK: fmt(({ b }) => b`👢 Kick`),
    BAN: fmt(({ b }) => b`🚫 ${"duration" in props && props.duration ? "Temp" : "PERMA"} Ban`),
    MULTI_CHAT_SPAM: fmt(({ b }) => [b`📑 Multi Chat Spam (MuteDel)`]),
    UNBAN: fmt(({ b }) => b`✅ Unban`),
    UNMUTE: fmt(({ b }) => b`🎤 Unmute`),
    SILENT: fmt(({ b }) => b`🔶 Possible Harmful Content Detection`),
  })[props.action]

/** Says what an automatic mute found in force and left as it was. */
function describeKept({ kind, until }: KeptRestriction): string {
  if (kind === "ban") return "already banned or kicked, that stays"
  const end = until ? `until ${fmtDate(until)}` : "with no end date"
  return kind === "mute" ? `already muted ${end}, that stays` : `already limited in what it can send ${end}, that stays`
}

export class TgLogger extends Module<ModuleShared> {
  private automaticLogGate = new IntervalGate(AUTOMATIC_LOG_INTERVAL_MS)
  private reportStorage = new RedisFallbackAdapter<boolean>({
    redis,
    logger,
    prefix: "report",
    ttl: 900,
  })

  constructor(
    public readonly groupId: number,
    private topics: Topics
  ) {
    super()
  }

  private async log(
    topicId: number,
    fmtString: string,
    opts?: Parameters<typeof this.shared.api.sendMessage>[2]
  ): Promise<Message | null> {
    return await this.shared.api
      .sendMessage(this.groupId, fmtString, {
        message_thread_id: topicId,
        disable_notification: true,
        link_preview_options: { is_disabled: true },
        ...opts,
      })
      .catch((e: unknown) => {
        logger.fatal(
          { error: e },
          `Couldn't log in the telegram group (groupId ${this.groupId} topicId ${topicId}) through the bot`
        )
        return null
      })
  }

  /** @returns the forwarded copies, or `null` if the messages exist but Telegram does not allow forwarding them. */
  private async forward(topicId: number, chatId: number, messageIds: number[]): Promise<number[] | null> {
    if (messageIds.length === 0) return []

    try {
      const res = await this.shared.api.forwardMessages(this.groupId, chatId, messageIds, {
        message_thread_id: topicId,
        disable_notification: true,
      })
      return res.map((r) => r.message_id)
    } catch (e) {
      if (e instanceof GrammyError) {
        if (
          e.description.includes("message to forward not found") ||
          e.description.includes("there are no messages to forward")
        ) {
          logger.warn({ e }, "[TgLogger:forward] Message(s) to forward not found")
        } else if (e.description.includes("MESSAGE_ID_INVALID")) {
          logger.warn({ e, chatId, messageIds }, "[TgLogger:forward] Message ID(s) is not valid for telegram API")
        } else if (e.description.includes("can't be forwarded")) {
          // Nothing went wrong. Two wordings: "messages can't be forwarded" for service and protected messages,
          // "message has protected content and can't be forwarded" when the whole chat is protected.
          logger.warn({ e, chatId, messageIds }, "[TgLogger:forward] Telegram does not allow forwarding the message(s)")
          return null
        } else {
          await this.exception({ type: "BOT_ERROR", error: e }, "TgLogger.forward")
          logger.error({ e }, "[TgLogger:forward] There was an error while trying to forward a message")
        }
      } else if (e instanceof Error) {
        await this.exception({ type: "GENERIC", error: e }, "TgLogger.forward")
      }
    }
    return []
  }

  /** Explains in a topic why a message still in its group has no forwarded copy there, and links to it. */
  private async logMissingCopy(topicId: number, message: Message): Promise<void> {
    const kind = describeUnforwardable(message)
    await this.log(
      topicId,
      fmt(
        ({ n, i, link }) => [
          i`Telegram does not allow forwarding this message${kind ? ` (${kind})` : ""}`,
          // The other chats have no links to their messages.
          message.chat.type === "supergroup" ? n`👉 ${link("Open it in the group", messageUrl(message))}` : undefined,
        ],
        { sep: "\n" }
      )
    )
  }

  /** Explains why some messages about to be deleted have no forwarded copy. No links: they would soon be dead. */
  private async logMissingDeletedCopies(messages: Message[]): Promise<Message | null> {
    const kinds = [...new Set(messages.map(describeUnforwardable).filter((kind) => kind !== null))]
    return await this.log(
      this.topics.deletedMessages,
      fmt(
        ({ i }) =>
          i`${messages.length} message(s) without a copy: Telegram does not allow forwarding them${kinds.length ? ` (${kinds.join("; ")})` : ""}`
      )
    )
  }

  public async report(message: Message, reporter: User): Promise<REPORT_RESULT> {
    if (message.from === undefined) return "ERROR" // should be impossible
    const { invite_link } = await this.shared.api.getChat(message.chat.id)

    const reportKey = `${message.chat.id}_${message.message_id}`

    if (await this.reportStorage.has(reportKey).catch(() => false)) return "ALREADY_SENT"
    await this.reportStorage.write(reportKey, true).catch(() => {})

    const report: Report = { message, reporter } as Report
    const reportText = getReportText(report, invite_link)
    const itemId = newKeyboardId()
    const reply_markup = await reportMenu(report, itemId)
    const reportMsg = await this.log(this.topics.actionRequired, reportText, {
      reply_markup,
      disable_notification: false,
    })

    if (!reportMsg) {
      // Nobody was notified: let the next report try again.
      await this.reportStorage.delete(reportKey).catch(() => {})
      return "ERROR"
    }
    await modules.get("moderationItems").open(reportItem(itemId, report), { messageId: reportMsg.message_id })

    const copies = await this.forward(this.topics.actionRequired, message.chat.id, [message.message_id])
    if (!copies) await this.logMissingCopy(this.topics.actionRequired, message)
    return "SENT"
  }

  /**
   * Forwards a message to the action-required topic so moderators can still see it after its deletion.
   * Call this before deleting the message: Telegram cannot forward it afterwards.
   */
  public async preserveEvidence(message: Message): Promise<number | null> {
    const evidenceIds = await this.forward(this.topics.actionRequired, message.chat.id, [message.message_id])
    return evidenceIds?.[0] ?? null
  }

  /** Saves the text and source of a message that could not be forwarded. */
  public async logUnforwardedEvidence(message: Message, reason: string, text: string | null): Promise<void> {
    const maxLength = 3500 // Leave room for the source and reason within Telegram's message limit.
    const excerpt =
      text && text.length > maxLength ? `${text.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, "")}…` : text
    await this.log(
      this.topics.actionRequired,
      `Message could not be forwarded\n${reason}\nChat ${message.chat.id}, message ${message.message_id}` +
        `${message.from ? `, sender ${message.from.id}` : ""}\n\n${excerpt || "(No message text)"}`,
      { parse_mode: undefined }
    )
  }

  /** Asks for a deletion by hand of a message that the bot could not delete and that gets no moderation item. */
  public async logUndeletedMessage(message: Message, reason: string): Promise<void> {
    await this.log(
      this.topics.actionRequired,
      `Message could not be deleted: if it is still there, delete it by hand\n${reason}\n${messageUrl(message)}`,
      { parse_mode: undefined, disable_notification: false }
    )
  }

  /** Removes preserved evidence that no moderation item refers to. */
  public async discardEvidence(evidenceId: number): Promise<void> {
    await this.shared.api.deleteMessage(this.groupId, evidenceId).catch((error: unknown) => {
      logger.warn({ error, evidenceId }, "[TgLogger] Failed to discard moderation evidence")
    })
  }

  /** Sends an actionable moderation item, as a reply to its evidence when available. */
  public async actionRequired(
    { text, entities }: { text: string; entities: MessageEntity[] },
    replyMarkup: InlineKeyboard,
    evidenceId?: number | null
  ): Promise<number | null> {
    const sent = await this.log(this.topics.actionRequired, text, {
      entities,
      parse_mode: undefined, // the entities already carry the formatting: opt out of the default MarkdownV2
      reply_markup: replyMarkup,
      disable_notification: false,
      ...(evidenceId ? { reply_parameters: { message_id: evidenceId, allow_sending_without_reply: true } } : {}),
    })
    return sent?.message_id ?? null
  }

  /** Replaces the buttons of an outdated moderation item with a link to the one that took its place. */
  public async supersedeActionRequired(outdatedMessageId: number, currentMessageId: number): Promise<void> {
    const url = `https://t.me/c/${stripChatId(this.groupId)}/${this.topics.actionRequired}/${currentMessageId}`
    await this.shared.api
      .editMessageReplyMarkup(this.groupId, outdatedMessageId, {
        reply_markup: new InlineKeyboard().url("↪️ Replaced by a newer report", url),
      })
      .catch((error: unknown) => {
        logger.warn({ error, outdatedMessageId }, "[TgLogger] Failed to supersede a moderation item")
      })
  }

  // NOTE: this does not delete the messages
  // TODO: better return type
  async preDelete(
    messages: Message[],
    reason: string,
    deleter: User = this.shared.botInfo
  ): Promise<PreDeleteResult | null> {
    if (!messages.length) return null
    const sender = messages[0].from
    const isAutomatic = deleter.id === this.shared.botInfo.id
    const unloggedResult: PreDeleteResult = { count: messages.length, logMessageIds: [] }

    if (isAutomatic && !this.automaticLogGate.tryEnter()) return unloggedResult

    const sent = await this.log(
      this.topics.deletedMessages,
      fmt(
        ({ n, b, i, code }) => [
          b`🗑 Delete`,
          sender ? n`${b`Sender:`} ${fmtUser(sender)}` : undefined,
          deleter.id === this.shared.botInfo.id ? i`Automatic deletion by BOT` : n`${b`Deleter:`} ${fmtUser(deleter)}`,
          n`${b`Count:`} ${code`${messages.length}`}`,
          reason ? n`${b`Reason:`} ${reason}` : undefined,
        ],
        { sep: "\n" }
      )
    )
    if (!sent) return isAutomatic ? unloggedResult : null

    const forwardedIds: number[] = []
    const unforwardable: Message[] = []
    for (const [chatId, mIds] of groupMessagesByChat(messages)) {
      if (mIds.length === 0) continue
      const ids = await this.forward(this.topics.deletedMessages, chatId, mIds)
      if (ids) forwardedIds.push(...ids)
      else unforwardable.push(...messages.filter((m) => m.chat.id === chatId))
    }

    logger.debug({ forwardedIds, unforwardableCount: unforwardable.length }, "preDel")

    const logMessageIds = [sent.message_id, ...forwardedIds]
    if (unforwardable.length > 0) {
      // they can still be deleted
      const note = await this.logMissingDeletedCopies(unforwardable)
      if (note) logMessageIds.push(note.message_id)
    } else if (forwardedIds.length === 0) {
      void this.shared.api.deleteMessage(this.groupId, sent.message_id).catch(() => {})
      return isAutomatic ? unloggedResult : null
    }

    return {
      logMessageIds,
      count: forwardedIds.length + unforwardable.length,
      link: `https://t.me/c/${stripChatId(this.groupId)}/${this.topics.deletedMessages}/${sent.message_id}`,
    }
  }

  /**
   * Starts a network-wide ban or unban. The authorization of `reporter` is checked by the caller;
   * the target's immunity is checked here, once, for every entry point (RFC v3 §10.3), and so is whether the
   * operation has anything to do: no BAN for who is already banned everywhere, no UNBAN for who is banned nowhere.
   */
  public async banAll(
    target: User | number,
    reporter: Moderator,
    type: "BAN" | "UNBAN",
    entryPoint: BanAllEntryPoint,
    reason?: string,
    idempotencyKey?: string
  ): Promise<BanAllStartResult> {
    const targetId = typeof target === "number" ? target : target.id
    if (type === "BAN") {
      const immune = await isBanAllImmune(targetId).catch((error: unknown) => {
        logger.error({ error, targetId, entryPoint }, "[banall] Cannot check the target's immunity")
        return null
      })
      if (immune === null)
        return {
          started: false,
          message: fmt(({ n }) => n`Cannot check whether this user is immune, try again later.`),
        }
      if (immune)
        return { started: false, message: fmt(({ n }) => n`This user has special roles so cannot be banned.`) }
    }

    try {
      const rejection = await findBanAllRejection(this.shared.api, type, targetId, () =>
        modules.get("banAll").getLatestOperation(targetId)
      )
      if (rejection?.code === "IN_PROGRESS")
        return { started: true, message: fmt(({ b }) => b`${type} All was already started.`) }
      if (rejection?.code === "ALREADY_BANNED")
        return {
          started: false,
          alreadyBanned: true,
          message: fmt(({ n }) => n`This user is already banned from all groups`),
        }
      if (rejection?.code === "NOT_BANNED")
        return {
          started: false,
          message:
            rejection.inaccessible === 0
              ? fmt(({ n }) => n`This user is not banned in any group`)
              : fmt(({ n }) => n`No ban found, but the bot cannot access ${rejection.inaccessible} group(s)`),
        }
    } catch (error) {
      logger.error({ error, targetId, type, entryPoint }, "[banall] Cannot check the target's bans")
      return {
        started: false,
        message: fmt(({ n }) => n`Cannot check whether this user is already banned, try again later.`),
      }
    }

    const banAll: BanAll = {
      type,
      reporter: reporter.user,
      reason,
      target,
      state: {
        successCount: 0,
        failedCount: 0,
        jobCount: 0,
      },
    }

    const msg = await this.log(this.topics.banAll, getBanAllText(banAll))

    if (!msg?.message_id) {
      logger.error("[banall] There was an error when initiating banall, no msg.msgId")
      return {
        started: false,
        message: fmt(({ n, b }) => [b`${type} All ERROR!`, n`Could not create the moderation log.`], {
          sep: "\n",
        }),
      }
    }

    try {
      const start = await modules.get("banAll").initiateBanAll(banAll, msg.message_id, reporter.basis, idempotencyKey)
      if (start.alreadyExisted) {
        await this.shared.api
          .editMessageText(
            this.groupId,
            msg.message_id,
            fmt(({ n, b }) => [b`${type} All already started`, n`The existing network operation was reused.`], {
              sep: "\n",
            }),
            { reply_markup: undefined, link_preview_options: { is_disabled: true } }
          )
          .catch((error) => logger.warn({ error }, "[banall] Failed to mark duplicate BanAll request"))
        return {
          started: true,
          message: fmt(({ b }) => b`${type} All was already started.`),
        }
      }
    } catch (error) {
      const reason =
        error instanceof BanAllQueueCapacityError
          ? `The BanAll queue already has ${error.outstandingJobs} jobs. Try again after the current operations finish.`
          : "The jobs could not be added to the BanAll queue."
      if (error instanceof BanAllQueueCapacityError) logger.warn({ error }, "[banall] BanAll queue is full")
      else logger.error({ error }, "[banall] Failed to enqueue BanAll")
      await this.shared.api
        .editMessageText(
          this.groupId,
          msg.message_id,
          fmt(({ n, b }) => [b`${type} All not started`, n`${reason}`], { sep: "\n" }),
          { reply_markup: undefined, link_preview_options: { is_disabled: true } }
        )
        .catch((editError) => logger.error({ error: editError }, "[banall] Failed to mark BanAll as rejected"))
      return { started: false, message: reason }
    }

    return {
      started: true,
      message: fmt(
        ({ n, b, link }) => [
          b`${type} All started!`,
          n`Check ${link("here", `https://t.me/c/${stripChatId(this.groupId)}/${this.topics.banAll}/${msg.message_id}`)}`,
        ],
        { sep: "\n" }
      ),
    }
  }

  public async banAllProgress(banAll: BanAll, messageId: number): Promise<void> {
    await this.shared.api.editMessageText(this.groupId, messageId, getBanAllText(banAll), {
      reply_markup: undefined,
      link_preview_options: { is_disabled: true },
    })
  }

  public async moderationAction(props: ModerationAction): Promise<string> {
    const isAutoModeration = props.from.id === this.shared.botInfo.id
    const shouldLog = !isAutoModeration || this.automaticLogGate.tryEnter()

    const others: string[] = []
    const inviteLink = shouldLog ? (await this.shared.api.getChat(props.chat.id)).invite_link : undefined

    const kept = props.kept ?? []
    // The duration belongs to the new mute, so it is shown only where one was applied.
    let isApplied = kept.length === 0
    if (props.action === "MULTI_CHAT_SPAM") {
      const groupByChat = groupMessagesByChat(props.messages)
      isApplied = kept.length < groupByChat.size
      others.push(fmt(({ b }) => b`\nChats involved:`))
      for (const [chatId, mIds] of groupByChat) {
        const messageChat = props.messages.find((message) => message.chat.id === chatId)?.chat
        const chat = shouldLog ? await this.shared.api.getChat(chatId) : messageChat
        if (chat) {
          const chatInviteLink =
            shouldLog && "invite_link" in chat && typeof chat.invite_link === "string" ? chat.invite_link : undefined
          others.push(fmt(({ n, i }) => n`${fmtChat(chat, chatInviteLink)} \n${i`Messages: ${mIds.length}`}`))
          const keptHere = kept.find((restriction) => restriction.chatId === chatId)
          if (keptHere) others.push(fmt(({ i }) => i`User: ${describeKept(keptHere)}`))
        }
      }
    }

    const mainMsg = fmt(
      ({ n, b, skip }) => [
        skip`${MOD_ACTION_TITLE(props)}`,

        n`${b`Target:`} ${fmtUser(props.target)}`,
        !isAutoModeration ? n`${b`Moderator:`} ${fmtUser(props.from)}` : undefined,

        // for MULTI_CHAT we have specific per-chat info
        props.action !== "MULTI_CHAT_SPAM" ? `${b`Group:`} ${fmtChat(props.chat, inviteLink)}` : undefined,

        "duration" in props && props.duration && isApplied
          ? n`${b`Duration:`} ${props.duration.raw} (until ${props.duration.dateStr})`
          : undefined,
        props.action === "MUTE" && kept[0] ? n`${b`User:`} ${describeKept(kept[0])}` : undefined,

        "reason" in props && props.reason ? n`${b`Reason:`} ${props.reason}` : undefined,

        /// per-action specific info, like MULTI_CHAT
        ...others.map((o) => skip`${o}`),
      ],
      { sep: "\n" }
    )

    const reply_markup = props.preDeleteRes?.link
      ? new InlineKeyboard().url("See Deleted Message", props.preDeleteRes.link)
      : undefined
    if (!shouldLog) return mainMsg
    await this.log(isAutoModeration ? this.topics.autoModeration : this.topics.adminActions, mainMsg, { reply_markup })
    if (!isAutoModeration && props.notifyInChat !== false) void this.logModActionInChat(props)
    return mainMsg
  }

  public async groupManagement(props: Types.GroupManagement): Promise<string | null> {
    let msg: string
    let reply_markup: InlineKeyboard | undefined
    switch (props.type) {
      case "DELETE":
        msg = fmt(({ b, n }) => [b`💥 Delete`, n`${b`Group:`} ${fmtChat(props.chat)}`], {
          sep: "\n",
        })
        break

      case "LEAVE":
        msg = fmt(
          ({ b, n, i }) => [
            b`💨 Left`,
            n`${b`Group:`} ${fmtChat(props.chat)}`,
            n`${b`Added by:`} ${fmtUser(props.addedBy)}`,
            n`${i`This user does not have enough permissions to add the bot`}`,
          ],
          {
            sep: "\n",
          }
        )
        break

      case "LEAVE_FAIL":
        msg = fmt(
          ({ b, n }) => [
            b`‼ Leave failed`,
            n`${b`Group:`} ${fmtChat(props.chat)}`,
            n`${b`Added by:`} ${fmtUser(props.addedBy)}`,
          ],
          {
            sep: "\n",
          }
        )
        break

      case "CREATE":
      case "UPDATE":
        msg = fmt(
          ({ b, n }) => [
            props.type === "CREATE" ? b`✳ Create` : b`🔄 Update`,
            n`${b`Group:`} ${fmtChat(props.chat)}`,
            n`${props.type === "CREATE" ? b`Added by:` : b`Requested by:`} ${fmtUser(props.addedBy)}`,
          ],
          {
            sep: "\n",
          }
        )
        reply_markup = new InlineKeyboard().url("Join Group", props.inviteLink)
        break

      case "UPDATE_FAIL":
      case "CREATE_FAIL":
        msg = fmt(
          ({ b, n, i }) => [
            b`! Cannot ${props.type === "CREATE_FAIL" ? "Create" : "Update"}`,
            n`${b`Group:`} ${fmtChat(props.chat)}`,
            n`${b`Reason`}: ${props.reason}`,
            i`Check logs for more details`,
          ],
          {
            sep: "\n",
          }
        )
        if (props.inviteLink) reply_markup = new InlineKeyboard().url("Join Group", props.inviteLink)
        break

      case "REGENERATE_LINKS_START":
        msg = fmt(
          ({ b, n }) => [
            b`🔄 Group link regeneration started`,
            n`${b`Requested by:`} ${fmtUser(props.requestedBy)}`,
            n`Every stored group primary invite link will be revoked and replaced.`,
          ],
          { sep: "\n" }
        )
        break

      case "REGENERATE_LINKS_COMPLETE": {
        const displayedFailures = props.failures.slice(0, 10)
        msg = fmt(
          ({ b, n, code }) => [
            props.failures.length === 0
              ? b`✅ Group link regeneration completed`
              : b`⚠️ Group link regeneration completed with errors`,
            n`${b`Requested by:`} ${fmtUser(props.requestedBy)}`,
            n`${b`Groups found:`} ${code`${props.total}`}`,
            n`${b`Links regenerated by Telegram:`} ${code`${props.regenerated}`}`,
            n`${b`Links synchronized to the backend:`} ${code`${props.synchronized}`}`,
            n`${b`Failures:`} ${code`${props.failures.length}`}`,
            ...displayedFailures.map(
              (failure) =>
                n`- ${failure.title} [${code`${failure.telegramId}`}] (${failure.stage.toLowerCase()}): ${failure.reason}`
            ),
            props.failures.length > displayedFailures.length
              ? n`...and ${props.failures.length - displayedFailures.length} more failures. Check application logs for details.`
              : undefined,
          ],
          { sep: "\n" }
        )
        break
      }

      case "REGENERATE_LINKS_ABORTED":
        msg = fmt(
          ({ b, n }) => [
            b`❌ Group link regeneration aborted`,
            n`${b`Requested by:`} ${fmtUser(props.requestedBy)}`,
            n`${b`Reason:`} ${props.reason}`,
          ],
          { sep: "\n" }
        )
        break
    }

    const deliveredLog = await this.log(this.topics.groupManagement, msg, { reply_markup })
    return deliveredLog ? msg : null
  }

  public async grants(props: Types.GrantLog): Promise<string> {
    let msg: string
    switch (props.action) {
      case "USAGE": {
        const { invite_link } = await this.shared.api.getChat(props.chat.id)
        msg = fmt(
          ({ n, b }) => [
            b`💬 Spam-message detected`,
            n`${b`From:`} ${fmtUser(props.from)}`,
            n`${b`Chat:`} ${fmtChat(props.chat, invite_link)}`,
          ],
          { sep: "\n" }
        )
        const itemId = newKeyboardId()
        const usageMenu = await grantMessageMenu(
          {
            target: props.from,
            interrupted: false,
            deleted: false,
            chatId: props.chat.id,
            message: props.message,
          },
          itemId
        )
        const card = await this.log(this.topics.grants, msg, { reply_markup: usageMenu, disable_notification: false })
        if (card)
          await modules
            .get("moderationItems")
            .open(grantedMessageItem(itemId, props.message, props.from), { messageId: card.message_id })
        const copies = await this.forward(this.topics.grants, props.chat.id, [props.message.message_id])
        if (!copies) await this.logMissingCopy(this.topics.grants, props.message)
        return msg
      }

      case "CREATE": {
        msg = fmt(
          ({ n, b }) => [
            b`✳ New Grant`,
            n`${b`Target:`} ${fmtUser(props.target)}`,
            n`${b`By:`} ${fmtGrantActor(props.by)}`,
            props.reason ? n`${b`Reason:`} ${props.reason}` : undefined,
            n`\n${b`Valid since:`} ${fmtDate(props.since)}`,
            n`${b`Valid until:`} ${fmtDate(props.until)}`,
          ],
          { sep: "\n" }
        )

        const createMenu = await grantCreatedMenu(props.target)
        await this.log(this.topics.grants, msg, { reply_markup: createMenu, disable_notification: false })
        return msg
      }

      case "INTERRUPT":
        msg = fmt(
          ({ n, b }) => [
            b`🛑 Grant Interruption`,
            n`${b`Target:`} ${fmtUser(props.target)}`,
            n`${b`By:`} ${fmtGrantActor(props.by)}`,
          ],
          { sep: "\n" }
        )

        await this.log(this.topics.grants, msg, { reply_markup: undefined, disable_notification: false })
        return msg
    }
  }

  public async exception(props: Types.ExceptionLog, context?: string): Promise<string> {
    const contextFmt = context ? fmt(({ n, b }) => n`\n${b`Context:`} ${context}`) : undefined
    let msg: string = ""
    switch (props.type) {
      case "BOT_ERROR":
        msg = fmt(
          ({ b, link, n, i, code, codeblock, skip }) => [
            b`🚨 grammY Error`,
            n`${b`Called Method:`} ${code`${props.error.method}`} ${link(
              "API docs",
              `https://core.telegram.org/bots/api#${props.error.method.toLowerCase()}`
            )}`,

            i`${props.error.error_code}: ${props.error.description}`,
            b`Payload:`,
            codeblock`${JSON.stringify(props.error.payload, null, 2)}`,
            b`Stack:`,
            codeblock`${JSON.stringify(props.error.stack ?? "stack trace not available", null, 2)}`,
            skip`${contextFmt}`,
          ],
          {
            sep: "\n",
          }
        )
        break

      case "HTTP_ERROR":
        msg = fmt(
          ({ n, b, i, skip, codeblock }) => [
            b`🚨 grammY HTTP Error`,
            n`${props.error.name}`,
            i`${props.error.message}`,
            n`${b`Cause:`} ${networkErrorCode(props.error) ?? "unknown"}`,
            b`Stack:`,
            codeblock`${JSON.stringify(props.error.stack ?? "stack trace not available", null, 2)}`,
            skip`${contextFmt}`,
          ],
          {
            sep: "\n",
          }
        )
        break

      case "UNHANDLED_PROMISE":
        msg = fmt(
          ({ b, u, n, i, codeblock, skip }) => [
            b`${u`🛑 UNHANDLED PROMISE REJECTION`}`,
            n`${props.error.name}`,
            i`${props.error.message}`,
            codeblock`${JSON.stringify(props.error.stack ?? "stack trace not available", null, 2)}`,
            skip`${contextFmt}`,
          ],
          {
            sep: "\n",
          }
        )
        break
      case "GENERIC":
        msg = fmt(
          ({ b, n, i, codeblock, skip }) => [
            b`‼ Generic Error`,
            n`${props.error.name}`,
            i`${props.error.message}`,
            codeblock`${JSON.stringify(props.error.stack ?? "stack trace not available", null, 2)}`,
            skip`${contextFmt}`,
          ],
          {
            sep: "\n",
          }
        )
        break

      case "UNKNOWN":
        msg = fmt(
          ({ b, codeblock, skip }) => [
            b`‼ Unknown Error`,
            codeblock`${redactBotToken(JSON.stringify(props.error, null, 2) ?? String(props.error))}`,
            skip`${contextFmt}`,
          ],
          {
            sep: "\n",
          }
        )
        break
    }

    await this.log(this.topics.exceptions, msg)
    return msg
  }

  private async logModActionInChat(p: ModerationAction): Promise<void> {
    if (
      p.action !== "BAN" &&
      p.action !== "KICK" &&
      p.action !== "MUTE" &&
      p.action !== "UNBAN" &&
      p.action !== "UNMUTE"
    )
      return

    const msg = fmt(
      ({ b, n, skip }) => [
        skip`${MOD_ACTION_TITLE(p)}`,
        n`${b`Target:`} ${fmtUser(p.target, false)}`,
        n`${b`Moderator:`} ${fmtUser(p.from, false)}`,
        "duration" in p && p.duration ? n`${b`Duration:`} ${p.duration.raw} (until ${p.duration.dateStr})` : undefined,
        "reason" in p && p.reason ? n`${b`Reason:`} ${p.reason}` : undefined,
      ],
      { sep: "\n" }
    )

    const sent = await this.shared.api
      .sendMessage(p.chat.id, msg, {
        disable_notification: false,
        link_preview_options: { is_disabled: true },
      })
      .catch((error: unknown) => {
        logger.warn(
          { error, action: p.action },
          "[Moderation:logActionInChat] Failed to post moderation action in chat"
        )
        return null
      })
    if (!sent) return

    const deletions: ScheduledDeletions = this.getModule("scheduledDeletions")
    await deletions.schedule(p.chat.id, sent.message_id, IN_CHAT_NOTICE_TTL_MS)
  }
}
