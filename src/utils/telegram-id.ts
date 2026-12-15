import { RedisFallbackAdapter } from "@/lib/redis-fallback-adapter"
import { logger } from "@/logger"
import { redis } from "@/redis"

/** Every message refreshes its sender's keys, so only people the bot hasn't seen for this long drop out. */
export const USERNAME_CACHE_TTL = 60 * 60 * 24 * 30

/** username:<username>:id */
const idByUsername = new RedisFallbackAdapter<number>({
  redis,
  prefix: "username",
  ttl: USERNAME_CACHE_TTL,
  logger,
})

/** id:<id>:username, to drop a user's old name when they rename */
const usernameById = new RedisFallbackAdapter<string>({
  redis,
  prefix: "id",
  ttl: USERNAME_CACHE_TTL,
  logger,
})

/** "@Name" and "name" are the same Telegram username. */
export function normalizeUsername(raw: string): string {
  return raw.trim().replace(/^@/, "").toLowerCase()
}

export async function getTelegramId(username: string): Promise<number | null> {
  return (await idByUsername.read(`${normalizeUsername(username)}:id`)) ?? null
}

export async function setTelegramId(username: string, id: number) {
  const name = normalizeUsername(username)
  const previous = await usernameById.read(`${id}:username`)
  // Telegram can give a freed name to someone else: it must stop pointing at this user, unless it already doesn't.
  if (previous && previous !== name && (await idByUsername.read(`${previous}:id`)) === id) {
    await idByUsername.delete(`${previous}:id`)
  }
  await idByUsername.write(`${name}:id`, id)
  await usernameById.write(`${id}:username`, name)
}
