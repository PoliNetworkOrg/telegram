import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POLINETWORK_DISCORD_GUILD_ID } from "@/middlewares/auto-moderation-stack/constants"
import { checkForAllowedLinks } from "@/middlewares/auto-moderation-stack/functions"

const OWN_LINK = "https://t.me/+AbCdEfGh123"

const getByInviteLink = vi.hoisted(() =>
  vi.fn(async ({ inviteLink }: { inviteLink: string }) => (inviteLink === "https://t.me/+AbCdEfGh123" ? {} : null))
)
vi.mock("@/backend", () => ({ serviceBackend: { tg: { groups: { getByInviteLink: { query: getByInviteLink } } } } }))

const fetchInvite = vi.fn(async (url: string) => ({
  json: async () => (url.endsWith("/invites/polinet") ? { guild: { id: POLINETWORK_DISCORD_GUILD_ID } } : {}),
}))

beforeEach(() => {
  vi.stubGlobal("fetch", fetchInvite)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe("checkForAllowedLinks: invite links", () => {
  it.each([
    OWN_LINK,
    `${OWN_LINK}\nciao`,
    `Ecco il gruppo: ${OWN_LINK} ciao!`,
    `(${OWN_LINK})`,
    `${OWN_LINK}.`,
    `${OWN_LINK}, ${OWN_LINK}`,
    "https://t.me/joinchat/AbCdEfGh123?x=1",
    "https://discord.gg/polinet",
    "https://discord.gg/polinet ciao",
    "https://invest.me/+abc",
    "https://telegram.me/+AbCdEfGh123",
    "https://k.t.me/+AbCdEfGh123",
    "https://t.me/+%41bCdEfGh123",
    "https://t.me/%2BAbCdEfGh123",
    "tg://join?invite=AbCdEfGh123",
    "https://web.telegram.org/k/#?tgaddr=tg%3A%2F%2Fjoin%3Finvite%3DAbCdEfGh123",
    "https://discord.com/invite/polinet",
    "https://discord.gg/%70olinet",
    "https://t.me/+393331234567",
    "https://t.me/polinetwork",
    "https://discord.com/channels/1/2",
    "https://telegram.org/faq",
    `${OWN_LINK}/..`,
    `${OWN_LINK} ciao a tutti, ecco il link`,
    "https://t.me/+39+333+1234567",
    "tg://join?INVITE=AbCdEfGh123",
    "tg://join?INVITE=AbCdEfGh123&invite=AbCdEfGh123",
    `${OWN_LINK}%20ciao`,
    `${OWN_LINK}%C3%A8 al 100%`,
    "https://discord.gg/polinet%20ciao",
    "https://t.me/joinchat/+AbCdEfGh123",
    "https://t.me/joinchat/AbCdEfGh123+ciao",
    "https://joinchat.t.me/AbCdEfGh123",
    "https://t.me/s/s/+AbCdEfGh123",
    "tg://join/?invite=AbCdEfGh123",
    "tg://resolve?domain=%2BAbCdEfGh123",
    "https://web.telegram.org/k/#/im?tgaddr=tg%3A%2F%2Fjoin%3Finvite%3DAbCdEfGh123",
    "https://ｔ.me/+AbCdEfGh123",
    "tg://resolve?phone=393331234567",
    "tg://resolve?phone=%2B393331234567",
    "tg://resolve?domain=%2B393331234567",
    "tg://resolve?domain=polinetwork&post=12",
    "tg://resolve?domain=polinetwork&appname=app",
    "tg://addstickers?set=SpamCode",
    "tg://addtheme?slug=SpamCode",
    "https://web.telegram.org/k/#@polinetwork",
    "https://web.telegram.org/k/#?tgaddr=tg%3A%2F%2Fresolve%3Fdomain%3Dpolinetwork",
    "https://t.me/+39%20333%201234567",
    "https://t.me/s/polinetwork",
    "https://t.me/polinetwork/123",
    "https://t.me/folder",
    "https://t.me/listening/123",
    "https://polinetwork.t.me/123",
    "https://wa.me/393331234567",
    "ciao, la lista: c'è posto + caffè/list/abc. tg: 100%",
    "tg://resolve?domain=joinchat&appname=AbCdEfGh123&APPNAME=SpamCode",
    "tg://resolve?domain=polinetwork&appname=app&startapp=SpamCode",
    "tg://resolve?domain=polinetwork&appname",
    "tg://resolve?domain=polinetwork&start=SpamCode",
    "tg://boost?domain=polinetwork",
    "tg://boost?domain=%2BAbCdEfGh123",
    "tg://boost?domain=joinchat%2FAbCdEfGh123",
    "tg://boost?channel=1234567890",
    "https://t.me/polinetwork?boost",
    "https://t.me/boost/polinetwork",
    "https://t.me/boost?c=1234567890",
    "https://t.me/c/1234567890?boost",
    "https://polinetwork.t.me?boost",
    "https://joinchat.t.me.example.com/AbCdEfGh123",
    "https://joinchat.t.me.example.com",
    "https://t.me.example.com/+SpamCode",
    "https://polinetwork.t.me.example.com/joinchat/SpamCode",
    "https://myjoinchat.t.me.example.com/SpamCode",
    "https://joinchat.at.me.example.com/SpamCode",
    "https://joinchat.example.com/SpamCode",
    "https://folder.example.com/t.me",
    "https://s.t.me.example.com/+SpamCode",
    "joinchat.t.me.example.com:443/AbCdEfGh123",
    "tg://resolve?domain=%2BAbCdEfGh123&domain=%FF",
    "tg://resolve?domain=polinetwork&domain=%FF&appname=app&appname=%FF",
    "tg://resolve?domain=joinchat&domain=%FF&appname=AbCdEfGh123&appname=SpamCode%FF",
    `${OWN_LINK}\ufeffciao`,
    "https://t\ufeff.me/+AbCdEfGh123",
    "a:b@t\ufeff.me/+AbCdEfGh123",
    "mailto:studente@mail.polimi.it",
    "user:pass@example.com/+SpamCode",
    "tg:resolve?domain=polinetwork",
    "tg://join?invite=%EF%BB%BFAbCdEfGh123",
    "https://t.me//x/+AbCdEfGh123",
    "https://t.me//polinetwork/12",
    "tg://resolve?domain=joinchat&dom%61in=polinetwork&appname=AbCdEfGh123&x=%",
  ])("allows %s", async (text) => {
    await expect(checkForAllowedLinks([text])).resolves.toBe(true)
  })

  it.each([
    "https://t.me/+SpamCode",
    "https://T.me/+SpamCode",
    "https://telegram.me/+SpamCode",
    "telegram.dog/joinchat/SpamCode",
    "tg://join?invite=SpamCode",
    `${OWN_LINK} https://t.me/+SpamCode`,
    "https://chat.whatsapp.com/abc",
    "https://chat.WhatsApp.com/abc",
    "https://Discord.gg/abc",
    "https://discord.com/invite/abc",
    "https://discordapp.com/invite/abc",
    `${OWN_LINK},https://t.me/+SpamCode`,
    `${OWN_LINK}%53pam`,
    `${OWN_LINK}%FF`,
    "https://t.me/+%53pamCode",
    "https://t.me/joinchat/%53pamCode",
    "https://t.me/addlist/%53pamCode",
    "https://discord.gg/%61bc",
    "https://chat.whatsapp.com/%61bc",
    "https://k.t.me/+SpamCode",
    "https://a.t.me/+SpamCode",
    "https://z.t.me/+SpamCode",
    "https://web.t.me/+SpamCode",
    "https://www.t.me/+SpamCode",
    "https://t.me/%2BSpamCode",
    "https://t.me/%20SpamCode",
    "https://t.me:443/+SpamCode",
    "https://t.me./+SpamCode",
    "https://t.me//+SpamCode",
    "https://t.me/s/joinchat/SpamCode",
    "https://t.me/joinchat/123456789",
    `${OWN_LINK}/../+SpamCode`,
    "tg:join?invite=SpamCode",
    "tg://join?x=1&invite=SpamCode",
    "tg://addlist?slug=SpamCode",
    "https://web.telegram.org/k/#?tgaddr=tg%3A%2F%2Fjoin%3Finvite%3DSpamCode",
    "https://discord.gg/polinet/../abc",
    "https://ptb.discord.com/invite/abc",
    "https://canary.discord.com/invite/abc",
    "https://t.me/+SpamCode/..",
    "https://t.me/+SpamCode/../polinetwork",
    "https://t.me/joinchat/SpamCode/%2e%2e",
    "https://discord.gg/abc/..",
    "https://chat.whatsapp.com/abc/..",
    "https://t.me/+7+SpamCode",
    "https://t.me/++SpamCode",
    "tg://join?INVITE=SpamCode",
    "https://t.me/joinchannel/SpamCode",
    "tg://join?INVITE=AbCdEfGh123&invite=SpamCode",
    "tg://join?invite=AbCdEfGh123&invite=SpamCode",
    "tg://join?invite=SpamCode&invite=AbCdEfGh123",
    "tg://addlist?SLUG=AbCdEfGh123&slug=SpamCode",
    "https://web.telegram.org/k/#?tgaddr=tg%3A%2F%2Fjoin%3Finvite%3DAbCdEfGh123&tgaddr=tg%3A%2F%2Fjoin%3Finvite%3DSpamCode",
    "https://web.telegram.org/k/#?tgaddr=tg%3A%2F%2Fjoin%3Finvite%3DAbCdEfGh123%26invite%3DSpamCode",
    "https://web.telegram.org/k/#/im?tgaddr=tg%3A%2F%2Fjoin%3Finvite%3DSpamCode",
    "https://web.telegram.org/k/#tgaddr=tg%3A%2F%2Fjoin%3Finvite%3DSpamCode",
    "https://web.telegram.org/k/#tgaddr=tg%3A//join?invite=SpamCode",
    "https://t.me/folder/SpamCode",
    "https://t.me/list/SpamCode",
    "https://joinchat.t.me/SpamCode",
    "https://addlist.t.me/SpamCode",
    "ciao joinchat.t.me/SpamCode",
    "tg://joinx?invite=SpamCode",
    "tg://join/x?invite=SpamCode",
    "tg://%6Aoin?invite=SpamCode",
    "tg://join?invite=%2BSpamCode",
    "tg://addlistx?slug=SpamCode",
    "tg://resolve?phone=SpamCode",
    "tg://resolve?phone=SpamCode%2F..",
    "tg://resolve?domain=%2BSpamCode",
    "tg://resolve?domain=polinetwork&domain=%2BSpamCode",
    "tg://resolve?domain=joinchat&appname=SpamCode",
    "https://t.me/s/s/+SpamCode",
    "https://t.me/%73/s/joinchat/SpamCode",
    "https://t.me/%2BSpamCode/%FF",
    "https://t.me/+%53pamCode/%FF",
    "https://t.me/joinchat/+SpamCode",
    "https://t.me/joinchat/%20SpamCode",
    "https://t.me/+%20SpamCode",
    `${OWN_LINK}+Spam`,
    "https://ｔ.me/+SpamCode",
    "ｔ.me/+SpamCode",
    "ｔ.me:443/+SpamCode",
    "tg://resolve?domain=joinchat&appname=SpamCode&APPNAME=AbCdEfGh123",
    "tg://resolve?domain=joinchat&appname=SpamCode&appname",
    "tg://resolve?phone=AbCdEfGh123&phone=SpamCode",
    "tg://boost?domain=%2BSpamCode",
    "tg://boost?domain=joinchat%2FSpamCode",
    "tg:boost?domain=folder/SpamCode",
    "tg://boost?domain=polinetwork&domain=%2BSpamCode",
    "https://web.telegram.org/k/#?tgaddr=tg%3A%2F%2Fboost%3Fdomain%3D%252BSpamCode",
    "https://joinchat.t.me.example.com/SpamCode",
    "https://addlist.t.me.example.com/SpamCode",
    "https://folder.t.me.example.com/SpamCode",
    "joinchat.t.me.example.com/SpamCode",
    "ciao tg://join?x=tg:&invite=SpamCode",
    "ciao https://t.me/polinetwork,https://t.me/polinetwork,https://t.me/+SpamCode",
    `https://t${"\u00ad".repeat(300)}.me/+SpamCode`,
    `https://t${"%C2%AD".repeat(300)}.me/+SpamCode`,
    `https://${"a".repeat(300)}@t.me/+SpamCode`,
    "tg://resolve?domain=%2BSpamCode&domain=%FF",
    "tg://resolve?phone=SpamCode&phone=%FF",
    "tg://resolve?domain=joinchat&appname=SpamCode&appname=%FF",
    "tg://resolve?domain=joinchat&domain=%FF&appname=SpamCode",
    "tg://resolve?domain=joinchat&domain=%FF&appname=SpamCode&appname=AbCdEfGh123%FF",
    "tg://resolve?domain=polinetwork&domain=joinchat%2FSpamCode%2F%FF&appname=app&appname=%FF",
    "tg://resolve?domain=joinchat%2FSpamCode%2F%EF%BF%BD&domain=%FF",
    "tg://resolve?domain=%2BSpamCode&domain=%EF%BF%BD%FF",
    "tg://resolve?domain=joinchat%2FSpamCode%2F%zz&domain=%FF",
    "https://t\ufeff.me/+SpamCode",
    "https://discord\ufeff.gg/abc",
    "ciao\ufeffhttps://t.me/+SpamCode",
    "https://t.me/polinetwork\ufeffhttps://t.me/+SpamCode",
    "joinchat.t.me.example.com:443/SpamCode",
    "joinchat.t.me.example.com:/SpamCode",
    "a:b@t\ufeff.me/+SpamCode",
    "a:b@\uff54.me/+SpamCode",
    "a:b@discord\ufeff.gg/abc",
    "tg:join@x?invite=SpamCode",
    "tg://join?invite=%EF%BB%BFSpamCode",
    "tg://join?invite=\ufeffSpamCode",
    "tg://addlist?%EF%BB%BFslug=SpamCode",
    "tg://resolve?domain=%EF%BB%BF%2BSpamCode",
    "https://t.me//x/+SpamCode",
    "https://t.me/s//x/joinchat/SpamCode",
    "https://t.me//x%2Fy/+SpamCode",
    "tg://resolve?domain=%2Fx&appname=joinchat%2FSpamCode",
    "tg://resolve?domain=joinchat&dom%61in=polinetwork&appname=SpamCode&x=%",
    "tg://resolve?domain=joinchat&dom%61in=%FF&appname=AbCdEfGh123&appname=SpamCode?%FF&x=%",
    "tg://resolve?domain=/x%23&appname=joinchat/SpamCode&x=%",
    "tg://boost?domain=/x%23/joinchat/SpamCode&x=%",
  ])("refuses %s", async (text) => {
    await expect(checkForAllowedLinks([text])).resolves.toBe(false)
  })

  it("looks up the invite code with its case", async () => {
    await checkForAllowedLinks(["https://T.ME/+AbCdEfGh123"])
    expect(getByInviteLink).toHaveBeenCalledExactlyOnceWith({ inviteLink: OWN_LINK })
  })

  it("looks up an invite once when it is both in an entity and in the text", async () => {
    await expect(checkForAllowedLinks([OWN_LINK, `ciao ${OWN_LINK}`])).resolves.toBe(true)
    expect(getByInviteLink).toHaveBeenCalledOnce()
  })

  it.each([
    "https://t.me:99999/+SpamCode",
    "https://[t.me/+SpamCode",
    "tg:",
    "tg://",
    "tg://join",
    "tg://join?invite=%",
    "https://t.me/%",
    "https://t.me/+%E0%A4%A",
    "https://t.me/+\ud800",
    "https://",
    "",
  ])("does not throw on %j", async (text) => {
    await expect(checkForAllowedLinks([text])).resolves.toBeTypeOf("boolean")
  })

  const distinctLetters = String.fromCharCode(...Array.from({ length: 4000 }, (_, i) => 0x4e00 + i))
  const manyDomains = (size: number) =>
    `${"tg:resolve?".repeat(size * 0.03)}${"domain=&".repeat(size * 0.04)}appname=${"/.".repeat(size * 0.16)}`

  // A message has up to 4,096 characters and 100 entities. Each check takes up to about 20 ms on a development machine,
  // and took 0.3 to 13 s when reading was quadratic: the limit leaves room for a CI runner ten times slower
  it.each<[string, string[]]>([
    ...["t.me/", "a", "a-", "a.", "-", "tg:", "tg:/", "tg://join?", "&invite=", "s/", "+", "%2B", "%FF", "/.."].map(
      (part) => [`a message full of ${part}`, [part.repeat(4096 / part.length)]] as [string, string[]]
    ),
    ["many domains and a long appname", [manyDomains(4096)]],
    ["the same in tgaddr", [`telegram.org/#&tgaddr=${manyDomains(4050)}`]],
    ["many tgaddr", [`${"telegram.org/#".repeat(140)}${"&tgaddr=https:t.me/".repeat(110)}`]],
    ["many phones", [`${"tg:resolve?".repeat(180)}${"&phone=1".repeat(260)}`]],
    ["many boosts", [`${"tg:boost?".repeat(200)}${"&domain=x".repeat(250)}`]],
    ["a long host in another script", [`https://${distinctLetters}`]],
    ["many entities with many domains", Array(100).fill(manyDomains(2000))],
    ["many entities with many links", Array(100).fill("tg:/".repeat(500))],
    ["many entities with one long word", Array(100).fill("a".repeat(2000))],
    ["many entities with a long host in another script", Array(100).fill(`https://${distinctLetters.slice(0, 2000)}`)],
  ])("stays fast on %s", async (_, links) => {
    const times: number[] = []
    for (let i = 0; i < 3; i++) {
      // none is the same string as another, which would be read once
      const inputs = links.flatMap((link, n) => [`${link}${n}`, `ciao ${link}${n}`])
      const start = performance.now()
      await checkForAllowedLinks(inputs)
      times.push(performance.now() - start)
    }
    expect(Math.min(...times)).toBeLessThan(250)
  })
})
