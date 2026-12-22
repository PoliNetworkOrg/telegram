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

/** Continuations that turn a variant into an ordinary word: 米兰 (Milan), 资料 (documents), 裙子 (skirt). */
const ORDINARY_CONTINUATIONS: Partial<Record<keyof typeof VARIANTS, string>> = {
  米: "兰蘭其色白黄黃粉饭飯",
  资: "料源格产產讯訊质質",
  群: "子装裝摆擺裤褲",
  演: "示讲講练練奏出唱",
  结: "束果构構业業合尾论論",
}

const DIGIT = "\\d〇零一二三四五六七八九十两兩几幾数壹贰貳叁參肆伍陆陸柒捌玖拾"
const THOUSAND = "千仟钎汘阡竏万萬"
/**
 * The Latin letters of a figure: `5k`, `7qoo`, `9 o o`. They must not start a word (`5km`, `周5 ooh`), which only the
 * spaces can tell, so they are found before the spaces are dropped and written in upper case for the patterns below.
 */
const FIGURE_LETTERS_PATTERN = new RegExp(`(?<=[${DIGIT}])(?:[^\\p{L}\\p{N}]*[koq0])+(?!\\p{Script=Latin})`, "gu")
/** A payment-like figure: 六百, 7qoo, 陆佰, 5k, 八ooo. */
const AMOUNT = `(?:[${DIGIT}]+[百佰栢絔粨竡${THOUSAND}张章K]|[${DIGIT}][OQ0]{2,}|[${DIGIT}]\\d{2,})`
/** A figure nobody quotes for a day's rent or parking: 九仟, 好几k, 9qoo. */
const LARGE_AMOUNT = `(?:好?[${DIGIT}][${THOUSAND}K]|[${DIGIT}]\\d?[OQ]{2,})`
/** A figure spelled to dodge filters, whatever its size: 六竡, 伍佰, 8oo, 9qoo. One letter is not enough: `3 o 4`. */
const DISGUISED_AMOUNT = `(?:[${DIGIT}][佰栢絔粨竡仟钎汘阡竏]|[${DIGIT}]\\d?[OQ][OQ0]+)`

