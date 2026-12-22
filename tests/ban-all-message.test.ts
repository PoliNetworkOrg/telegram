import { describe, expect, it } from "vitest"
import { type BanAll, type BanAllState, getBanAllText } from "@/modules/tg-logger/ban-all"

const text = (state: BanAllState, type: BanAll["type"] = "BAN") =>
  getBanAllText({
    type,
    target: 42,
    reporter: { id: 7, first_name: "Moderator", is_bot: false },
    reason: "Spam",
    state,
  })

describe("BanAll message", () => {
  it.each(["BAN", "UNBAN"] as const)("shows a %s without progress as queued", (type) => {
    const message = text({ jobCount: 0, successCount: 0, failedCount: 0 }, type)

    expect(message).toContain("*⏳ In queue*")
    expect(message).not.toContain("Fetching groups")
    expect(message).not.toContain("▱")
  })

  it("shows the remaining groups while in progress", () => {
    const message = text({ jobCount: 679, successCount: 345, failedCount: 3 })

    expect(message).toContain("*⚙️ In progress*")
    expect(message).toContain("51\\.3%")
    expect(message).toMatch(/🟢 345 +🔴 3 +⏸️ 331/)
  })

  it("counts failed groups as processed when completed", () => {
    const message = text({ jobCount: 679, successCount: 671, failedCount: 8 })

    expect(message).toContain("*✅ Completed*")
    expect(message).toContain("100\\.0%")
    expect(message).toMatch(/🟢 671 +🔴 8$/)
  })
})
