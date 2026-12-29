import { describe, expect, it } from "vitest"
import { compactCampaignText, matchCampaignTopics } from "@/middlewares/campaign-spam/lexicon"

describe("campaign lexicon", () => {
  it("removes handles, links, and the separators inserted between characters", () => {
    expect(compactCampaignText("線·下.可.查·正·品 @some_handle https://t.me/x")).toBe("線下可查正品")
    expect(compactCampaignText("１8*p m 仅需5K.。")).toBe("18pm仅需5K")
  })

  it("tells the letters of a figure from the start of a word before dropping the spaces", () => {
    expect(compactCampaignText("日赚5k usdt")).toBe("日赚5Kusdt")
    expect(compactCampaignText("9 Q o o USDT")).toBe("9QOOusdt")
    expect(compactCampaignText("周5 ooh 5km 5 kg")).toBe("周5ooh5km5kg")
  })

  it.each([
    ["小额有吗来 bc移分料子", "money_mule"],
    ["莱收钱一天好几K", "money_mule"],
    ["今天需馬收资 @some_bot", "money_mule"],
    ["带傌徕收款 轻松带走几仟 @some_handle", "money_mule"],
    ["周末去帮人家做群托赚点啊", "paid_groups"],
    ["诚聘加群手进裙当天杰算 @some_handle", "paid_groups"],
    ["聘裙演日结六百 @some_bot", "paid_groups"],
    ["四位数收益", "easy_money"],
    ["1.7.P?max入手只4k", "cheap_phones"],
    ["16*pm 仅需2K 看简介", "cheap_phones"],
    ["·一·臺·搞·3·K", "cheap_phones"],
    ["h最.新·18·水.·果·僅·.需·五·千·多t", "cheap_phones"],
    ["白资换赌姿，无套路 @some_handle", "gambling"],
    ["演员来六竡壹天", "paid_groups"],
    ["徕收歀一天9Qoo", "money_mule"],
    ["日赚5k usdt", "easy_money"],
    ["没事来加群9qoo", "paid_groups"],
    ["没事来加群8ooo", "paid_groups"],
    ["·線·下·可·查·正·品·保·真", "cheap_phones"],
    ["开飞机会员", "accounts"],
    ["抖音代刷 一天9千", "live_gifts"],
    ["梅事干，点我主页瞧瞧或私", "profile_lure"],
    ["凎活爪我", "private_work"],
  ])("recognizes a real campaign message: %s", (text, topic) => {
    const match = matchCampaignTopics(text)
    expect(match.isLure).toBe(true)
    expect(match.topics).toContain(topic)
  })

  it.each([
    "大家好，我是交换生，请问今天的课程在哪个教室？",
    "有人要加群吗？我们建了一个数据库课的学习群",
    "谁能拉我进群，谢谢",
    "出一台iPhone 15 Pro Max，仅需600欧，有意私聊",
    "餐厅招兼职服务员，时薪8欧，有意私信",
    "没事，找我就行",
    "周末得闲，有人打羽毛球吗",
    "可以用微信或者支付宝付款吗",
    "学校什么时候收学费？",
    "帮我收一下快递好吗，我不在家",
    "手机收不到学校的验证码",
    "单人间每天30欧，短租一个月",
    "楼下水果店的水果好便宜",
    "我做群演的经历写进简历合适吗",
    "这个月家教赚了500欧",
    "想学潜水，有人一起报名吗",
    "今天直播间的讲座链接在哪",
    "拼车去奥特莱斯，一个人二十欧",
    "这些机器人天天发广告，好烦",
    // Phrases that contain campaign slang, or the same characters by coincidence.
    "验证码是六位数",
    "学校账号需要实名认证吗",
    "小白也能学会python吗",
    "信用卡的cvv在哪",
    "天眼查可以查公司",
    "你们帮忙收钱吗",
    "想加群 有兼职吗",
    "有人收米兰理工的教材吗",
    "竞争米兰理工的名额好难",
    "反洗钱课程难吗",
    "数据清洗资料分享",
    "房东来收钱了",
    "可以扫码收款吗",
    "学费收款日期是哪天",
    "位移分析怎么做",
    "拿码来取快递",
    "加群手机号要填吗",
    "进群演示一下吧",
    "托福备考群托管作业吗",
    "今日入手两百的鞋",
    "停车一天两百",
    "每天跑5k，有人一起吗",
    "轻松突破瓶颈期",
    "每天一章，加群一起复习",
    "全新正品保真，支持验货",
    "空白资料在哪下载",
    "上下分别是什么意思",
    "坐飞机会员有行李额吗",
    "一枚活泼的新生，求加群",
    "没事的话来加群聊天",
    "没事的话来加群讨论MacBook",
    "没事的话周5来加群ok",
    "没事的话来加群 3 o 4",
    "没事的话周5 ooh来加群",
    "没事的话一起跑5km，来加群",
  ])("does not treat ordinary student conversation as a lure: %s", (text) => {
    expect(matchCampaignTopics(text).isLure).toBe(false)
  })

  it("recognizes a disguised figure followed by a separate Latin word", () => {
    expect(matchCampaignTopics("赚5ooo usdt")).toMatchObject({ topics: ["easy_money"], promisesEarnings: true })
    expect(matchCampaignTopics("赚几km").promisesEarnings).toBe(false)
  })

  it("ignores text without Han characters", () => {
    expect(matchCampaignTopics("17 pro max, only 4k, cvv")).toEqual({
      topics: [],
      isLure: false,
      promisesEarnings: false,
    })
  })
})