/** Expands `{来}` to every known variant, and `{amount}`, `{large}`, and `{disguised}` to payment-like figures. */
function pattern(...alternatives: string[]): RegExp {
  const expanded = alternatives
    .join("|")
    .replace(/\{(amount|large|disguised|\p{Script=Han})\}/gu, (_placeholder, name: string) => {
      if (name === "amount") return AMOUNT
      if (name === "large") return LARGE_AMOUNT
      if (name === "disguised") return DISGUISED_AMOUNT
      if (!(name in VARIANTS)) throw new TypeError(`Unknown campaign lexicon placeholder: ${name}`)
      const character = name as keyof typeof VARIANTS
      const continuations = ORDINARY_CONTINUATIONS[character]
      return `[${VARIANTS[character]}]${continuations ? `(?![${continuations}])` : ""}`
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
 * A `strong` phrase must have no ordinary use, because it is enough to mute an established member. Many phrases
 * that look like slang do have one: 清洗资料 (clean up data), 位移分析 (displacement analysis), 房东来收钱 (the
 * landlord collects the rent). Those are `weak`: they describe the message but become evidence only next to
 * another topic and a promise of earnings.
 */
const TOPIC_PATTERNS: Record<CampaignTopic, { strong?: RegExp; weak?: RegExp }> = {
  money_mule: {
    strong: pattern(
      "{收}{米}",
      "(?<!清)洗{资}",
      "(?:需|[囿由]){码}.{0,3}{收}点?(?:{款}|{钱}|{资}|金|小)",
      "(?:有|带|帶){码}.{0,2}{来}.{0,2}{收}点?(?:{款}|{钱}|{资}|金|小)",
      "有{码}就可以{赚}|拿{码}过{来}.{0,2}(?:捞|{赚})",
      "{收}点?(?:{款}|{钱}|{资}|金).{0,6}(?:{一}天|每?{日}).{0,2}(?:{赚}|整|入)?{large}",
      "小[额鹅](?:洗|bc|{一}{单}|{收}(?![费費据據]))",
      "(?:靠谱|[诚誠]信)专业代付",
      "bc.{0,2}移分|移分料"
    ),
    weak: pattern(
      "(?:{来}|{帮}|{码}|小[额鹅]).{0,4}{收}点?(?:{款}|{钱}|{资}|金|小)",
      "(?:有|带|帶|拿|囿|由){码}.{0,5}(?:{来}|{赚}|{收}|就行)",
      "洗(?:{米}|{钱}|金)|小[额鹅](?:有|换)",
      "代付.{0,4}(?:秒|稳)|专业代付"
    ),
  },
  paid_groups: {
    strong: pattern(
      "{群}托(?![福管付])",
      "加{群}手(?![机機续續动動])",
      "(?:{招}|急聘).{0,3}{群}{演}|(?:进|進|入){群}{演}|{群}{演}{员}?托",
      "裙{演}|{演}拖(?![延堂拉沓])|搞{演}{员}.{0,1}(?:个二十|二十个)",
      "(?:进|進|加)(?:些|几个|幾個){群}组?.{0,3}{amount}"
    ),
    weak: pattern(
      "{群}{演}|{演}{员}|{群}潜水",
      "加(?:几个|个|入)?{群}|(?:进|進|入|如)(?:些|几个)?{群}|(?:{来}|{帮}).{0,2}加?{群}"
    ),
  },
  easy_money: {
    strong: pattern(
      "(?:收益|{日}(?:入|{赚})|轻松|带走).{0,3}[四五六]位[数數]|[四五六]位[数數]收益",
      "(?:(?<![今昨明生节節]){日}入|{日}{赚}).{0,2}(?:{amount}|过万|[⑥-⑨])",
      "{赚}{米}",
      `(?:{一}{单}|{一}{日}|{一}天|每日|每天).{0,4}[${DIGIT}]\\d?[OQ]{2,}$`,
      `{一}{单}.{0,2}{赚}(?:{amount}|几[百佰K${THOUSAND}])`,
      "(?:做事|兼{职}).{0,2}看{我}",
      "轻松{日}?{赚}(?:{amount}|几)|轻松(?:带走|破){amount}",
      "小白包教|零风控|秒核销|兼[吱织]"
    ),
    weak: pattern(
      "{日}(?:入|{赚}|{结}|薪|新)|当天{结}算",
      "(?:天|时|時|每{日}).{0,4}{amount}|{amount}.{0,2}(?:{一}?天|{一}{日})",
      "{赚}.{0,2}{amount}|{赚}(?:点|些|钱|錢|几)|带走{amount}|(?:给|給|挣)(?:到)?{amount}",
      "{一}?个(?:二十|2[0O])|(?:二十|2[0O]){一}?个",
      "[四五六]位[数數]|兼{职}|新手也能|小白可做|无套路|不用押金"
    ),
  },
  cheap_phones: {
    strong: pattern(
      "[线線]下可查正品|正品.{0,2}[线線]下可查",
      "出(?:正品)?水果{机}|正品水果{机}|水果{机}.{0,3}(?:搞|[仅僅只需])",
      "1\\d水果.{0,2}[仅僅只需搞]",
      "(?<!iphone)(?<!苹果)1\\d(?:pro)?p?m(?:ax)?.{0,3}(?:[仅僅只需]|入手|搞).{0,2}\\dK",
      "{一}[台臺]搞\\d+K"
    ),
  },
  gambling: {
    strong: pattern(
      "{赌}{资}|(?<![空蛋])白{资}|bc(?:兑换|移分)",
      "网{赌}.{0,2}号|博彩.{0,2}号|注册即?送|(?:红|紅)单推荐|pg.{0,3}下分|代上下分"
    ),
  },
  accounts: {
    strong: pattern("开[飞飛]机会[员員]|[飞飛]机号[飞飛]机会|(?<![退登])(?:收|出|卖|售)(?:抖音|tg|飞机)号"),
    weak: pattern("[飞飛]机会[员員]|tg号|飞机号|trx能量|能量兑换"),
  },
  live_gifts: {
    strong: pattern("(?:抖|斗)音.{0,4}代刷|代刷(?:项目|礼物)"),
    weak: pattern("直播间?|代刷|刷礼物?"),
  },
  profile_lure: {
    strong: pattern("{主}{页}(?:有|宥)(?:惊|竟|京|秘|密)|看{我}{主}{页}项目"),
    weak: pattern("[看点點]{我}(?:的)?(?:{主}{页}|[简簡]介)|看[简簡]介"),
  },
  private_work: {
    strong: pattern("{没}活{私}{我}|[淦凎赣]活{找}{我}|{干}活爪{我}|[梅煤枚唔吾捂](?:事|活(?![泼潑跃躍动動宝寶力]))"),
    weak: pattern(
      "{没}(?:活(?![动動])|事)|得闲|德闲|有活{干}?|{干}活{找}{我}|{招}(?:人|仁)",
      "(?:带|帶|戴)(?:你起)?(?:飞|飛|菲|妃)"
    ),
  },
  personal_data: {
    strong: pattern("查人查[档檔]|网逃案件|任何平台实名|真人(?:kyc)?实名认证|实名认证.{0,8}(?:whatnot|mercari|煤炉)"),
    weak: pattern("实名认证|kyc.{0,2}实名"),
  },
  card_fraud: {
    strong: pattern("cvv.{0,3}撸|撸货.{0,3}cvv"),
    weak: pattern("cvv|撸货"),
  },
  adult: {
    strong: pattern("开房同住"),
  },
}

/** Money offered to the reader, as opposed to a price, a wage, or a quantity. */
const EARNINGS_PROMISE_PATTERN = pattern(
  "(?<![今昨明生节節]){日}入(?![夜场場])|{日}(?:{赚}|{结}|整)",
  `{赚}.{0,2}(?:{amount}|几[百佰K${THOUSAND}])|{赚}(?:点|些|钱|錢)`,
  "带走{amount}|不用押金|无套路",
  "{disguised}|壹个?(?:二十|2[0O])|(?:二十|2[0O])壹个"
)

/**
 * Drops handles, links, spaces, and the separators campaigns insert between characters (`正·品·保·真`). Everything is
 * lower case, except the letters that belong to a figure.
 */
export function compactCampaignText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(MENTION_OR_URL_PATTERN, "")
    .toLowerCase()
    .replace(FIGURE_LETTERS_PATTERN, (letters) => letters.toUpperCase())
    .replace(NOT_LETTER_OR_NUMBER_PATTERN, "")
}

export type CampaignTopicMatch = {
  topics: CampaignTopic[]
  /** True when the text alone is enough to treat it as a campaign lure. */
  isLure: boolean
  /** True when the text also promises money, which turns a harmless topic into an offer. */
  promisesEarnings: boolean
}

/** Recognizes what a Han-script campaign message is selling, tolerating separators and homophones. */
export function matchCampaignTopics(text: string): CampaignTopicMatch {
  const compact = compactCampaignText(text)
  if (!HAN_CHARACTER_PATTERN.test(compact)) return { topics: [], isLure: false, promisesEarnings: false }

  const matches = CAMPAIGN_TOPICS.map((topic) => {
    const { strong, weak } = TOPIC_PATTERNS[topic]
    return { topic, strong: strong?.test(compact) ?? false, weak: weak?.test(compact) ?? false }
  }).filter((match) => match.strong || match.weak)
  const promisesEarnings = EARNINGS_PROMISE_PATTERN.test(compact)

  return {
    topics: matches.map((match) => match.topic),
    isLure: matches.some((match) => match.strong) || (matches.length >= 2 && promisesEarnings),
    promisesEarnings,
  }
}
