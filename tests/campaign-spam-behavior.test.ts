import { describe, expect, it } from "vitest"
import {
  isEditedIntoSpam,
  isInstantReply,
  isRewrittenMessage,
  isSuspiciousEdit,
} from "@/middlewares/campaign-spam/behavior"
import type { CampaignMessageInput } from "@/middlewares/campaign-spam/classifier"
import { detectCampaignDisguises } from "@/middlewares/campaign-spam/disguise"
import { campaignTestFingerprint } from "./fixtures/campaign-spam"

const version = (input: CampaignMessageInput) => ({
  text: input.text,
  signals: campaignTestFingerprint.extractSignals(input),
})

describe("campaign disguises", () => {
  it.each([
    ["9Ooo+", 0, ["obfuscated_amount"]],
    ["2Qoo+", 0, ["obfuscated_amount"]],
    ["P\u200bROVO\u200bC\u200bA\u200bTIVE videos", 0, ["obfuscated_text"]],
    // Cyrillic lookalikes inside Latin words
    ["Th\u0435 chat P\u043eli B\u043e\u043ek is moving", 0, ["mixed_alphabets"]],
    ["h\u0435y fri\u0435nds, s\u043eme of y\u043eu alr\u0435ady know", 0, ["obfuscated_text"]],
    // Two decorative alphabets inside the same word
    ["\u{1D47B}\u{1D5A4}\u{1D40D} \u{1D5E6}\u{1D60C}\u{1D63F}", 0, ["obfuscated_text"]],
    ["🔤🔤🔤🔤🔤🔤🔤\n🔤🔤🔤🔤🔤🔤🔤🔤🔤", 16, ["emoji_wall"]],
  ])("detects %j", (text, customEmoji, expected) => {
    expect(detectCampaignDisguises(text, customEmoji)).toEqual(expected)
  })

  it.each([
    ["900+", 0],
    ["2k", 0],
    ["100", 0],
    ["ooo", 0],
    ["Room 3OO is free", 0],
    ["Il gruppo di Василий è questo", 0],
    // One decorative alphabet is just a text generator
    ["\u{1D475}\u{1D490}\u{1D473}\u{1D490} \u{1D474}\u{1D48A}\u{1D48D}\u{1D482}\u{1D48F}", 0],
    // Persian needs zero-width joiners
    ["خانه\u200cای می\u200cگردم می\u200cشود می\u200cکنم", 0],
    ["Wordle 4/6\n⬛⬛🟨⬛⬛\n🟩🟩⬛🟨⬛\n🟩🟩🟩🟩🟩", 0],
    ["Buon Natale a tutti ragazzi, ci vediamo a gennaio 🎄", 15],
  ])("leaves %j alone", (text, customEmoji) => {
    expect(detectCampaignDisguises(text, customEmoji)).toEqual([])
  })
})

describe("campaign edits", () => {
  it("separates replaced messages from corrected ones", () => {
    expect(isRewrittenMessage("Buonasera", "Guadagna 500€ al giorno, scrivi a @x_money")).toBe(true)
    expect(isRewrittenMessage(".", "guadagna subito, scrivimi qui")).toBe(true)
    expect(isRewrittenMessage("Ecco il gruppo di Analisi", "Ecco il gruppo di Analisi: https://t.me/analisi")).toBe(
      false
    )
    expect(isRewrittenMessage("ciao a tuti", "ciao a tutti")).toBe(false)
  })

  it.each([
    ["x = y + z", "x = y + z https://example.com/notes"],
    ["x = y + z", "x = y - z https://example.com/notes"],
    ["x = y + z", "x = y + 2z https://example.com/notes"],
    ["x = y + z", "X = Y + Z https://example.com/notes"],
    ["x = y + z", "x = y + z, qui la dimostrazione completa: https://example.com/notes"],
    ["y = 2x + 1", "y = 3x + 1 https://example.com/notes"],
    ["18:30", "18:45 https://example.com/room"],
    ["500", "500 euro, scrivi a @some_seller"],
  ])("does not read a corrected formula or number as a replacement: %s -> %s", (original, edited) => {
    expect(isRewrittenMessage(original, edited)).toBe(false)
  })

  it.each([
    ["x", "https://example.com/offer"],
    ["x", "guadagna subito, scrivi a @x_money"],
    ["x = y + z", "guadagna subito soldi facili da casa"],
    ["1", "guadagna 1 milione subito da casa"],
    ["500", "https://example.com/offer"],
    [".", "https://example.com/offer"],
  ])("detects new content in place of a message without words: %s -> %s", (original, edited) => {
    expect(isRewrittenMessage(original, edited)).toBe(true)
  })

  it("flags a harmless message edited into a lure, however old the account is", () => {
    const edited = version({ text: "小额收米 @some_handle" })
    expect(isSuspiciousEdit(edited.signals, false)).toBe(true)
    expect(isEditedIntoSpam(version({ text: "大家好" }), edited, false)).toBe(true)
  })

  it("flags a new member who swaps a greeting for a contact", () => {
    const edited = version({ text: "Guadagna 500€ al giorno, scrivi a @x_money", entityTypes: ["mention"] })
    const original = version({ text: "Buonasera" })
    expect(isSuspiciousEdit(edited.signals, true)).toBe(true)
    expect(isEditedIntoSpam(original, edited, true)).toBe(true)
    expect(isSuspiciousEdit(edited.signals, false)).toBe(false)
  })

  it("accepts corrections, added links, and added mentions", () => {
    const link = "https://t.me/analisi"
    expect(
      isEditedIntoSpam(
        version({ text: "Ecco il gruppo di Analisi" }),
        version({ text: `Ecco il gruppo di Analisi: ${link}`, linkUrls: [link] }),
        true
      )
    ).toBe(false)
    expect(isEditedIntoSpam(version({ text: "今天上课吗？" }), version({ text: "@mario 今天上课吗？" }), false)).toBe(
      false
    )
    expect(
      isEditedIntoSpam(
        version({ text: `Vedi ${link}` }),
        version({ text: "Scusate, era quello sbagliato: https://t.me/fisica", linkUrls: ["https://t.me/fisica"] }),
        true
      )
    ).toBe(false)
  })
})

describe("campaign automatic replies", () => {
  it("counts only long answers sent within seconds", () => {
    const answer = "Ciao, scrivimi in privato per i dettagli"
    expect(isInstantReply(answer, 0)).toBe(true)
    expect(isInstantReply(answer, 3)).toBe(true)
    expect(isInstantReply(answer, 4)).toBe(false)
    expect(isInstantReply(answer, -1)).toBe(false)
    expect(isInstantReply("ok grazie", 1)).toBe(false)
  })
})
