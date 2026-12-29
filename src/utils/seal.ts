import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto"
import { env } from "@/env"

const NONCE_BYTES = 12
const TAG_BYTES = 16

/** One key per purpose, derived from the bot token: what one purpose sealed, another cannot open. */
function sealingKey(purpose: string): Buffer {
  return createHmac("sha256", env.BOT_TOKEN).update(`seal:${purpose}`).digest()
}

/** Encrypts and authenticates personal data before it is kept in Redis. */
export function seal(purpose: string, plaintext: string): string {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv("aes-256-gcm", sealingKey(purpose), nonce)
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url")
}

/** Opens what {@link seal} produced, and throws on anything else. */
export function unseal(purpose: string, sealed: string): string {
  const data = Buffer.from(sealed, "base64url")
  const decipher = createDecipheriv("aes-256-gcm", sealingKey(purpose), data.subarray(0, NONCE_BYTES), {
    authTagLength: TAG_BYTES,
  })
  decipher.setAuthTag(data.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES))
  return Buffer.concat([decipher.update(data.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8")
}
