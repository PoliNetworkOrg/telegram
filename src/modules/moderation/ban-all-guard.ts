import { serviceBackend } from "@/backend"
import { hasActiveBanAll } from "@/middlewares/campaign-spam/audit-history"
import type { ModuleShared } from "@/utils/types"
import { wait } from "@/utils/wait"
import type { BanAll } from "../tg-logger/ban-all"
import { isPermanentTelegramError } from "./ban-all-executor"

type GuardApi = Pick<ModuleShared["api"], "getChatMember">

export type BanAllRejection = "ALREADY_BANNED" | "NOT_BANNED"

// Keeps a scan of the whole network (about 650 groups) under Telegram's flood limits.
const SCAN_BATCH_SIZE = 25
const SCAN_BATCH_INTERVAL_MS = 1000

/** The groups a BanAll or UnbanAll acts on. */
export async function getBanAllChatIds(): Promise<number[]> {
  const groups = await serviceBackend.tg.groups.getAll.query()
  return groups.filter((g) => !g.hide).map((g) => g.telegramId)
}

/**
 * Whether the user is banned in at least one of the chats, according to Telegram. Stops at the first ban found.
 * Throws when no ban was found but some chats could not be checked.
 */
export async function isBannedInAnyChat(api: GuardApi, userId: number, chatIds: number[]): Promise<boolean> {
  const errors: unknown[] = []
  for (let i = 0; i < chatIds.length; i += SCAN_BATCH_SIZE) {
    if (i > 0) await wait(SCAN_BATCH_INTERVAL_MS)
    const members = await Promise.all(
      chatIds.slice(i, i + SCAN_BATCH_SIZE).map((chatId) =>
        api.getChatMember(chatId, userId).catch((error: unknown) => {
          // Telegram refuses when it does not know the user there, or when the bot could not unban them anyway.
          if (!isPermanentTelegramError(error)) errors.push(error)
          return null
        })
      )
    )
    if (members.some((member) => member?.status === "kicked")) return true
  }

  if (errors.length > 0) throw new AggregateError(errors, `Could not check ${errors.length} of ${chatIds.length} chats`)
  return false
}

/**
 * Why a BanAll or UnbanAll would be pointless for this user, or null when it can start.
 * Throws when it cannot be decided, so callers can refuse to start.
 */
export async function findBanAllRejection(
  api: GuardApi,
  type: BanAll["type"],
  targetId: number
): Promise<BanAllRejection | null> {
  const history = await serviceBackend.tg.auditLog.getById.query({ targetId })
  const banAllActive = hasActiveBanAll(history)
  if (type === "BAN") return banAllActive ? "ALREADY_BANNED" : null
  if (banAllActive) return null

  // The audit log misses some single-group bans, so ask Telegram, starting from the groups with a recorded one.
  const recorded = new Set(history.filter((entry) => entry.type === "ban").map((entry) => entry.groupId))
  const chatIds = await getBanAllChatIds()
  const ordered = [...chatIds.filter((id) => recorded.has(id)), ...chatIds.filter((id) => !recorded.has(id))]
  return (await isBannedInAnyChat(api, targetId, ordered)) ? null : "NOT_BANNED"
}
