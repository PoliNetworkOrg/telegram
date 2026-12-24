import { decodeEscapes, hostMatchesDomain, parseUrl } from "./hostnames"

export type Invite = { service: "telegram" | "discord" | "whatsapp"; code: string }

/**
 * Where a link that may be an invite starts: `tg:`, or one of these hosts or their subdomains, only at the start of a
 * hostname (not inside `invest.me`).
 */
const LINK_START =
  /(?<![a-z0-9.-])(?:tg:|(?:[a-z0-9-]+\.)*(?:t\.me|telegram\.(?:me|dog|org)|discord\.gg|discord(?:app)?\.com|whatsapp\.com)\.?(?::\d*)?[/\\?#])/gi
const TELEGRAM_HOSTS = ["t.me", "telegram.me", "telegram.dog"]

/** What ends a link. A browser drops U+FEFF from a host, although `\s` matches it. */
const SPACE = /[^\S\ufeff]+/

/** Only hosts have dots, so `t.me.example.com:443/` does not start with a scheme. */
const SCHEME = /^[a-z][a-z\d+-]*:/i
const SCHEME_AND_HOST = /^[a-z][a-z\d+-]*:\/\//i

/** A `.` or `..` path segment, also escaped: a browser removes it, Telegram's apps keep it. */
const DOT_SEGMENT = /(?<=[/\\])(?:\.|%2e){1,2}(?=[/\\?#]|$)/gi

/** What Telegram for iOS skips at the start of a path: `//x`, also after `/s`. */
const IOS_SKIPPED = /^\/(?:s\/)?\/[^/]*(?=\/)/

/** U+FEFF at the start, also escaped. */
const BYTE_ORDER_MARK = /^(?:\ufeff|%EF%BB%BF)/i

/** `t.me/+<phone number>` opens a chat with that person. */
const PHONE_NUMBER = /^\d{1,15}$/

/**
 * `/+<code>` or `/joinchat/<code>` and the like. Telegram also reads a space as the `+`, and its apps skip `/s` in front,
 * use other names for `addlist`, and differ on which of these they know: a code in any of them has to be ours.
 */
const TELEGRAM_INVITE_PATH = /^\/+(?:s\/+)*(?:[+ ]|(joinchat|joinchannel|addlist|folder|list)\/+)([^/]*)/i

/**
 * The invites in strings that are either a URL (from a Telegram entity, maybe without `https://`) or text containing
 * links. Each link is parsed as a browser does, so escapes, ports and `..` do not hide its code. Codes keep their case
 * and stop at the first character that cannot be part of one.
 */
export function extractInvites(inputs: string[]): Invite[] {
  const links = new Set<string>()
  for (const input of inputs) {
    if (!SPACE.test(input)) {
      if (SCHEME.test(input)) links.add(input)
      // without `//` after it, what looks like a scheme can be the name in `user:pass@host/`
      if (!SCHEME_AND_HOST.test(input)) links.add(`https://${input}`)
    }
    for (const word of input.split(SPACE)) {
      const starts = [...word.matchAll(LINK_START)].map(({ index }) => index)
      // Two joined links are both found. Only the first is read to the end of the word: reading them all to there takes
      // too long when there are many, and Telegram marks each link it opens with an entity, which is read whole above
      starts.forEach((start, i) => {
        const link = word.slice(start, i === 0 ? undefined : starts[i + 1])
        links.add(/^tg:/i.test(link) ? link : `https://${link}`)
      })
    }
  }
  const invites = [...links].flatMap((link) => parseInvites(link))
  return [...new Map(invites.map((invite) => [`${invite.service} ${invite.code}`, invite])).values()]
}

/** A link is read both as a browser does and as it is written: the apps still open `t.me/+code/..`. */
function parseInvites(link: string, nested = false): Invite[] {
  return [...new Set([link, link.replace(DOT_SEGMENT, "~")])].flatMap((reading) => {
    const url = parseUrl(reading)
    return url ? urlInvites(url, nested) : []
  })
}

function urlInvites(url: URL, nested: boolean): Invite[] {
  if (url.protocol === "tg:") return telegramAppInvites(url)

  const host = url.hostname.replace(/\.$/, "")
  const on = (domain: string) => hostMatchesDomain(host, domain)
  const path = decodeEscapes(url.pathname)
  const pathAfterName = `/${host.split(".")[0]}${path}`

  if (TELEGRAM_HOSTS.some(on)) {
    // Telegram for Android opens `<name>.t.me/<path>` as `t.me/<name>/<path>`, and Telegram for iOS takes the `//x` of
    // `t.me//x/<path>` for a host and opens `t.me/<path>`
    const pathAfterSkipped = decodeEscapes(url.pathname.replace(IOS_SKIPPED, ""))
    return [path, pathAfterName, pathAfterSkipped].flatMap(telegramPathInvite)
  }
  // it also only looks at how the host starts, so it opens `joinchat.t.me.example.com/<code>` as well
  if (/^(?:joinchat|addlist|folder)\.t\.me/.test(host)) return telegramPathInvite(pathAfterName)
  if (on("telegram.org")) {
    if (nested) return []
    // Telegram Web takes a `tg:` link in its fragment, after the first `?` if there is one:
    // `web.telegram.org/k/#?tgaddr=tg%3A%2F%2Fjoin...`
    return [url.hash.slice(1), url.hash.slice(url.hash.indexOf("?") + 1)]
      .flatMap((params) => new URLSearchParams(params).getAll("tgaddr"))
      .flatMap((address) => parseInvites(address, true))
  }
  if (on("whatsapp.com")) return invite("whatsapp", path.match(/^\/+([\w-]+)/)?.[1])
  if (on("discord.gg")) return invite("discord", path.match(/^\/+(?:invite\/+)?([\w-]+)/i)?.[1])
  if (on("discord.com") || on("discordapp.com")) return invite("discord", path.match(/^\/+invite\/+([\w-]+)/i)?.[1])
  return []
}

function telegramPathInvite(path: string): Invite[] {
  const [, name, rest] = path.match(TELEGRAM_INVITE_PATH) ?? []
  if (rest === undefined) return []
  if (name) return telegramInvite(rest)
  // Telegram for Android drops every `+` in this part of the path
  const invites = telegramInvite(rest.replace(/\+/g, ""))
  return invites.filter(({ code }) => !PHONE_NUMBER.test(code))
}

/** `tg://join?invite=<code>`, `tg://addlist?slug=<code>`, `tg://resolve` and `tg://boost`, with or without the slashes. */
function telegramAppInvites(url: URL): Invite[] {
  // Android only looks at how the action starts
  const action = decodeEscapes(`${url.hostname}${url.pathname}`).replace(/^\/+/, "").toLowerCase()
  const escaped = url.search.slice(1).split("&").filter(Boolean)
  const params = [...url.searchParams].map(([name, value], i) => param(name, value, escaped[i]))
  // when a character of the link is not valid in a URL, iOS decodes no escape of the parameters: for the `t.me` links
  // it makes, they are also read as they are written
  const written = escaped.map((text) => {
    const [name, ...value] = text.split("=")
    return param(name, value.join("="), text)
  })
  // all of them, in any case: the apps differ on which one they read
  const values = (key: string, from = params) =>
    from.filter(({ name }) => name.toLowerCase() === key).map(({ value }) => value)

  if (action.startsWith("join")) return values("invite").flatMap(telegramInvite)
  if (action.startsWith("addlist")) return values("slug").flatMap(telegramInvite)
  // iOS opens the `t.me` link it makes of these. For `resolve` it takes the last of each parameter, named exactly so:
  // reading only that one also keeps a message full of them fast. It skips every value whose escapes are not valid
  // UTF-8, so the link is read once with those values and once without: never a mix of the two
  if (action.startsWith("resolve")) {
    const read = (from: Param[], isRead: (escaped: string) => boolean = () => true) => {
      const last = (key: string) =>
        from.findLast((param) => param.name === key && param.value !== "" && isRead(param.escaped))?.value ?? ""
      return [`+${last("phone")}`, `${last("domain")}/${last("appname")}`]
    }
    const paths = [...read(params), ...read(params, hasValidEscapes), ...read(written)]
    return [...new Set(paths)].flatMap(telegramLinkInvites)
  }
  if (action.startsWith("boost")) {
    return [...values("domain"), ...values("domain", written)].flatMap(telegramLinkInvites)
  }
  return []
}

type Param = { name: string; value: string; escaped: string }

/** A parameter of a `tg:` link. iOS drops a U+FEFF that starts a name or a value. */
function param(name: string, value: string, escaped: string): Param {
  return { name: name.replace(BYTE_ORDER_MARK, ""), value: value.replace(BYTE_ORDER_MARK, ""), escaped }
}

/** Whether the escapes decode to valid UTF-8. A `%` that starts no escape is a plain character. */
function hasValidEscapes(text: string): boolean {
  try {
    decodeURIComponent(text.replace(/%(?![0-9a-f]{2})/gi, "%25"))
    return true
  } catch {
    return false
  }
}

function telegramLinkInvites(path: string): Invite[] {
  return parseInvites(`https://t.me/${path}`)
}

/** A `+` or space before the code is skipped: `t.me/joinchat/+<code>` */
function telegramInvite(value: string): Invite[] {
  return invite("telegram", value.match(/^[+ ]*([\w-]+)/)?.[1])
}

function invite(service: Invite["service"], code: string | undefined): Invite[] {
  return code ? [{ service, code }] : []
}
