import { UnrecoverableError } from "bullmq"
import { GrammyError } from "grammy"
import type { ModuleShared } from "@/utils/types"
import type { BanJobCommand, BanJobData } from "./ban-all-flow"
import { changeMember } from "./member-status"

type ExecutorApi = Pick<ModuleShared["api"], "banChatMember" | "unbanChatMember">

export type DeleteAllLastMessages = (userId: number, chatId: number) => Promise<void>

export function isPermanentTelegramError(error: unknown): error is GrammyError {
  return error instanceof GrammyError && error.error_code >= 400 && error.error_code < 500 && error.error_code !== 429
}

function throwJobErrors(errors: unknown[]): never {
  const retryableError = errors.find((error) => !isPermanentTelegramError(error))
  if (retryableError) throw retryableError

  const permanentError = errors[0]
  throw new UnrecoverableError(permanentError instanceof Error ? permanentError.message : String(permanentError))
}

export async function executeBanAllJob(
  api: ExecutorApi,
  job: { name: BanJobCommand; data: BanJobData },
  deleteAllLastMessages: DeleteAllLastMessages
): Promise<void> {
  const { chatId, targetId } = job.data
  switch (job.name) {
    case "ban": {
      const [banResult, deletionResult] = await Promise.allSettled([
        changeMember(chatId, targetId, () => api.banChatMember(chatId, targetId, { revoke_messages: true })),
        deleteAllLastMessages(targetId, chatId),
      ])

      const errors: unknown[] = []
      if (banResult.status === "rejected") errors.push(banResult.reason)
      else if (!banResult.value) errors.push(new Error("Failed to ban user"))
      if (deletionResult.status === "rejected") errors.push(deletionResult.reason)

      if (errors.length > 0) throwJobErrors(errors)
      return
    }
    case "unban": {
      try {
        // Without only_if_banned, Telegram removes the user from the groups they are a member of.
        const success = await changeMember(chatId, targetId, () =>
          api.unbanChatMember(chatId, targetId, { only_if_banned: true })
        )
        if (!success) throw new Error("Failed to unban user")
        return
      } catch (error) {
        return throwJobErrors([error])
      }
    }
    default:
      throw new Error("Unknown job command")
  }
}
