import { serviceBackend } from "@/backend"
import { logger } from "@/logger"
import { withTimeout } from "@/utils/wait"
import type { Translation } from "./contract"
import { cut } from "./item"

/** The backend's limit. */
const MAX_TEXT = 4096
/** A little more than the backend gives the translator: the card waits for this. */
const TIMEOUT_MS = 5_000

/** Not in the published types yet, see `contract.ts`. */
type TranslateBackend = {
  tg: {
    moderation: {
      translate: {
        mutate(input: { text: string }, options: { signal: AbortSignal }): Promise<{ translation: Translation | null }>
      }
    }
  }
}

/**
 * A message in English, or null when it is in a language moderators read or can't be translated. Never throws: without
 * a translation, or with a backend that does not have it yet, the card goes out as it is.
 */
export async function translateForModerators(text: string | null): Promise<Translation | null> {
  if (!text) return null
  try {
    const { moderation } = (serviceBackend as unknown as TranslateBackend).tg
    // The signal alone is not enough: it does not interrupt the wait for a token, nor a request that tRPC shares with
    // calls that have no signal.
    const asked = moderation.translate.mutate(
      { text: cut(text, MAX_TEXT) },
      { signal: AbortSignal.timeout(TIMEOUT_MS) }
    )
    return (await withTimeout(asked, TIMEOUT_MS)).translation
  } catch (error) {
    logger.warn({ err: error }, "[Moderation] Cannot translate a message")
    return null
  }
}
