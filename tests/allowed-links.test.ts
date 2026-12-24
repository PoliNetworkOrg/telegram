import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POLINETWORK_DISCORD_GUILD_ID } from "@/middlewares/auto-moderation-stack/constants"
import { checkForAllowedLinks } from "@/middlewares/auto-moderation-stack/functions"
import { extractInvites } from "@/middlewares/auto-moderation-stack/invites"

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

  it.each([
    "t.me/",
    "a.",
    "tg:",
    "tg://join?",
    "&invite=",
    "s/",
    "%2B",
    "%FF",
    "/..",
    "https://web.telegram.org/#tgaddr=",
    "tg:resolve?domain=a&phone=",
  ])("stays fast on a message full of %j", (part) => {
    const text = part.repeat(4096 / part.length)
    const start = performance.now()
    for (const prefix of [
      "",
      "https://t.me/",
      "tg://join?a",
      "tg://resolve?domain=a",
      "https://web.telegram.org/#?a",
    ]) {
      extractInvites([prefix + text, `ciao ${prefix}${text}`])
    }
    expect(performance.now() - start).toBeLessThan(4000)
  })
})
