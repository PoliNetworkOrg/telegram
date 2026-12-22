import { describe, expect, it } from "vitest"
import type { CampaignSpamReason } from "@/middlewares/campaign-spam/classifier"
import { joinSuspicion, messageSuspicion } from "@/middlewares/campaign-spam/suspicion"

describe("campaign suspicion", () => {
  it.each<[CampaignSpamReason[], "high" | "medium"]>([
    [["han_with_mention", "known_handle"], "high"],
    [["confirmed_signature"], "high"],
    [["campaign_lure", "first_post"], "high"],
    [["obfuscated_amount", "fresh_user"], "high"],
    [["edited_into_spam", "campaign_lure"], "high"],
    [["campaign_lure"], "medium"],
    [["campaign_lure", "han_with_mention"], "medium"],
    [["edited_into_spam"], "medium"],
    [["han_with_mention", "first_post", "fresh_user"], "medium"],
    [["emoji_wall", "fresh_user"], "medium"],
  ])("rates %j as %s", (reasons, expected) => {
    expect(messageSuspicion(reasons)).toBe(expected)
  })

  it("rates a text shared by several accounts as high", () => {
    expect(messageSuspicion(["han_with_mention", "first_post"], 2)).toBe("high")
  })

  it("rates a shared display name alone as low", () => {
    expect(joinSuspicion(["partial_profile"])).toBe("low")
    expect(joinSuspicion(["risky_profile"])).toBe("medium")
  })
})
