/**
 * The backend's `src/moderation/contract.ts` and `PressModerationButton` (`src/websocket/telegram.ts`).
 * TODO: import them from `@polinetwork/backend` once a release has them.
 */
export type ItemKind = "report" | "campaign_review" | "granted_message"

export const ITEM_ACTIONS = {
  report: ["ignore", "delete", "kick", "ban", "ban_all"],
  campaign_review: ["confirm", "release"],
  granted_message: ["delete", "interrupt"],
} as const satisfies Record<ItemKind, readonly string[]>
export type ItemAction = (typeof ITEM_ACTIONS)[ItemKind][number]

export type ItemOutcome =
  | "ignored"
  | "deleted"
  | "kicked"
  | "banned"
  | "already_banned"
  | "ban_all"
  | "confirmed"
  | "released"
  | "superseded"
  | "handled"

type Person = { id: number; name: string; username: string | null }

/** A message in English; `from` is the language it was in, as a BCP 47 tag such as "fr" or "zh-Hans". */
export type Translation = { text: string; from: string }

export type ItemMessage = {
  text: string | null
  /** Only for a reported or suspicious message that needed one. */
  translation?: Translation
  /** What it carries besides the text, e.g. "photo". */
  media: string | null
  sentAt: Date
  url: string | null
}

export type ItemReview = {
  source: "join_request" | "member_join" | "message"
  suspicion: "high" | "medium" | "low"
  reasons: string[]
  topics: string[]
  hiddenLinks: string[]
  edit: { originalText: string | null; secondsAfterPost: number } | null
  /** Null without a message. */
  messageDeleted: boolean | null
  attempts: number
  firstAttemptAt: Date | null
  mutedUntil: Date | null
  joinedAt: Date | null
}

/** A card waiting for a moderator, as the dashboard shows it: always its whole state. */
export type ModerationItem = {
  /** The id of the card's keyboard. */
  id: string
  kind: ItemKind
  /** Grows with every change, so that the backend never replaces a state with an older one. */
  version: number
  openedAt: Date
  expiresAt: Date
  target: Person
  chat: { id: number; title: string }
  reporter: Person | null
  cardUrl: string | null
  message: ItemMessage | null
  review: ItemReview | null
  done: ItemAction[]
  resolution: {
    outcome: ItemOutcome
    at: Date
    via: "telegram" | "dashboard"
    by: { id: number; name: string } | null
  } | null
}

/** A button pressed from the dashboard. */
export type PressRequest = {
  itemId: string
  action: ItemAction
  actor: { sub: string | null; telegramId: string | null; displayName: string }
}

export type PressAnswer = {
  /**
   * - `done`: the action took effect.
   * - `refused`: it did not, and `message` says why.
   * - `gone`: the card can no longer be acted on.
   * - `unavailable`: its state cannot be read right now; nothing happened.
   */
  status: "done" | "refused" | "gone" | "unavailable"
  message: string | null
  item: ModerationItem | null
}

/**
 * The menu behind each kind of card. The menus are created while the modules load: keep this file free of imports, so
 * that no import cycle can leave it undefined by then.
 */
export const ITEM_MENU = {
  report: "report-command",
  campaign_review: "campaign-spam-review",
  granted_message: "grants-message",
} as const satisfies Record<ItemKind, string>
