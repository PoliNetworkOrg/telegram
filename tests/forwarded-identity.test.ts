import { describe, expect, it } from "vitest"
import { getForwardedIdentity } from "@/utils/forwarded-identity"

describe("getForwardedIdentity", () => {
  it("returns the id for a regular user", () => {
    expect(
      getForwardedIdentity({
        type: "user",
        date: 0,
        sender_user: { id: 123, is_bot: false, first_name: "Mario", last_name: "Rossi", username: "mrossi" },
      })
    ).toEqual({ kind: "user", id: 123, username: "mrossi", name: "Mario Rossi" })
  })

  it("has no id when the user hides their account", () => {
    expect(getForwardedIdentity({ type: "hidden_user", date: 0, sender_user_name: "Mario" })).toEqual({
      kind: "hidden_user",
      name: "Mario",
    })
  })

  it("returns the chat id for channel forwards", () => {
    expect(
      getForwardedIdentity({
        type: "channel",
        date: 0,
        message_id: 1,
        chat: { id: -1001, type: "channel", title: "News" },
      })
    ).toEqual({ kind: "chat", id: -1001, title: "News", username: undefined })
  })
})
