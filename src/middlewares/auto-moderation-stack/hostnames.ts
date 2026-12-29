// a dotted hostname, with or without a scheme in front (`bit.ly/abc`); the lookbehind tries each run of letters, digits
// and hyphens only from its start, so a long one is not scanned again from every character
const HOSTNAME_REGEX = /(?=[a-z0-9])(?<![a-z0-9]-*)((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]*[a-z0-9])/gi

/** The longest hostname there is, and a port. */
const MAX_HOST_LENGTH = 253 + ":65535".length

/**
 * `new URL()`, or null if the string is not a URL. A host too long to exist is refused first, because converting
 * thousands of non-Latin characters to punycode is slow. Characters a browser drops from the host do not count.
 */
export function parseUrl(link: string): URL | null {
  const authority = link.match(/^(?:https?|wss?|ftp):[/\\]*([^/\\?#]*)/i)?.[1] ?? ""
  const host = decodeEscapes(authority.slice(authority.lastIndexOf("@") + 1))
  if (host.replace(/\p{Default_Ignorable_Code_Point}/gu, "").length > MAX_HOST_LENGTH) return null
  return URL.parse(link)
}

/** Escapes that decode to nothing valid become `_`, so the code they are in is not taken for another one. */
export function decodeEscapes(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => {
    try {
      return decodeURIComponent(escapes)
    } catch {
      return decodeURIComponent(escapes.replace(/%[89a-f]./gi, "_"))
    }
  })
}

function normalizeHostname(host: string): string {
  return host.toLowerCase().replace(/^www\./, "")
}

/**
 * Extracts normalized (lowercase) hostnames from a string that is either a URL
 * (e.g. a Telegram `text_link` entity) or free text containing URLs.
 */
export function extractHostnames(input: string): string[] {
  const hosts = new Set<string>()

  // well-formed absolute URL, e.g. from entities
  const parsed = parseUrl(input)
  if (parsed?.hostname) hosts.add(normalizeHostname(parsed.hostname.replace(/\.$/, "")))

  for (const match of input.matchAll(HOSTNAME_REGEX)) hosts.add(normalizeHostname(match[1]))
  return [...hosts]
}

/**
 * A hostname matches a banned domain if it is the domain itself or a subdomain of it
 * (dot-delimited suffix), so `mateapp.it` and `www.mateapp.it` match but `climateapp.it` does not.
 */
export function hostMatchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

/**
 * Whether `input` contains a link to one of the banned entries.
 * Entries without a path are matched against hostnames; entries with a path
 * (e.g. `amazon.it/gp/student`) are matched against the lowercased input.
 */
export function containsBannedDomain(input: string, banned: readonly string[]): boolean {
  const lowered = input.toLowerCase()
  const hosts = extractHostnames(input)
  return banned.some((entry) => {
    const domain = entry.toLowerCase()
    if (domain.includes("/")) return lowered.includes(domain)
    return hosts.some((host) => hostMatchesDomain(host, domain))
  })
}
