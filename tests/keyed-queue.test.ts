import { afterEach, describe, expect, it, vi } from "vitest"
import { KeyedQueue } from "@/utils/keyed-queue"

/** An operation that ends only when told to. */
function controlled(name: string, started: string[]) {
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  const operation = () => {
    started.push(name)
    return promise
  }
  return { operation, end: () => resolve(name), fail: () => reject(new Error(name)) }
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

describe("KeyedQueue", () => {
  afterEach(() => void vi.useRealTimers())

  it("runs the operations of a key one at a time, in arrival order", async () => {
    const queue = new KeyedQueue(1_000)
    const started: string[] = []
    const [first, second, third] = ["first", "second", "third"].map((name) => controlled(name, started))
    const results = [first, second, third].map(({ operation }) => queue.run("ban", operation))

    await settle()
    expect(started).toEqual(["first"])
    first.end()
    await settle()
    expect(started).toEqual(["first", "second"])
    second.end()
    third.end()
    await expect(Promise.all(results)).resolves.toEqual(["first", "second", "third"])
  })

  it("does not make different keys wait for each other", async () => {
    const queue = new KeyedQueue(1_000)
    const started: string[] = []
    void queue.run("ban", controlled("ban", started).operation)
    void queue.run("kick", controlled("kick", started).operation)

    await settle()
    expect(started).toEqual(["ban", "kick"])
  })

  it("goes on after an operation fails", async () => {
    const queue = new KeyedQueue(1_000)
    const failing = controlled("failing", [])
    const failure = queue.run("ban", failing.operation)
    const next = queue.run("ban", async () => "next")

    failing.fail()
    await expect(failure).rejects.toThrow("failing")
    await expect(next).resolves.toBe("next")
  })

  it("does not let a hung operation block its key forever", async () => {
    vi.useFakeTimers()
    const queue = new KeyedQueue(1_000)
    const hung = controlled("hung", [])
    const slow = queue.run("ban", hung.operation)
    const next = vi.fn(async () => "next")
    const result = queue.run("ban", next)

    await vi.advanceTimersByTimeAsync(999)
    expect(next).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await expect(result).resolves.toBe("next")

    hung.end()
    await expect(slow).resolves.toBe("hung")
  })
})
