import { describe, expect, it } from "vitest"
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
  it("runs the operations of a key one at a time, in arrival order", async () => {
    const queue = new KeyedQueue()
    const started: string[] = []
    const [first, second, third] = ["first", "second", "third"].map((name) => controlled(name, started))
    const results = [first, second, third].map(({ operation }) => queue.run("user:1", operation))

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
    const queue = new KeyedQueue()
    const started: string[] = []
    void queue.run("user:1", controlled("first", started).operation)
    void queue.run("user:2", controlled("second", started).operation)

    await settle()
    expect(started).toEqual(["first", "second"])
  })

  it("goes on after an operation fails", async () => {
    const queue = new KeyedQueue()
    const failing = controlled("failing", [])
    const failure = queue.run("user:1", failing.operation)
    const next = queue.run("user:1", async () => "next")

    failing.fail()
    await expect(failure).rejects.toThrow("failing")
    await expect(next).resolves.toBe("next")
  })

  it("forgets a key once its operations are over", async () => {
    const queue = new KeyedQueue()
    await Promise.allSettled([
      queue.run("user:1", async () => "done"),
      queue.run("user:1", () => Promise.reject(new Error("failed"))),
    ])

    await settle()
    expect(Reflect.get(queue, "tails").size).toBe(0)
  })
})
