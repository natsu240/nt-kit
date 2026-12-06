/** 取り直す間隔を決めて、前に取った値を使い回す入れ物。 */
export class Cache<T> {
  private value: T | undefined
  private loadedAt = Number.NEGATIVE_INFINITY
  private loading: Promise<void> | undefined

  constructor(private readonly ttlMs: number) {}

  /** 古ければ取り直し終わるのを待ってから返す。 */
  async get(now: number, load: () => Promise<T>): Promise<T | undefined> {
    this.start(now, load)
    await this.loading
    return this.value
  }

  /** 古ければ裏で取り直しを始め、待たずに前の値を返す。 */
  peek(now: number, load: () => Promise<T>): T | undefined {
    this.start(now, load)
    return this.value
  }

  private start(now: number, load: () => Promise<T>): void {
    if (this.loading || now - this.loadedAt <= this.ttlMs) return
    this.loadedAt = now
    this.loading = load()
      .then(value => {
        this.value = value
      })
      .catch(() => undefined)
      .finally(() => {
        this.loading = undefined
      })
  }
}

/** キーごとに別の Cache を持つ。 */
export class CacheMap<T> {
  private readonly caches = new Map<string, Cache<T>>()

  constructor(private readonly ttlMs: number) {}

  /** キーの Cache を返す。無ければ作る。 */
  of(key: string): Cache<T> {
    let cache = this.caches.get(key)
    if (!cache) {
      cache = new Cache<T>(this.ttlMs)
      this.caches.set(key, cache)
    }
    return cache
  }
}
