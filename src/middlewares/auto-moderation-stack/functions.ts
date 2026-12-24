import { serviceBackend } from "@/backend"
import { BANNED_DOMAINS, POLINETWORK_DISCORD_GUILD_ID } from "./constants"
import { containsBannedDomain } from "./hostnames"
import { extractInvites } from "./invites"

/**
 * checks an array of strings for domains which are not allowed in our groups
 *
 * @param links array of strings that may contain a link
 * @returns false if the link is NOT allowed, true otherwise
 */
export async function checkForAllowedLinks(links: string[]): Promise<boolean> {
  // these websites are simply not allowed
  if (links.some((link) => containsBannedDomain(link, BANNED_DOMAINS))) return false

  // read together, so an invite that is both in the text and in an entity is looked up once
  for (const { service, code } of extractInvites(links)) {
    // TODO: somehow manage to understand if a whatsapp link is one of our groups???
    if (service === "whatsapp") return false

    if (service === "discord") {
      const isPolinetworkDiscord = await fetch(`https://discordapp.com/api/invites/${code}`)
        .then((res) => res.json())
        .then((v) => v?.guild?.id === POLINETWORK_DISCORD_GUILD_ID)
        .catch(() => false)
      if (!isPolinetworkDiscord) return false
      continue
    }

    // canonicalize the link to avoid issues with different formats (e.g t.me/joinchat/xxxx vs t.me/+xxxx)
    const isOurs = await serviceBackend.tg.groups.getByInviteLink
      .query({ inviteLink: `https://t.me/+${code}` })
      .then((group) => group !== null)
      .catch(() => true) // fail open: if the check fails, we assume the link is fine
    if (!isOurs) return false
  }

  return true
}
