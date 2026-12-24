import { hostMatchesDomain } from "./hostnames"

export type Invite = { service: "telegram" | "discord" | "whatsapp"; code: string }

/**
 * Where a link that may be an invite starts: `tg:`, or one of these hosts or their subdomains, only at the start of a
 * hostname (not inside `invest.me`). Each link is read from here to the next space, so two joined links are both found.
 */
const LINK_START =
  /(?<![a-z0-9.-])(?:tg:|(?:[a-z0-9-]+\.)*(?:t\.me|telegram\.(?:me|dog|org)|discord\.gg|discord(?:app)?\.com|whatsapp\.com)\.?(?::\d*)?[/\\?#])/gi
const TELEGRAM_HOSTS = ["t.me", "telegram.me", "telegram.dog"]

/** A `.` or `..` path segment, also escaped: a browser removes it, Telegram's apps keep it. */
const DOT_SEGMENT = /(?<=[/\\])(?:\.|%2e){1,2}(?=[/\\?#]|$)/gi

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
    if (!/\s/.test(input)) links.add(/^[a-z][a-z\d+.-]*:/i.test(input) ? input : `https://${input}`)
    for (const { index } of input.matchAll(LINK_START)) {
      const link = input.slice(index).split(/\s/, 1)[0]
      links.add(/^tg:/i.test(link) ? link : `https://${link}`)
    }
  }
  const invites = [...links].flatMap((link) => parseInvites(link))
  return [...new Map(invites.map((invite) => [`${invite.service} ${invite.code}`, invite])).values()]
}

/** A link is read both as a browser does and as it is written: the apps still open `t.me/+code/..`. */
function parseInvites(link: string, nested = false): Invite[] {
  return [...new Set([link, link.replace(DOT_SEGMENT, "~")])].flatMap((reading) =>
    URL.canParse(reading) ? urlInvites(new URL(reading), nested) : []
  )
}

function urlInvites(url: URL, nested: boolean): Invite[] {
  if (url.protocol === "tg:") return telegramAppInvites(url)

  const host = url.hostname.replace(/\.$/, "")
  const on = (domain: string) => hostMatchesDomain(host, domain)
  const path = decode(url.pathname)

  if (TELEGRAM_HOSTS.some(on)) {
    // Telegram for Android opens `<name>.t.me/<path>` as `t.me/<name>/<path>`
    return [path, `/${host.split(".")[0]}${path}`].flatMap(telegramPathInvite)
  }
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

/** `tg://join?invite=<code>`, `tg://addlist?slug=<code>` and `tg://resolve`, with or without the slashes. */
function telegramAppInvites(url: URL): Invite[] {
  // Android only looks at how the action starts
  const action = decode(`${url.hostname}${url.pathname}`).replace(/^\/+/, "").toLowerCase()
  // all of them, in any case: the apps differ on which one they read
  const values = (key: string) =>
    [...url.searchParams].filter(([name]) => name.toLowerCase() === key).map(([, value]) => value)

  if (action.startsWith("join")) return values("invite").flatMap(telegramInvite)
  if (action.startsWith("addlist")) return values("slug").flatMap(telegramInvite)
  if (action.startsWith("resolve")) {
    // iOS turns these into `t.me/+<phone>` and `t.me/<domain>/<appname>`, with the last `appname`
    const app = values("appname").at(-1) ?? ""
    const paths = [...values("phone").map((phone) => `+${phone}`), ...values("domain").map((name) => `${name}/${app}`)]
    return paths.flatMap((path) => parseInvites(`https://t.me/${path}`))
  }
  return []
}

/** A `+` or space before the code is skipped: `t.me/joinchat/+<code>` */
function telegramInvite(value: string): Invite[] {
  return invite("telegram", value.match(/^[+ ]*([\w-]+)/)?.[1])
}

function invite(service: Invite["service"], code: string | undefined): Invite[] {
  return code ? [{ service, code }] : []
}

/** Escapes that decode to nothing valid become `_`, so the code they are in is not taken for another one. */
function decode(path: string): string {
  return path.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => {
    try {
      return decodeURIComponent(escapes)
    } catch {
      return decodeURIComponent(escapes.replace(/%[89a-f]./gi, "_"))
    }
  })
}
