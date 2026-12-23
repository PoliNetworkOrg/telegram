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
  ])("refuses %s", async (text) => {
    await expect(checkForAllowedLinks([text])).resolves.toBe(false)
  })

  it("looks up the invite code with its case", async () => {
    await checkForAllowedLinks(["https://T.ME/+AbCdEfGh123"])
    expect(getByInviteLink).toHaveBeenCalledExactlyOnceWith({ inviteLink: OWN_LINK })
  })
})
