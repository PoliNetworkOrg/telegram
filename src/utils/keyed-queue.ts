/** Runs the operations that share a key one at a time, in arrival order. Different keys do not wait for each other. */
export class KeyedQueue {
  private tails = new Map<string, Promise<void>>()

  run<R>(key: string, operation: () => Promise<R>): Promise<R> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(operation)
    const release = () => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
    const tail: Promise<void> = result.then(release, release)
    this.tails.set(key, tail)
    return result
  }
}
