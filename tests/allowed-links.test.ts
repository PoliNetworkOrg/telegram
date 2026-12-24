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
  ])("refuses %s", async (text) => {
    await expect(checkForAllowedLinks([text])).resolves.toBe(false)
  })

  it("looks up the invite code with its case", async () => {
    await checkForAllowedLinks(["https://T.ME/+AbCdEfGh123"])
    expect(getByInviteLink).toHaveBeenCalledExactlyOnceWith({ inviteLink: OWN_LINK })
  })
})
