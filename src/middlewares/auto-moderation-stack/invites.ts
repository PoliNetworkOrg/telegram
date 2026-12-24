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
 * The invites in a string that is either a URL (a Telegram `text_link` entity) or text containing links. Each link is
 * parsed as a browser does, so escapes, ports and `..` do not hide its code. Codes keep their case and stop at the
 * first character that cannot be part of one.
 */
export function extractInvites(input: string): Invite[] {
  const links = /\s/.test(input) ? [] : [input] // a URL on its own, e.g. from entities
  for (const { index } of input.matchAll(LINK_START)) {
    const link = input.slice(index).split(/\s/, 1)[0]
    links.push(/^tg:/i.test(link) ? link : `https://${link}`)
  }
  const invites = new Map<string, Invite>()
  for (const link of links) {
    // as a browser reads it and as it is written: the apps still open `t.me/+code/..`
    for (const reading of new Set([link, link.replace(DOT_SEGMENT, "~")])) {
      const invite = parseInvite(reading)
      if (invite) invites.set(`${invite.service} ${invite.code}`, invite)
    }
  }
  return [...invites.values()]
}

function parseInvite(link: string, nested = false): Invite | null {
  let url: URL
  try {
    url = new URL(link)
  } catch {
    return null
  }
  if (url.protocol === "tg:") return telegramAppInvite(url)

  const host = url.hostname.replace(/\.$/, "")
  const on = (domain: string) => hostMatchesDomain(host, domain)
  const path = decode(url.pathname)

  if (TELEGRAM_HOSTS.some(on)) {
    // Telegram also reads a space as the `+`, and Telegram for Android drops every `+` in that part of the path
    const plus = path.match(/^\/+(?:s\/+)?[+ ]([^/]*)/)
    const code = plus
      ? plus[1].replace(/[+ ]/g, "").match(/^[\w-]+/)?.[0]
      : path.match(/^\/+(?:s\/+)?(?:joinchat|joinchannel|addlist)\/+([\w-]+)/i)?.[1]
    if (!code || (plus && PHONE_NUMBER.test(code))) return null
    return { service: "telegram", code }
  }
  if (on("telegram.org")) {
    // Telegram Web takes a `tg:` link in its fragment: `web.telegram.org/k/#?tgaddr=tg%3A%2F%2Fjoin...`
    const address = new URLSearchParams(url.hash.replace(/^#\??/, "")).get("tgaddr")
    return address && !nested ? parseInvite(address, true) : null
  }
  if (on("whatsapp.com")) {
    const code = path.match(/^\/+([\w-]+)/)?.[1]
    return code ? { service: "whatsapp", code } : null
  }
  const discord = on("discord.gg") ? /^\/+(?:invite\/+)?([\w-]+)/i : /^\/+invite\/+([\w-]+)/i
  if (on("discord.gg") || on("discord.com") || on("discordapp.com")) {
    const code = path.match(discord)?.[1]
    return code ? { service: "discord", code } : null
  }
  return null
}

/** `tg://join?invite=<code>` and `tg://addlist?slug=<code>`, with or without the slashes. */
function telegramAppInvite(url: URL): Invite | null {
  const action = `${url.hostname}${url.pathname}`.replace(/^\/+|\/+$/g, "").toLowerCase()
  const key = action === "join" ? "invite" : action === "addlist" ? "slug" : null
  // Telegram Desktop ignores the case of the parameter's name too
  const value = key && [...url.searchParams].find(([name]) => name.toLowerCase() === key)?.[1]
  const code = value?.match(/^[\w-]+/)?.[0]
  return code ? { service: "telegram", code } : null
}

/** Escapes that decode to nothing valid become `_`, so the code they are in is not taken for another one. */
function decode(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path.replace(/%[0-9a-f]{2}/gi, "_")
  }
}
