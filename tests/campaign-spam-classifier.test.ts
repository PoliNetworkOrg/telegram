import { describe, expect, it } from "vitest"
import {
  classifyCampaignJoin,
  classifyCampaignMessage,
  createCampaignFingerprintSecret,
  EMPTY_CAMPAIGN_REPUTATION,
  hasCampaignLure,
  isCampaignProfileName,
  isDistinctiveProfileName,
  isLearnableCampaignSignature,
  isRiskyCampaignProfile,
  normalizeCampaignText,
  campaignIndicatorHash as protectedCampaignIndicatorHash,
} from "@/middlewares/campaign-spam/classifier"
import { CAMPAIGN_TEST_SECRET, campaignTestFingerprint } from "./fixtures/campaign-spam"

const {
  buttonDomain: buttonDomainFingerprint,
  buttonUrl: buttonUrlFingerprint,
  extractSignals: extractCampaignSignals,
  handle: handleFingerprint,
  indicatorHash: campaignIndicatorHash,
  profile: profileFingerprint,
} = campaignTestFingerprint

describe("campaign spam classifier", () => {
  it("normalizes compatibility characters, rotating numbers, handles, and invisible controls", () => {
    expect(normalizeCampaignText("聘群演每日６００+\u200B @Cash_Helper_47")).toBe("聘群演每日#+ <mention>")
    expect(normalizeCampaignText("小额  收点赚\n@work_channel_2")).toBe("小额 收点赚 <mention>")
  })

  it("normalizes financial numerals and numeric homoglyphs before hashing", () => {
    expect(normalizeCampaignText("最低8Oo+")).toBe("最低#+")
    expect(normalizeCampaignText("陆栢壹天🧧")).toBe("#天🧧")
    expect(normalizeCampaignText("600一天🧧")).toBe("#天🧧")
    expect(normalizeCampaignText("六百一天🧧")).toBe("#天🧧")
    expect(extractCampaignSignals({ text: "最低8Oo+" }).signatureHash).toBe(
      extractCampaignSignals({ text: "最低800+" }).signatureHash
    )
    expect(extractCampaignSignals({ text: "陆栢壹天🧧" }).signatureHash).toBe(
      extractCampaignSignals({ text: "600一天🧧" }).signatureHash
    )
    expect(normalizeCampaignText("room 100only")).toBe("room #only")
    expect(normalizeCampaignText("hello")).toBe("hello")
  })

  it("uses narrow campaign lure phrases without treating ordinary Han discussion as spam", () => {
    expect(hasCampaignLure("来收米 日入9K")).toBe(true)
    expect(hasCampaignLure("PG电子来注册送28U")).toBe(true)
    expect(hasCampaignLure("两分钟一单")).toBe(true)
    expect(hasCampaignLure("上车吃肉🧧")).toBe(true)
    expect(hasCampaignLure("我在学习演员和学籍制度")).toBe(false)
    expect(hasCampaignLure("怎么查询学籍？")).toBe(false)
    expect(hasCampaignLure("今天谁来接单？")).toBe(false)
    expect(hasCampaignLure("今晚一起吃肉吧")).toBe(false)
    expect(hasCampaignLure("我每天吃肉")).toBe(false)
    expect(hasCampaignLure("今天吃肉还是吃鱼？")).toBe(false)
  })

  it("uses a keyed, versioned digest for persisted indicators", () => {
    const first = protectedCampaignIndicatorHash("user_id", "123456789", CAMPAIGN_TEST_SECRET)
    const second = protectedCampaignIndicatorHash(
      "user_id",
      "123456789",
      createCampaignFingerprintSecret(`${CAMPAIGN_TEST_SECRET}-other`)
    )

    expect(first).not.toBe(second)
    expect(first).not.toContain("123456789")
  })

  it("extracts message and inline-button signals without retaining raw indicators", () => {
    const signals = extractCampaignSignals({
      text: "小额收点赚 @Work_Channel_2",
      entityTypes: ["mention", "bold", "mention"],
      mentionedUserIds: [99, 99],
      buttonUrls: ["https://WWW.Example.com/job/1", "https://example.com/job/2", "tg://resolve?domain=x"],
      viaBotId: 42,
      viaBotUsername: "Campaign_Helper_Bot",
    })

    expect(signals).toMatchObject({
      hasHan: true,
      hasMention: true,
      entityTypes: ["bold", "mention"],
      hasInlineKeyboard: true,
      viaBotIdHash: campaignIndicatorHash("via_bot", "42"),
    })
    expect(signals.mentionedHandleHashes).toEqual([handleFingerprint("work_channel_2")])
    expect(signals.mentionedUserIdHashes).toEqual([campaignIndicatorHash("mention_user", "99")])
    expect(signals.buttonUrlHashes).toEqual([
      buttonUrlFingerprint("https://www.example.com/job/1"),
      buttonUrlFingerprint("https://example.com/job/2"),
      buttonUrlFingerprint("tg://resolve?domain=x"),
    ])
    expect(signals.buttonDomainHashes).toEqual([buttonDomainFingerprint("example.com")])
    expect(signals.viaBotUsernameHash).toBe(handleFingerprint("campaign_helper_bot"))
    expect(signals.signatureHash).toBe(
      campaignIndicatorHash("signature", normalizeCampaignText("小额收点赚 @Work_Channel_2"))
    )
  })

  it("BanAlls only high-confidence campaign matches", () => {
    const signals = extractCampaignSignals({ text: "聘群演每日600+ @cash_helper_47" })

    expect(
      classifyCampaignMessage(signals, {
        ...EMPTY_CAMPAIGN_REPUTATION,
        globalBurst: true,
        distinctAuthors: 3,
        distinctChats: 2,
      })
    ).toEqual({ decision: "ban_all", reasons: ["global_burst"] })
  })

  it("quarantines a text already confirmed as spam instead of banning its author", () => {
    const confirmed = { ...EMPTY_CAMPAIGN_REPUTATION, confirmedSignature: true }

    // Nothing else is suspicious here, and the author is an established member.
    expect(classifyCampaignMessage(extractCampaignSignals({ text: "请勿联系 @cash_helper_47" }), confirmed)).toEqual({
      decision: "quarantine",
      reasons: ["confirmed_signature", "han_with_mention"],
    })
    expect(
      classifyCampaignMessage(extractCampaignSignals({ text: "请勿联系 @cash_helper_47" }), {
        ...confirmed,
        slowFlood: true,
      })
    ).toEqual({ decision: "ban_all", reasons: ["slow_flood"] })
  })

  it("allows an established member to warn others about a denied handle", () => {
    const signals = extractCampaignSignals({ text: "Do not contact @cash_helper_47; this account is spam." })

    expect(
      classifyCampaignMessage(signals, {
        ...EMPTY_CAMPAIGN_REPUTATION,
        knownHandle: true,
      })
    ).toEqual({ decision: "allow", reasons: [] })
  })

  it("allows a Han-script warning that mentions a denied handle", () => {
    const signals = extractCampaignSignals({ text: "请勿联系 @cash_helper_47，这是垃圾账号。" })

    expect(
      classifyCampaignMessage(signals, {
        ...EMPTY_CAMPAIGN_REPUTATION,
        knownHandle: true,
      })
    ).toEqual({ decision: "allow", reasons: [] })
  })

  it("allows an established member to report a denied domain", () => {
    const signals = extractCampaignSignals({
      text: "Do not visit https://bad.example; this is a scam.",
      entityTypes: ["url"],
      linkUrls: ["https://bad.example"],
    })

    expect(
      classifyCampaignMessage(signals, {
        ...EMPTY_CAMPAIGN_REPUTATION,
        knownButtonDomain: true,
      })
    ).toEqual({ decision: "allow", reasons: [] })
  })

  it("quarantines a campaign lure that points at denied infrastructure", () => {
    const signals = extractCampaignSignals({ text: "小额收点赚 @cash_helper_47" })

    expect(
      classifyCampaignMessage(signals, {
        ...EMPTY_CAMPAIGN_REPUTATION,
        knownHandle: true,
      })
    ).toEqual({
      decision: "quarantine",
      reasons: ["han_with_mention", "campaign_lure", "known_handle"],
    })
  })

  it("quarantines a fresh Han-script solicitation with a mention", () => {
    const signals = extractCampaignSignals({ text: "小额收点赚 @work_channel_2" })
    const result = classifyCampaignMessage(signals, {
      ...EMPTY_CAMPAIGN_REPUTATION,
      freshUser: true,
    })

    expect(result).toEqual({
      decision: "quarantine",
      reasons: ["han_with_mention", "campaign_lure", "fresh_user"],
    })
  })

  it("quarantines the observed zero-mention campaign phrases", () => {
    for (const text of ["来收米 日入9K", "上车吃肉🧧"]) {
      expect(classifyCampaignMessage(extractCampaignSignals({ text }), EMPTY_CAMPAIGN_REPUTATION)).toEqual({
        decision: "quarantine",
        reasons: ["campaign_lure"],
      })
    }
  })

  it("quarantines disguised messages in any language", () => {
    expect(classifyCampaignMessage(extractCampaignSignals({ text: "9Ooo+" }), EMPTY_CAMPAIGN_REPUTATION)).toEqual({
      decision: "quarantine",
      reasons: ["obfuscated_amount"],
    })
    const emojiWall = extractCampaignSignals({ text: "🔤".repeat(20), customEmojiCount: 20 })
    expect(classifyCampaignMessage(emojiWall, EMPTY_CAMPAIGN_REPUTATION).decision).toBe("allow")
    expect(classifyCampaignMessage(emojiWall, { ...EMPTY_CAMPAIGN_REPUTATION, freshUser: true })).toEqual({
      decision: "quarantine",
      reasons: ["emoji_wall", "fresh_user"],
    })
  })

  it("does not mute an established member for a keyboard-layout slip", () => {
    const slip = extractCampaignSignals({ text: "хочу cделать пpоект" })
    expect(classifyCampaignMessage(slip, EMPTY_CAMPAIGN_REPUTATION).decision).toBe("allow")
    expect(classifyCampaignMessage(slip, { ...EMPTY_CAMPAIGN_REPUTATION, freshUser: true })).toEqual({
      decision: "quarantine",
      reasons: ["mixed_alphabets", "fresh_user"],
    })
    const deliberate = extractCampaignSignals({ text: "hеllo frіends, sоme of yоu mаy аlready knоw us" })
    expect(classifyCampaignMessage(deliberate, EMPTY_CAMPAIGN_REPUTATION).reasons).toEqual(["obfuscated_text"])
  })

  it("quarantines bot-like behavior but not an advertising name alone", () => {
    const signals = extractCampaignSignals({ text: "Buonasera a tutti" })
    const classify = (context: Parameters<typeof classifyCampaignMessage>[2]) =>
      classifyCampaignMessage(signals, EMPTY_CAMPAIGN_REPUTATION, context)

    expect(classify({ editedIntoSpam: true })).toEqual({ decision: "quarantine", reasons: ["edited_into_spam"] })
    expect(classify({ autoReply: true })).toEqual({ decision: "quarantine", reasons: ["auto_reply"] })
    expect(classify({ campaignProfile: true }).decision).toBe("allow")
    expect(classify({ campaignProfile: true, firstPost: true })).toEqual({
      decision: "quarantine",
      reasons: ["campaign_profile", "first_post"],
    })
  })

  it("never lets an ordinary phrase become a network-wide ban signature", () => {
    const isLearnable = (text: string) => isLearnableCampaignSignature(extractCampaignSignals({ text }))
    for (const text of ["ciao", "9Ooo+", "Buonasera a tutti", "你好 @some_handle", "大家好，我是交换生"]) {
      expect(isLearnable(text)).toBe(false)
    }
    // Numbers are not part of the signature, so this one would also mute whoever writes `日入5`.
    expect(isLearnable("日入100")).toBe(false)
    expect(isLearnable("来收米")).toBe(false)
    expect(isLearnable("想淦演员快点联系 @some_handle")).toBe(true)
  })

  it("treats only distinctive display names as shared-profile evidence", () => {
    for (const name of ["A", "gg", "W", "Marco", "H H", "."]) expect(isDistinctiveProfileName(name)).toBe(false)
    expect(isDistinctiveProfileName("Jane", "Example")).toBe(true)
    expect(isDistinctiveProfileName("六百壹天")).toBe(true)
  })

  it("recognizes advertisements used as display names", () => {
    for (const name of ["收益四位数", "唔活诗我", "玖Oo壹天", "六o0壹天", "著页🈶京喜", "TG号/飞机号/飞机会员"]) {
      expect(isCampaignProfileName(name)).toBe(true)
    }
    for (const name of ["王小明", "清风明月", "微光", "Marco Rossi", "9Ooo", "李直播", "伍佰"]) {
      expect(isCampaignProfileName(name)).toBe(false)
    }
  })

  it("uses pending first-post state after event freshness expires", () => {
    const signals = extractCampaignSignals({ text: "请联系 @work_channel_2" })

    expect(classifyCampaignMessage(signals, EMPTY_CAMPAIGN_REPUTATION).decision).toBe("allow")
    expect(classifyCampaignMessage(signals, EMPTY_CAMPAIGN_REPUTATION, { firstPost: true })).toEqual({
      decision: "quarantine",
      reasons: ["han_with_mention", "first_post"],
    })
  })

  it("reviews only multi-factor risky profiles", () => {
    expect(isRiskyCampaignProfile("上车吃肉🧧")).toBe(true)
    expect(isRiskyCampaignProfile("最低8Oo+")).toBe(true)
    expect(isRiskyCampaignProfile("上车吃肉🧧", undefined, "known_student")).toBe(false)
    expect(isRiskyCampaignProfile("王小明")).toBe(false)
  })

  it("quarantines Han-script mentions sent through inline bots or with buttons", () => {
    const viaBot = extractCampaignSignals({ text: "徕收歀一天300qoo @cash_agent", viaBotId: 42 })
    const withButton = extractCampaignSignals({
      text: "徕收歀一天300qoo @cash_agent",
      buttonUrls: ["https://example.com/join"],
    })

    expect(classifyCampaignMessage(viaBot, EMPTY_CAMPAIGN_REPUTATION).decision).toBe("quarantine")
    expect(classifyCampaignMessage(withButton, EMPTY_CAMPAIGN_REPUTATION).decision).toBe("quarantine")
  })

  it("detects inline keyboards even when their buttons do not contain URLs", () => {
    const signals = extractCampaignSignals({
      text: "徕收歀一天300qoo @cash_agent",
      hasInlineKeyboard: true,
    })

    expect(signals.hasInlineKeyboard).toBe(true)
    expect(signals.buttonDomainHashes).toEqual([])
    expect(classifyCampaignMessage(signals, EMPTY_CAMPAIGN_REPUTATION).decision).toBe("quarantine")
  })

  it.each([
    ["大家好，我是交换生，请问今天的课程在哪个教室？", EMPTY_CAMPAIGN_REPUTATION],
    ["请问 @mario 今天上课吗？", EMPTY_CAMPAIGN_REPUTATION],
    ["Per l'esame usiamo π e Ω, giusto?", EMPTY_CAMPAIGN_REPUTATION],
    ["A plain first post", { ...EMPTY_CAMPAIGN_REPUTATION, freshUser: true }],
  ])("allows non-campaign input: %s", (text, reputation) => {
    expect(classifyCampaignMessage(extractCampaignSignals({ text }), reputation).decision).toBe("allow")
  })

  it("keeps profile fingerprints exact apart from Unicode, case, and whitespace", () => {
    expect(profileFingerprint("Ｓtudent 123", "  Wang")).toBe(profileFingerprint("student 123", "wang"))
    expect(profileFingerprint("Student 123", "Wang")).not.toBe(profileFingerprint("student 456", "wang"))
  })

  it("reviews partial profile evidence without treating it as a decline signal", () => {
    expect(classifyCampaignJoin({ deniedUser: false, confirmedProfile: false, profileAuthors: 1 })).toEqual({
      decision: "restrict",
      reviewReason: "partial_profile",
    })
    expect(classifyCampaignJoin({ deniedUser: false, confirmedProfile: false, profileAuthors: 0 })).toEqual({
      decision: "restrict",
    })
    expect(
      classifyCampaignJoin({ deniedUser: false, confirmedProfile: false, profileAuthors: 0, riskyProfile: true })
    ).toEqual({ decision: "restrict", reviewReason: "risky_profile" })
  })

  it("declines exact denied users and threshold-confirmed profiles", () => {
    expect(classifyCampaignJoin({ deniedUser: true, confirmedProfile: false, profileAuthors: 0 })).toEqual({
      decision: "decline",
      reviewReason: "denied_user",
    })
    expect(classifyCampaignJoin({ deniedUser: false, confirmedProfile: true, profileAuthors: 3 })).toEqual({
      decision: "decline",
      reviewReason: "confirmed_profile",
    })
  })
})
