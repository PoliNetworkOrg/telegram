import type { Api, Context as TContext } from "grammy"
import type { User, UserFromGetMe } from "grammy/types"
import z from "zod"
import type { ApiOutput, Backend } from "@/backend"
import type { ManagedCommandsFlavor } from "@/lib/managed-commands"
import type { TelemetryContextFlavor } from "@/modules/telemetry"

export type OptionalPropertyOf<T extends object> = Exclude<
  {
    [K in keyof T]: T[K] extends undefined ? never : K
  }[keyof T],
  undefined
>
export type ContextWith<P extends OptionalPropertyOf<TContext>> = Exclude<TContext, P> & {
  [K in P]: NonNullable<TContext[P]>
}

export type MaybePromise<T> = T | Promise<T>
export type MaybeArray<T> = T | T[]

/** `ctx.backend`: the backend client for the update, acting for its sender when there is one (RFC v3 §10.1). */
export type BackendFlavor = { backend: Backend }

export type Context = TelemetryContextFlavor<ManagedCommandsFlavor<TContext>> & BackendFlavor

export type ModuleShared = {
  api: Api
  /** The same bot with no automatic retries and no default parse mode, for calls that must not repeat by themselves. */
  directApi: Api
  botInfo: UserFromGetMe
}

export const numberOrString = z.string().transform((s) => {
  const n = Number(s)
  if (!Number.isNaN(n) && s.trim() !== "") return n
  return s
})

export const toGrammyUser = (apiUser: Exclude<ApiOutput["tg"]["users"]["get"]["user"], null | undefined>): User => ({
  id: apiUser.id,
  is_bot: apiUser.isBot,
  first_name: apiUser.firstName,
  last_name: apiUser.lastName,
  username: apiUser.username,
  language_code: apiUser.langCode,
  is_premium: undefined,
  added_to_attachment_menu: undefined,
})

export type PartialMessage = {
  message_id: number
  chat: { id: number }
}
