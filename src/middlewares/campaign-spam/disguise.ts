export const CAMPAIGN_DISGUISES = ["emoji_wall", "mixed_alphabets", "obfuscated_amount", "obfuscated_text"] as const

export type CampaignDisguise = (typeof CAMPAIGN_DISGUISES)[number]

const EMOJI_WALL_MIN_CUSTOM_EMOJI = 15
const MIN_HIDDEN_BREAKS = 3
const MIN_DISGUISED_WORDS = 2
/** Switching keyboard layouts can leave a stray lookalike letter in a few words, but not in this many. */
const MIN_DELIBERATELY_MIXED_WORDS = 5

/** A message that is only a figure written with letters for zeros: `9Ooo+`, `2Qoo+`. */
const OBFUSCATED_AMOUNT_PATTERN = /^\s*\d{1,2}(?=[0oq]*[oq])[0oq]{2,}\s*\+?\s*$/iu
/** Zero-width characters splitting Latin words. Persian and Hindi use them legitimately. */
const HIDDEN_BREAK_PATTERN = /(?<=\p{Script=Latin})[\u200b-\u200d\u2060-\u2064\ufeff]+(?=\p{Script=Latin})/gu
const WORD_PATTERN = /[\p{L}\p{M}]+/gu
const LATIN_PATTERN = /\p{Script=Latin}/u
const CYRILLIC_PATTERN = /\p{Script=Cyrillic}/u
const MATH_LETTERS_START = 0x1d400
const MATH_LETTERS_END = 0x1d6a3
const LETTERS_PER_MATH_STYLE = 52
const LETTER_OR_NUMBER_PATTERN = /[\p{L}\p{N}]/gu
const EMOJI_PATTERN = /\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|\u20e3/gu

/** Counts the decorative Unicode alphabets in one word; text generators use one, filter evasion mixes them. */
function mathStyles(word: string): number {
  const styles = new Set<number>()
  for (const character of word) {
    const codePoint = character.codePointAt(0) ?? 0
    if (codePoint < MATH_LETTERS_START || codePoint > MATH_LETTERS_END) continue
    styles.add(Math.floor((codePoint - MATH_LETTERS_START) / LETTERS_PER_MATH_STYLE))
  }
  return styles.size
}

function textDisguise(text: string): CampaignDisguise | undefined {
  if ((text.match(HIDDEN_BREAK_PATTERN)?.length ?? 0) >= MIN_HIDDEN_BREAKS) return "obfuscated_text"
  const words = text.match(WORD_PATTERN) ?? []
  if (words.filter((word) => mathStyles(word) >= 2).length >= MIN_DISGUISED_WORDS) return "obfuscated_text"

  const mixedWords = words.filter((word) => LATIN_PATTERN.test(word) && CYRILLIC_PATTERN.test(word)).length
  if (mixedWords >= MIN_DELIBERATELY_MIXED_WORDS) return "obfuscated_text"
  return mixedWords >= MIN_DISGUISED_WORDS ? "mixed_alphabets" : undefined
}

/**
 * Counts the emoji in stored text. Custom emoji leave an ordinary one there, so this is the most of them the
 * message can have had.
 */
export function countEmoji(text: string): number {
  return text.match(EMOJI_PATTERN)?.length ?? 0
}

/** Finds writing tricks that hide a message from filters, whatever language it is in. */
export function detectCampaignDisguises(text: string, customEmojiCount: number): CampaignDisguise[] {
  const disguises: CampaignDisguise[] = []
  if (
    customEmojiCount >= EMOJI_WALL_MIN_CUSTOM_EMOJI &&
    customEmojiCount > (text.match(LETTER_OR_NUMBER_PATTERN)?.length ?? 0)
  )
    disguises.push("emoji_wall")
  if (OBFUSCATED_AMOUNT_PATTERN.test(text)) disguises.push("obfuscated_amount")
  const disguisedText = textDisguise(text)
  if (disguisedText) disguises.push(disguisedText)
  return disguises
}
