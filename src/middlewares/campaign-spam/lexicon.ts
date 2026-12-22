const HAN_CHARACTER_PATTERN = /\p{Script=Han}/u
const MENTION_OR_URL_PATTERN = /@[\p{L}\p{N}_]{3,}|(?:https?:\/\/|t\.me\/)\S+/giu
const NOT_LETTER_OR_NUMBER_PATTERN = /[^\p{L}\p{N}]/gu

/**
 * Homophones and lookalikes that campaigns swap in to dodge keyword filters. They are expanded only inside
 * the patterns below, so ordinary words that use the same characters never match on their own.
 */
const VARIANTS = {
  来: "来來徕莱徠萊涞淶唻睐",
  收: "收収",
  米: "米咪洣",
  码: "码碼马馬玛瑪傌",
  款: "款歀宽",
  钱: "钱錢",
  资: "资資姿",
  赌: "赌賭堵",
  帮: "帮幫邦幇",
  群: "群羣裙",
  演: "演眼",
  员: "员員圆圓园",
  赚: "赚賺撰挣掙铮錚争簨",
  日: "日衵驲馹鈤",
  单: "单單惮弹",
  结: "结結杰洁",
  职: "职職吱织",
  机: "机機",
  主: "主煮珠竹著烛逐猪",
  页: "页頁叶葉业",
  没: "没沒梅煤枚无無唔吾捂",
  找: "找爪",
  私: "私思诗",
  我: "我硪窝莪喔握",
  干: "干幹淦凎赣",
  招: "招昭召聘搞",
  一: "一壹1",
} as const

const DIGIT = "\\doq〇零一二三四五六七八九十两兩几幾数壹贰貳叁參肆伍陆陸柒捌玖拾"
const UNIT = "百佰栢絔粨竡千仟钎汘阡竏万萬k张章"
/** A payment-like figure: 六百, 7qoo, 陆佰, 5k, 八ooo. */
const AMOUNT = `(?:[${DIGIT}]+[${UNIT}]|[${DIGIT}][oq0]{2,}|[${DIGIT}]\\d{2,})`

/** Expands `{来}` placeholders to every known variant and `{amount}` to a payment-like figure. */
function pattern(source: string): RegExp {
  const expanded = source.replace(/\{(amount|\p{Script=Han})\}/gu, (_placeholder, name: string) => {
    if (name === "amount") return AMOUNT
    if (name in VARIANTS) return `[${VARIANTS[name as keyof typeof VARIANTS]}]`
    throw new TypeError(`Unknown campaign lexicon placeholder: ${name}`)
  })
  return new RegExp(expanded, "u")
}

export const CAMPAIGN_TOPICS = [
  "money_mule",
  "paid_groups",
  "easy_money",
  "cheap_phones",
  "gambling",
  "accounts",
  "live_gifts",
  "profile_lure",
  "private_work",
  "personal_data",
  "card_fraud",
  "adult",
] as const

export type CampaignTopic = (typeof CAMPAIGN_TOPICS)[number]

/**
 * `strong` phrases have no ordinary use in a student group. `weak` ones do (joining a study group, a daily
 * wage), so they describe the message but become evidence only together with another topic.
 */
