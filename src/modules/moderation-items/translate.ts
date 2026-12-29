import { serviceBackend } from "@/backend"
import { logger } from "@/logger"
import type { Translation } from "./contract"
import { cut } from "./item"

/** The backend's limit. */
const MAX_TEXT = 4096
/** A little more than the backend gives the translator: the report waits for this. */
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
 * A reported text in English, or null when it is in a language moderators read or can't be translated. Never throws:
 * without a translation, or with a backend that does not have it yet, the report goes out as it is.
 */
export async function translateReported(text: string | null): Promise<Translation | null> {
  if (!text) return null
  try {
    const { moderation } = (serviceBackend as unknown as TranslateBackend).tg
    const options = { signal: AbortSignal.timeout(TIMEOUT_MS) }
    return (await moderation.translate.mutate({ text: cut(text, MAX_TEXT) }, options)).translation
  } catch (error) {
    logger.warn({ err: error }, "[REPORT] Cannot translate the reported message")
    return null
  }
}
