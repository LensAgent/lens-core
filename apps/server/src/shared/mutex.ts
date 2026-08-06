export class Mutex {
  #tail: Promise<void> = Promise.resolve()

  async runExclusive<T>(work: () => Promise<T> | T): Promise<T> {
    let release!: () => void
    const wait = this.#tail
    this.#tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await wait
    try {
      return await work()
    } finally {
      release()
    }
  }
}
