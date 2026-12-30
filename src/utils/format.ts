import { randomBytes } from "node:crypto"
import type { Chat, User } from "grammy/types"

/**
 * Internal marker string used to prefix formatted segments.
 * This prevents the main `format` function from re-escaping
 * the markdown characters (*, _, `, etc.) that were intentionally
 * added by the formatter functions (b, i, code, etc.).
 * It is removed in the final step of the `format` function.
 * It is random per process, so text from users cannot contain it, and it is hex,
 * so it has no MarkdownV2 reserved characters.
 * Never store or send the output of a bare formatter: only `fmt` removes the marker.
 */
const BYPASS_ESCAPE = randomBytes(16).toString("hex")

/**
 * Escapes characters that have special meaning in Telegram's MarkdownV2.
 * Characters: \ _ * ` [ ] ( ) ~ > # + - = | { } . !
 * Note: Backtick ` needs careful handling in regex.
 * @param text The text to escape.
 * @returns The escaped text.
 */
export function escapeMarkdownV2(text: string): string {
  // Match any character that needs escaping in MarkdownV2
  // The characters are: \ _ * ` [ ] ( ) ~ > # + - = | { } . !
  // We need to escape the backslash itself in the regex string,
  // and some characters within the character set [] like ] -
  if (text.startsWith(BYPASS_ESCAPE)) return text
  const escapeCharsRegex = /[\\_*[\]()~>#+\-=|{}.!`]/g
  return text.replace(escapeCharsRegex, "\\$&")
}

const parseTemplateString = (parser: (s: string) => string, strings: TemplateStringsArray, ...values: unknown[]) => {
  let result = ""
  for (let i = 0; i < values.length; i++) {
    result += parser(strings[i])
    result += parser(String(values[i])) // Convert value to string
  }
  result += parser(strings[strings.length - 1]) // Add the last static part
  return result
}

type Formatter = (strings: TemplateStringsArray, ...values: unknown[]) => string
type Formatters = {
  n: Formatter
  b: Formatter
  i: Formatter
  u: Formatter
  code: Formatter
  codeblock: Formatter
  /** Whole lines only: put it alone in its string, with `sep: "\n"`. */
  quote: Formatter
  spoiler: Formatter
  strikethrough: Formatter
  skip: Formatter
  link: (text: string, link: string) => string
}

function makeFormatter(formatChar: string, end?: string): Formatter {
  return (string, ...values) => {
    const escaped = parseTemplateString(escapeMarkdownV2, string, ...values)
    return escaped ? `${BYPASS_ESCAPE}${formatChar}${escaped}${formatChar}${end ?? ""}` : ""
  }
}

const formatters: Formatters = {
  n: makeFormatter(""),
  b: makeFormatter("*"),
  i: makeFormatter("_", "**"),
  u: makeFormatter("__"),
  strikethrough: makeFormatter("~"),
  spoiler: makeFormatter("||"),
  code: makeFormatter("`"),
  codeblock: makeFormatter("```\n"),
  quote: (string, ...values) => {
    const escaped = parseTemplateString(escapeMarkdownV2, string, ...values)
    return `${BYPASS_ESCAPE}>${escaped.replace(/\r?\n/g, "\n>")}`
  },
  skip: (str, ...val) => {
    const msg = `${BYPASS_ESCAPE}${parseTemplateString((s) => s, str, ...val)}`
    return msg
  },
  link: (text, link) => {
    if (!text || !link) return ""
    return `${BYPASS_ESCAPE}[${escapeMarkdownV2(text)}](${escapeMarkdownV2(link)})`
  },
}

type FormatOptions = {
  sep?: string
  end?: string
}

/**
 * Main function to generate a formatted string for Telegram using MarkdownV2.
 * It takes a callback function that receives formatting utilities and should return
 * an array of strings (plain or formatted using the utilities).
 * These strings are then joined, escaped appropriately, and finalized.
 *
 * @param cb A callback function that receives the `Formatters` object and must return a string or an array of strings.
 * Use the formatters (e.g., `b`tag``, `i`tag``, `link(text, url)`) inside this callback to create formatted segments.
 * Plain strings returned in the array will be automatically escaped.
 * @param opts Optional configuration for the separator and end string.
 * @returns A single string formatted with Telegram MarkdownV2, ready to be sent.
 *
 * `NOTE`: if you split your message into multiple formats, you must use the `skip` formatter to join them
 * ```typescript
 * const part1 = fmt({ b } => [b`hello`, `world`])
 * const part2 = fmt({ i } => [i`everything`, `is`])
 * const response = fmt(({ skip, u }) => [skip`${part1}`, skip`${part2}`, u`fine`])
 * ```
 *
 * `NOTE`: You should put parts without formatting in their own strings.
 * If you want to compose formatted and not formatted in a single string,
 * please use the `n` formatter for the non-formatted parts
 * ```typescript
 * const response = fmt(({ n, b }) => n`(normal with ${b`bold`})`)
 * ```
 *
 * @example
 * const message = fmt(({ b, i, link, code }) => [
 *   "User:",
 *   b`John Doe`,
 *   i`(ID: 12345)`,
 *   "Action:",
 *   code`login`,
 *   "Info:",
 *   link("User Profile", "http://example.com/user/12345")
 * ], { sep: "\n", end: "\n--- End of Report ---" });
 * // Produces a multi-line message with bold, italic, code, and link formatting.
 */
export function fmt(cb: (formatters: Formatters) => string | (string | undefined)[], opts: FormatOptions = {}): string {
  const res = typeof cb === "function" ? cb(formatters) : cb
  const end = opts.end ?? ""
  const sep = opts.sep ?? " "

  if (typeof res === "string") {
    const str = !res.startsWith(BYPASS_ESCAPE) ? escapeMarkdownV2(res) : res
    return str.replaceAll(BYPASS_ESCAPE, "") + end
  }
  return (
    res
      .filter((i) => i !== undefined)
      .map((s) => (!s.startsWith(BYPASS_ESCAPE) ? escapeMarkdownV2(s) : s))
      .join(sep)
      .replaceAll(BYPASS_ESCAPE, "") + end
  )
}

export function fmtUser(
  user: Partial<Pick<User, "id" | "first_name" | "last_name">> & { id: number },
  showId: boolean = true
): string {
  const fullname = user.last_name ? `${user.first_name} ${user.last_name}` : user.first_name
  return showId
    ? formatters.n`${formatters.link(fullname ?? "[no-name]", `tg://user?id=${user.id}`)} [${formatters.code`${user.id}`}]`
    : formatters.n`${formatters.link(fullname ?? "[no-name]", `tg://user?id=${user.id}`)}`
}

export function fmtChat(chat: Chat, inviteLink?: string): string {
  if (!chat.title && !inviteLink) return formatters.n`${formatters.i`[no-name]`} [${formatters.code`${chat.id}`}]`
  return formatters.n`${inviteLink && chat.title ? formatters.link(chat.title, inviteLink) : chat.title} [${formatters.code`${chat.id}`}]`
}

/** A chat that writes in a group. Its title is in code, so that Telegram does not make a link of what it contains. */
export function fmtSenderChat(chat: Chat): string {
  return formatters.n`${formatters.code`${chat.title ?? "[no-name]"}`} [${formatters.code`${chat.id}`}]`
}

export function fmtDate(date: Date): string {
  return date.toLocaleString("it", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}

const languageNames = new Intl.DisplayNames("en", { type: "language" })

/** The English name of a BCP 47 tag, e.g. "Simplified Chinese" for "zh-Hans"; what is not a tag stays as it is. */
export function fmtLanguage(tag: string): string {
  try {
    return languageNames.of(tag) ?? tag
  } catch {
    return tag
  }
}
