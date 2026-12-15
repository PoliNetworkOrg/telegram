import type { MessageOrigin } from "grammy/types"

export type ForwardedIdentity =
  | { kind: "user"; id: number; username?: string; name: string }
  | { kind: "chat"; id: number; title?: string; username?: string }
  | { kind: "hidden_user"; name: string }

/** Extracts who originally sent a forwarded message, from its `forward_origin` */
export function getForwardedIdentity(origin: MessageOrigin): ForwardedIdentity {
  switch (origin.type) {
    case "user":
      return {
        kind: "user",
        id: origin.sender_user.id,
        username: origin.sender_user.username,
        name: [origin.sender_user.first_name, origin.sender_user.last_name].filter(Boolean).join(" "),
      }
    case "hidden_user":
      return { kind: "hidden_user", name: origin.sender_user_name }
    case "chat":
      return {
        kind: "chat",
        id: origin.sender_chat.id,
        title: "title" in origin.sender_chat ? origin.sender_chat.title : undefined,
        username: "username" in origin.sender_chat ? origin.sender_chat.username : undefined,
      }
    case "channel":
      return {
        kind: "chat",
        id: origin.chat.id,
        title: "title" in origin.chat ? origin.chat.title : undefined,
        username: "username" in origin.chat ? origin.chat.username : undefined,
      }
  }
}
