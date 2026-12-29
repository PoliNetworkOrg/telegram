const BOT_TOKEN = /\d+:[\w-]{30,}/g

/** Hides Telegram bot tokens. The errors of failed requests contain them, as part of the request URL. */
export function redactBotToken(text: string): string {
  return text.replaceAll(BOT_TOKEN, "[bot token]")
}
