import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { Api, HttpError } from "grammy"
import { afterEach, describe, expect, it } from "vitest"
import { networkErrorCode, retryReadsOnNetworkError } from "@/utils/bot-resilience"

let server: Server | undefined

/** A Telegram API that drops the connection for the first `drops` requests. */
async function flakyApi(drops: number): Promise<{ api: Api; requests: string[] }> {
  const requests: string[] = []
  server = createServer((req, res) => {
    requests.push(req.url?.split("/").at(-1) ?? "")
    if (requests.length <= drops) return void req.socket.destroy()
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify({ ok: true, result: { status: "member" } }))
  })
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  const api = new Api("1:test", { apiRoot: `http://127.0.0.1:${port}` })
  api.config.use(retryReadsOnNetworkError(1))
  return { api, requests }
}

describe("retryReadsOnNetworkError", () => {
  afterEach(() => {
    server?.closeAllConnections()
    server?.close()
  })

  it("recovers a read whose connection was dropped", async () => {
    const { api, requests } = await flakyApi(1)

    await expect(api.getChatMember(-1001, 42)).resolves.toMatchObject({ status: "member" })
    expect(requests).toEqual(["getChatMember", "getChatMember"])
  })

  it("gives up after one retry and exposes the cause", async () => {
    const { api, requests } = await flakyApi(10)

    const error = await api.getChatMember(-1001, 42).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(HttpError)
    expect(networkErrorCode(error as HttpError)).toBe("ECONNRESET")
    expect(requests).toHaveLength(2)
  })

  it.each([
    ["sendMessage", (api: Api) => api.sendMessage(-1001, "hi")],
    ["banChatMember", (api: Api) => api.banChatMember(-1001, 42)],
    ["getUpdates", (api: Api) => api.getUpdates()],
  ])("does not repeat %s", async (_, call) => {
    const { api, requests } = await flakyApi(1)

    await expect(call(api)).rejects.toBeInstanceOf(HttpError)
    expect(requests).toHaveLength(1)
  })
})
