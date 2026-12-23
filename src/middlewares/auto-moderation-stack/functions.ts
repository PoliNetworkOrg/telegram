import { serviceBackend } from "@/backend"
import { BANNED_DOMAINS, POLINETWORK_DISCORD_GUILD_ID } from "./constants"
import { containsBannedDomain } from "./hostnames"

// Hosts are matched case-insensitively and only at the start of a hostname (not inside `invest.me`).
// Codes keep their case and stop at the first character that cannot be part of one.
const HOST_START = String.raw`(?<![a-z0-9.-])(?:www\.)?`
const DISCORD_INVITE = new RegExp(String.raw`${HOST_START}(?:discord\.gg|discord(?:app)?\.com\/invite)\/([\w-]+)`, "gi")
const WHATSAPP_INVITE = /whatsapp\.com\/([\w-]+)/gi
const TELEGRAM_INVITE = new RegExp(
  String.raw`${HOST_START}(?:t\.me|telegram\.(?:me|dog))\/(?:joinchat\/|\+|addlist\/)([\w-]+)|tg:\/\/join\?invite=([\w-]+)`,
  "gi"
)

/**
 * checks an array of strings for domains which are not allowed in our groups
 *
 * @param links array of strings that may contain a link
 * @returns false if the link is NOT allowed, true otherwise
 */
export async function checkForAllowedLinks(links: string[]): Promise<boolean> {
  for (const url of links) {
    // these websites are simply not allowed
    if (containsBannedDomain(url, BANNED_DOMAINS)) return false

    // specific discord invites handling
    const discordMatches = url.matchAll(DISCORD_INVITE)
    for (const match of discordMatches) {
      const code = match[1]
      const isPolinetworkDiscord = await fetch(`https://discordapp.com/api/invites/${code}`)
        .then((res) => res.json())
        .then((v) => v?.guild?.id === POLINETWORK_DISCORD_GUILD_ID)
        .catch(() => false)
      if (!isPolinetworkDiscord) return false
    }

    // specific whatsapp invites handling
    const whatsappMatches = url.matchAll(WHATSAPP_INVITE)
    for (const match of whatsappMatches) {
      const _code = match[1]
      // TODO: somehow manage to understand if the link is one of our groups???
      return false
    }

    // specific telegram invites handling
    // TODO: check more ways to prevent spam?
    const telegramMatches = url.matchAll(TELEGRAM_INVITE)
    for (const match of telegramMatches) {
      const code = match[1] ?? match[2]
      // canonicalize the link to avoid issues with different formats (e.g t.me/joinchat/xxxx vs t.me/+xxxx)
      const inviteLink = `https://t.me/+${code}`
      const isOurs = await serviceBackend.tg.groups.getByInviteLink
        .query({ inviteLink })
        .then((group) => group !== null)
        .catch(() => true) // fail open: if the check fails, we assume the link is fine
      if (!isOurs) return false
    }
  }

  return true
}
