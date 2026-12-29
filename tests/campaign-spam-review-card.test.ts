import { describe, expect, it } from "vitest"
import type { CampaignSpamReason } from "@/middlewares/campaign-spam/classifier"
import { CAMPAIGN_SPAM_REASONS } from "@/middlewares/campaign-spam/classifier"
import { CAMPAIGN_TOPICS } from "@/middlewares/campaign-spam/lexicon"
import {
  campaignSpamReviewCard,
  campaignTranslationUrl,
  resolvedCampaignReviewCard,
} from "@/middlewares/campaign-spam/review-card"

const NOW = 1_797_936_557_000
const review = (reasons: CampaignSpamReason[], first_name = "Test Account") => ({
  source: "message" as const,
  target: { id: 42, is_bot: false, first_name },
  chat: { id: -1001, type: "supergroup" as const, title: "Test Group" },
  reasons,
})
const message = (text: string) => ({ text, hiddenLinks: [], topics: [], sentAt: NOW })

describe("campaign review card", () => {
  it("shows the deleted message, its meaning, and the reasons in plain words", () => {
    const card = campaignSpamReviewCard(review(["han_with_mention", "campaign_lure", "first_post", "fresh_user"]), {
      message: { ...message("诚聘加群手 @some_handle"), topics: ["paid_groups"] },
      joinedAt: NOW - 120_000,
      mutedUntil: new Date(NOW + 600_000),
      distinctAuthors: 3,
      distinctChats: 1,
    })

    expect(card.text).toContain("诚聘加群手 @some_handle")
    expect(card.text).toContain("Pays people to join Telegram groups")
    expect(card.text).toContain("sends readers to another account: @some_handle")
    expect(card.text).toContain("2 minutes before this message")
    expect(card.text).toContain("3 accounts in 1 group in the last few hours")
    expect(card.text).toContain("High suspicion")
    for (const reason of CAMPAIGN_SPAM_REASONS) expect(card.text).not.toContain(reason)
  })

  it("shows the translation under the message, before its other details", () => {
    const { text } = campaignSpamReviewCard(review(["campaign_lure"]), {
      message: {
        ...message("来收米"),
        translation: { text: "Come and collect money", from: "zh-Hans" },
        hiddenLinks: ["https://spam.example"],
      },
    })
    expect(text).toContain("来收米\n🌐 Translated from Simplified Chinese:\nCome and collect money\n🔗 Hidden links")
  })

  it("explains every reason the classifier can produce", () => {
    for (const reason of CAMPAIGN_SPAM_REASONS) {
      const { text } = campaignSpamReviewCard(review([reason]), { message: message("test") })
      expect(text).not.toContain(reason)
      expect(text).not.toContain("undefined")
    }
  })

  it("keeps hostile text literal and its formatting aligned", () => {
    const hostile = "$$$ *bold* \\ `code` [x](https://evil.example) 🧧"
    const card = campaignSpamReviewCard(review(["campaign_lure"], "\\name$$$"), { message: message(hostile) })

    const quoted = card.entities.find((entity) => entity.type === "blockquote")
    if (!quoted) throw new Error("expected a quoted message")
    expect(card.text.slice(quoted.offset, quoted.offset + quoted.length)).toBe(hostile)
    const mention = card.entities.find((entity) => entity.type === "text_mention")
    if (!mention) throw new Error("expected a mention of the account")
    expect(card.text.slice(mention.offset, mention.offset + mention.length)).toBe("\\name$$$")
  })

  it.each([
    ["without a translation", undefined],
    ["with a translation", { text: "c".repeat(4096), from: "zh-Hans" }],
  ])("stays within Telegram's limit in the worst case %s, decision included", (_case, translation) => {
    const longestName = "收益四位数群演代实名".repeat(7).slice(0, 64)
    const target = { id: 8_999_999_999, is_bot: false, first_name: longestName, last_name: longestName }
    const handles = Array.from({ length: 10 }, (_, index) => `@${"h".repeat(31)}${index}`).join(" ")
    const card = campaignSpamReviewCard(
      {
        ...review([...CAMPAIGN_SPAM_REASONS]),
        target: { ...target, username: "u".repeat(32) },
        chat: { id: -1009999999999, type: "supergroup", title: "T".repeat(128) },
      },
      {
        message: {
          ...message(handles + "🧧".repeat(4000)),
          topics: [...CAMPAIGN_TOPICS],
          hiddenLinks: Array.from({ length: 20 }, () => `https://example.com/${"a".repeat(1000)}`),
          undeletedUrl: "https://t.me/c/9999999999/999999",
          translation,
          edit: { originalText: "b".repeat(4000), secondsAfterPost: 172_799 },
        },
        attempts: 99,
        firstAttemptAt: Date.now(),
        mutedUntil: new Date(),
        joinedAt: Date.now(),
        distinctAuthors: 999,
        distinctChats: 999,
        matchingProfiles: 999,
      }
    )
    const resolved = resolvedCampaignReviewCard(card, {
      action: "A newer review or confirmation superseded this item",
      moderator: target,
      date: new Date(),
    })
    expect(resolved.text.length).toBeLessThanOrEqual(4096)
    if (translation) expect(card.text).toContain("c".repeat(200))
  })

  it("does not list an endless word as a handle", () => {
    const { text } = campaignSpamReviewCard(review(["han_with_mention"]), {
      message: message(`收米 @${"a".repeat(4000)}`),
    })
    expect(text.length).toBeLessThan(1500)
    expect(text).toContain("• Chinese text that sends readers to another account\n")
  })

  it("shows both versions of an edited message", () => {
    const { text } = campaignSpamReviewCard(review(["edited_into_spam"]), {
      message: { ...message("Guadagna subito"), edit: { originalText: "Buonasera", secondsAfterPost: 60 } },
    })
    expect(text).toContain("Edited 1 minute after posting")
    expect(text.indexOf("Buonasera")).toBeLessThan(text.indexOf("Guadagna subito"))
  })

  it("does not claim that a message too old for bots was deleted", () => {
    const { text } = campaignSpamReviewCard(review(["edited_into_spam"]), {
      message: { ...message("Guadagna subito"), undeletedUrl: "https://t.me/c/1/2" },
    })
    expect(text).not.toContain("the message is deleted")
    expect(text).toContain("delete it by hand")
  })

  it("tells moderators when only a name is under review", () => {
    const { text } = campaignSpamReviewCard(
      { ...review(["partial_profile"], "收益四位数"), source: "member_join" },
      { matchingProfiles: 1 }
    )
    expect(text).toContain("same display name as 1 account already")
    expect(text).toContain("Promises easy daily earnings")
    expect(text).toContain("judging the profile alone")
    expect(text).toContain("until you decide or it sends something suspicious")
    expect(text).toContain("Low suspicion")
    expect(text).toContain("it can write text only")
  })

  it("keeps the evidence and its formatting after the decision", () => {
    const card = campaignSpamReviewCard(review(["campaign_lure"]), { message: message("来收米") })
    const resolved = resolvedCampaignReviewCard(card, {
      action: "Member released",
      moderator: { id: 9, is_bot: false, first_name: "Moderator" },
      date: new Date(NOW),
    })
    expect(resolved.text.startsWith(card.text)).toBe(true)
    expect(resolved.text).toContain("Member released · Moderator")
    expect(resolved.entities).toEqual(expect.arrayContaining(card.entities))
  })

  it("offers a translation only for scripts moderators may not read", () => {
    expect(campaignTranslationUrl("Ciao a tutti @some_handle")).toBeUndefined()
    expect(campaignTranslationUrl("🧧 100+")).toBeUndefined()
    const url = campaignTranslationUrl(`来收米 ${"🧧".repeat(500)} \ud83e`)
    if (!url) throw new Error("expected a translation link")
    expect(new URL(url).searchParams.get("text")).toContain("来收米")
    expect(url.length).toBeLessThan(2048)
  })
})
