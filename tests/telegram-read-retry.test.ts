import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { Api, HttpError } from "grammy"
import { afterEach, describe, expect, it } from "vitest"
import { networkErrorCode, retryReadsOnNetworkError } from "@/utils/bot-resilience"

let server: Server | undefined

/** A Telegram API that drops the connection of the first `drops` requests, after `dropAfterMs`. */
async function flakyApi(
  drops: number,
  { dropAfterMs = 0, maxElapsedMs = 5_000, timeoutSeconds = 500 } = {}
): Promise<{ api: Api; requests: string[] }> {
  const requests: string[] = []
  server = createServer((req, res) => {
    requests.push(req.url?.split("/").at(-1) ?? "")
    if (requests.length <= drops) return void setTimeout(() => req.socket.destroy(), dropAfterMs)
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify({ ok: true, result: { status: "member" } }))
  })
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  const api = new Api("1:test", { apiRoot: `http://127.0.0.1:${port}`, timeoutSeconds })
  api.config.use(retryReadsOnNetworkError({ delayMs: 1, maxElapsedMs }))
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

  it("does not repeat a read that failed slowly", async () => {
    const { api, requests } = await flakyApi(1, { dropAfterMs: 60, maxElapsedMs: 20 })

    await expect(api.getChatMember(-1001, 42)).rejects.toBeInstanceOf(HttpError)
    expect(requests).toHaveLength(1)
  })

  it("tells a hung request from a dropped connection", async () => {
    const { api, requests } = await flakyApi(1, { dropAfterMs: 1_000, maxElapsedMs: 20, timeoutSeconds: 0.06 })

    const error = await api.getChatMember(-1001, 42).catch((e: unknown) => e)
    expect(networkErrorCode(error as HttpError)).toBe("timeout")
    expect(requests).toHaveLength(1)
  })

  it("does not repeat an aborted read", async () => {
    const { api, requests } = await flakyApi(1, { dropAfterMs: 1_000 })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 30)

    await expect(api.getChatMember(-1001, 42, controller.signal as never)).rejects.toThrow()
    expect(requests).toHaveLength(1)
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
