// What the cache-keeper mod publishes, and the noun it adds to `$`. `keepWarm`
// is read by others (the Orca companion among them): keep its shape stable.

/** The main thread's prompt cache, as the engine last measured it. */
export type CacheKeeperCache = {
  /** When it expires unless a request reads it first (ms); null when nothing is cached. */
  expiresAt: number | null
  /** How long it lives after a request. */
  ttl: '5m' | '1h'
}

/** One keep-warm request: when it went, and what came of it. */
export type CacheKeeperRefresh = {
  at: number
  /**
   * `warm`: the request read the cache, which lives on; `rebuilt`: the cache
   * had expired and the request wrote it again; `failed`: it neither read nor
   * wrote one, `reason` says why.
   */
  result: 'warm' | 'rebuilt' | 'failed'
  reason?: string
}

export type CacheKeeperState = {
  isOn: boolean
  /** How long keep-warm runs after the person's last message (ms); null with no limit, and while off. */
  limitMs: number | null
  /** When keep-warm stops on its own (ms); null with no limit, and while off. */
  stopsAt: number | null
  /** Null before the conversation's first response. */
  cache: CacheKeeperCache | null
  lastRefresh: CacheKeeperRefresh | null
}

export type CacheKeeperSetArgs = {
  isOn: boolean
  /**
   * As `/cache-keeper` takes it: a duration (`30m`, `4h`, `1d`) or `always`;
   * left out, the mod's configured default. Ignored when turning off.
   */
  limit?: string
}

export type CacheKeeperSetResult = { ok: true } | { ok: false; error: string }

/**
 * Keep-warm for the conversation the session is in: a `/clear` or a resume
 * turns it off.
 *
 * @example
 * const r = await $.cacheKeeper.set({ isOn: true, limit: '4h' })
 */
export type CacheKeeper = {
  /** Turns keep-warm on or off, as `/cache-keeper` does. */
  set: (args: CacheKeeperSetArgs) => Promise<CacheKeeperSetResult>
}

declare module 'claude-code' {
  interface EngineInterface {
    cacheKeeper: CacheKeeper
  }

  interface PluginState {
    'cache-keeper': {
      keepWarm: CacheKeeperState
    }
  }
}
