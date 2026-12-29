import { serviceBackend } from "@/backend"
import { hasActiveBanAll } from "@/middlewares/campaign-spam/audit-history"
import type { ModuleShared } from "@/utils/types"
import { wait } from "@/utils/wait"
import type { BanAll } from "../tg-logger/ban-all"
import { isPermanentTelegramError } from "./ban-all-executor"
import type { BanAllOperation } from "./ban-all-latest"

type GuardApi = Pick<ModuleShared["api"], "getChatMember">

/** The latest operation on a target, with its log message while it is queued or running. */
export type LatestBanAll = BanAllOperation & { pendingMessageId: number | null }

export type BanAllRejection =
  | { code: "IN_PROGRESS" }
  | { code: "ALREADY_BANNED" }
  | { code: "NOT_BANNED"; inaccessible: number }

/** Telegram's refusals for a user who was never in the chat, as opposed to a chat the bot cannot read. */
const NEVER_IN_CHAT = /user not found|member not found|invalid user_id|PARTICIPANT_ID_INVALID|USER_ID_INVALID/i

// Keeps a scan of the whole network (about 650 groups) under Telegram's flood limits.
const SCAN_BATCH_SIZE = 25
const SCAN_BATCH_INTERVAL_MS = 1000

/** The groups a BanAll or UnbanAll acts on. */
export async function getBanAllChatIds(): Promise<number[]> {
  const groups = await serviceBackend.tg.groups.getAll.query()
  return groups.filter((g) => !g.hide).map((g) => g.telegramId)
}

type ChatScan = {
  banned: boolean
  /** Chats the bot has no access to. It could not unban the user there either. */
  inaccessible: number
}

/**
 * Looks for a ban in the chats, according to Telegram. Stops at the first one found.
 * Throws when none was found but the lookup can be repeated for some chats.
 */
export async function scanForBan(api: GuardApi, userId: number, chatIds: number[]): Promise<ChatScan> {
  const errors: unknown[] = []
  let inaccessible = 0
  for (let i = 0; i < chatIds.length; i += SCAN_BATCH_SIZE) {
    if (i > 0) await wait(SCAN_BATCH_INTERVAL_MS)
    const members = await Promise.all(
      chatIds.slice(i, i + SCAN_BATCH_SIZE).map((chatId) =>
        api.getChatMember(chatId, userId).catch((error: unknown) => {
          if (!isPermanentTelegramError(error)) errors.push(error)
          else if (!NEVER_IN_CHAT.test(error.description)) inaccessible++
          return null
        })
      )
    )
    if (members.some((member) => member?.status === "kicked")) return { banned: true, inaccessible }
  }

  if (errors.length > 0) throw new AggregateError(errors, `Could not check ${errors.length} of ${chatIds.length} chats`)
  return { banned: false, inaccessible }
}

/**
 * Why a BanAll or UnbanAll would be pointless for this user, or null when it can start.
 * Throws when it cannot be decided, so callers can refuse to start.
 */
export async function findBanAllRejection(
  api: GuardApi,
  type: BanAll["type"],
  targetId: number,
  getLatest: () => Promise<LatestBanAll | null>
): Promise<BanAllRejection | null> {
  const latest = await getLatest()
  // Telegram does not reflect a pending operation yet. It can be reverted, but not repeated.
  if (latest && latest.pendingMessageId !== null) return latest.type === type ? { code: "IN_PROGRESS" } : null

  const history = await serviceBackend.tg.auditLog.getById.query({ targetId })
  const banAllActive = latest ? latest.type === "BAN" : hasActiveBanAll(history)
  if (type === "BAN") return banAllActive ? { code: "ALREADY_BANNED" } : null
  if (banAllActive) return null

  // The audit log misses some single-group bans, so ask Telegram, starting from the groups with a recorded one.
  const recorded = new Set(history.filter((entry) => entry.type === "ban").map((entry) => entry.groupId))
  const chatIds = await getBanAllChatIds()
  const ordered = [...chatIds.filter((id) => recorded.has(id)), ...chatIds.filter((id) => !recorded.has(id))]
  const { banned, inaccessible } = await scanForBan(api, targetId, ordered)
  if (banned) return null

  // The scan takes a while, and a BanAll requested in the meantime can be reverted.
  if ((await getLatest())?.type === "BAN") return null
  return { code: "NOT_BANNED", inaccessible }
}