const TOPIC_PATTERNS: Record<CampaignTopic, { strong?: RegExp; weak?: RegExp }> = {
  money_mule: {
    strong: pattern(
      [
        "{收}{米}",
        "洗(?:{米}|{资}|{钱}|金)",
        "(?:{来}|{帮}|{码}|小[额鹅]).{0,3}{收}点?(?:{款}|{钱}|{资}|金|小)",
        "{帮}.{0,4}{收}(?:{款}|{钱})",
        "{收}{款}.{0,3}{日}",
        "小[额鹅](?:有|洗|bc|换|{收}|{一}{单})",
        "移分|料子到",
        "(?:有|带|帶|拿|囿|由){码}.{0,5}(?:{来}|{赚}|{收}|过{来}|就行)",
        "代付.{0,4}(?:秒|稳)|专业代付",
      ].join("|")
    ),
  },
  paid_groups: {
    strong: pattern("{群}托|加{群}手|(?:{招}|急聘).{0,3}{群}{演}|{群}{演}{员}?托|(?:进|進|入){群}{演}|{群}潜水"),
    weak: pattern("{群}{演}|{演}{员}|加(?:几个|个|入)?{群}|(?:进|進|入|如)(?:些|几个)?{群}|(?:{来}|{帮}).{0,2}加?{群}"),
  },
  easy_money: {
    strong: pattern(
      [
        "[四五六]位[数數]",
        "{日}(?:入|{赚}).{0,2}(?:{amount}|过万|[⑥-⑨])",
        "{赚}{米}",
        "(?:{一}{单}|{一}{日}|{一}天|每日|每天).{0,4}(?:保底)?{赚}?{amount}\\+?$",
        "{一}{单}.{0,2}{赚}",
        "(?:做事|兼{职}).{0,2}看{我}",
        "轻松.{0,6}(?:{赚}|带走|破)",
        "小白(?:包教|可做|也)",
      ].join("|")
    ),
    weak: pattern(
      [
        "{日}(?:入|{赚}|{结}|薪|新)",
        "(?:天|时|時|每{日}).{0,4}{amount}",
        "{amount}.{0,2}(?:{一}?天|{一}{日})",
        "当天{结}算",
        "{赚}.{0,2}{amount}|{赚}(?:点|些|钱|錢|几)",
        "带走{amount}",
        "(?:给|給|挣)(?:到)?{amount}",
        "{一}?个(?:二十|2[0o])|(?:二十|2[0o]){一}?个",
        "兼{职}|新手也能|无套路|不用押金",
      ].join("|")
    ),
  },
  cheap_phones: {
    strong: pattern(
      [
        "水果{机}|正品(?:水果|保真)|[线線]下可查",
        "1\\d水果",
        "(?<!iphone)(?<!苹果)1\\d(?:pro)?p?m(?:ax)?.{0,3}(?:[仅僅只需]|入手|搞).{0,2}\\dk",
        "{一}[台臺]搞\\d+k",
      ].join("|")
    ),
  },
  gambling: {
    strong: pattern(
      "{赌}{资}|白{资}|网{赌}.{0,2}号|博彩.{0,2}号|注册(?:即)?送|(?:红|紅)单推荐|pg.{0,3}下分|上下分|bc(?:兑换|白{资}|移分)"
    ),
  },
  accounts: {
    strong: pattern("飞机会[员員]|[飞飛]机号.{0,3}会|(?:收|出|卖|售)(?:抖音|tg|飞机)号"),
    weak: pattern("tg号|飞机号|trx能量|能量兑换"),
  },
  live_gifts: {
    strong: pattern("(?:抖|斗)音.{0,4}(?:代刷|刷?{日}?礼物|刷礼)|代刷项目|直播间?.{0,4}刷礼"),
    weak: pattern("直播间?|代刷|刷礼物?"),
  },
  profile_lure: {
    strong: pattern("[看点點]{我}(?:的)?(?:{主}{页}|[简簡]介)|{主}{页}(?:有|宥)(?:惊|竟|京|秘|密)"),
    weak: pattern("看[简簡]介"),
  },
  private_work: {
    strong: pattern("{没}活{私}{我}|{干}活{找}{我}"),
    weak: pattern("{没}(?:活|事)|得闲|德闲|有活{干}?|{招}(?:人|仁)|(?:带|帶|戴)(?:你起)?(?:飞|飛|菲|妃)"),
  },
  personal_data: {
    strong: pattern("查人查[档檔]|天眼查|网逃案件|kyc.{0,2}实名|实名认证"),
  },
  card_fraud: {
    strong: pattern("cvv|撸货"),
  },
  adult: {
    strong: pattern("开房同住"),
  },
}

/** Drops handles, links, spaces, and the separators campaigns insert between characters (`正·品·保·真`). */
export function compactCampaignText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(MENTION_OR_URL_PATTERN, "")
    .toLowerCase()
    .replace(NOT_LETTER_OR_NUMBER_PATTERN, "")
}

export type CampaignTopicMatch = {
  topics: CampaignTopic[]
  /** True when the topics alone are enough to treat the text as a campaign lure. */
  isLure: boolean
}

/** Recognizes what a Han-script campaign message is selling, tolerating separators and homophones. */
export function matchCampaignTopics(text: string): CampaignTopicMatch {
  const compact = compactCampaignText(text)
  if (!HAN_CHARACTER_PATTERN.test(compact)) return { topics: [], isLure: false }

  const matches = CAMPAIGN_TOPICS.map((topic) => {
    const { strong, weak } = TOPIC_PATTERNS[topic]
    return { topic, strong: strong?.test(compact) ?? false, weak: weak?.test(compact) ?? false }
  }).filter((match) => match.strong || match.weak)

  return {
    topics: matches.map((match) => match.topic),
    isLure: matches.some((match) => match.strong) || matches.length >= 2,
  }
}
