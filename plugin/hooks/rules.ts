// Keep-warm's rules, pure so the tests pin each one: when the main thread's
// prompt cache is refreshed, when keep-warm stops, how the limit is read, and
// the texts the person reads.

import type { ModelForkResult, SessionPromptCache } from 'claude-code'

import type { CacheKeeperCache, CacheKeeperRefresh, CacheKeeperState } from '../types'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const UNITS: Record<string, number> = { m: MIN, h: HOUR, d: DAY }

export const TTL_MS: Record<CacheKeeperCache['ttl'], number> = { '5m': 5 * MIN, '1h': HOUR }
/** The refresh goes this long before the cache would expire. */
export const LEAD_MS = 10 * MIN

export const OFF: CacheKeeperState = { isOn: false, limitMs: null, stopsAt: null, cache: null, lastRefresh: null }

/**
 * Sent after the main thread's last request. Naming no effort and asking for
 * haste keeps the fork on the cached prefix whatever the model, where an
 * effort of its own could write the whole conversation again.
 */
export const REFRESH_PROMPT =
  'Keep-alive request to refresh the prompt cache. You have no tools: answer straight away, without thinking it over, with the single word: ok'

/** The lead for a cache's lifetime: half the life of a five-minute cache, so that a refresh never calls for another at once. */
export const leadOf = (ttl: CacheKeeperCache['ttl']): number => Math.min(LEAD_MS, TTL_MS[ttl] / 2)

/** The engine's figure for the main thread's cache; null before its first response. */
export const cacheOf = (pc: SessionPromptCache | undefined): CacheKeeperCache | null =>
  pc === undefined ? null : { expiresAt: pc.expiresAt ?? null, ttl: pc.ttl }

export const isSameCache = (a: CacheKeeperCache | null, b: CacheKeeperCache | null): boolean =>
  a === b || (a !== null && b !== null && a.expiresAt === b.expiresAt && a.ttl === b.ttl)

/**
 * When the cache expires. The engine moves its figure with a keep-warm
 * request too, as observed; should it not, a refresh that read or wrote the
 * cache still counts from the moment it went, rather than the cache reading
 * as expired.
 */
export const expiryOf = (cache: CacheKeeperCache | null, last: CacheKeeperRefresh | null): number | null => {
  if (cache === null) return null
  const refreshed = last !== null && last.result !== 'failed' ? last.at + TTL_MS[cache.ttl] : null
  if (cache.expiresAt === null) return refreshed
  return refreshed === null ? cache.expiresAt : Math.max(cache.expiresAt, refreshed)
}

/** `until`: when to look again, null for never until something changes. */
export type Decision = { action: 'refresh' } | { action: 'stop' } | { action: 'wait'; until: number | null }

const earliest = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.min(a, b))

/** `isTurn`: a main-thread turn is running. */
export const decide = (s: CacheKeeperState, now: number, isTurn: boolean): Decision => {
  if (!s.isOn) return { action: 'wait', until: null }
  if (s.stopsAt !== null && now >= s.stopsAt) return { action: 'stop' }
  const wait = (until: number | null): Decision => ({ action: 'wait', until: earliest(until, s.stopsAt) })
  const expiresAt = expiryOf(s.cache, s.lastRefresh)
  // A cache already expired is left alone: warming it again would write it
  // whole, for a conversation nobody is using. Its next request warms it, and
  // the measure after it looks again.
  if (s.cache === null || expiresAt === null || now >= expiresAt) return wait(null)
  // The turn's own requests refresh the cache, and a fork in the middle of
  // one forks its pending tool call: the model answers it at length and
  // writes a cache entry of its own. The turn's end looks again.
  if (isTurn) return wait(null)
  const lead = leadOf(s.cache.ttl)
  const last = s.lastRefresh
  // One refresh covers the lead, unless the engine's expiry moved past it
  // since: a figure that does not move never makes requests follow each
  // other, and a failed refresh leaves the cache to expire.
  const isMoved = last === null || (s.cache.expiresAt ?? 0) >= last.at + TTL_MS[s.cache.ttl]
  const due = Math.max(expiresAt - lead, isMoved ? 0 : last.at + lead)
  if (due >= expiresAt) return wait(null)
  // Turned on with less than the lead left, or a timer late: at once.
  return now >= due ? { action: 'refresh' } : wait(due)
}

/**
 * What a keep-warm request did to the cache. A prefix the cache no longer
 * held is written again, and the little still read then is the system
 * prompt's: writing more than reading means it had expired.
 */
export const refreshOf = (r: ModelForkResult, at: number): CacheKeeperRefresh => {
  const usage = 'usage' in r ? r.usage : undefined
  const read = usage?.cache_read_input_tokens ?? 0
  const written = usage?.cache_creation_input_tokens ?? 0
  if (read === 0 && written === 0) return { at, result: 'failed', reason: r.isAnswered ? 'nothing was cached' : r.reason }
  return { at, result: written > read ? 'rebuilt' : 'warm' }
}

/** `30m`, `4h`, `1d` in ms; null for `always`, no limit; undefined for anything else. */
export const parseLimit = (text: string): number | null | undefined => {
  const t = text.trim().toLowerCase()
  if (t === 'always') return null
  const m = /^(\d+)([mhd])$/.exec(t)
  const n = Number(m?.[1])
  const unit = UNITS[m?.[2] ?? '']
  return m && n > 0 && unit !== undefined ? n * unit : undefined
}

/** A limit as the person would write it: `1d`, `4h`, `90m`. */
export const formatLimit = (ms: number): string =>
  ms % DAY === 0 ? `${ms / DAY}d` : ms % HOUR === 0 ? `${ms / HOUR}h` : `${Math.round(ms / MIN)}m`

/** What `/cache-keeper <args>` asks; null for args it does not take. */
export type Command = { action: 'show' } | { action: 'off' } | { action: 'on'; limit?: string }

export const parseCommand = (args: string): Command | null => {
  const t = args.trim().toLowerCase()
  if (t === '') return { action: 'show' }
  if (t === 'off') return { action: 'off' }
  if (t === 'on') return { action: 'on' }
  return parseLimit(t) === undefined ? null : { action: 'on', limit: t }
}

export const USAGE =
  'Usage: /cache-keeper [30m | 4h | 1d | always | on | off]. A duration or always turns keep-warm on with that limit, on with the default one; alone, it shows where keep-warm stands.'

export const badLimitText = (text: string, isDefault: boolean): string =>
  `${isDefault ? "The mod's default limit, " : ''}"${text}" is not a limit: give a duration such as 30m, 4h or 1d, or always.`

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** `14:05` today, `Thu 14:05` another day, in the machine's time zone. */
export const clockTime = (ms: number, now: number): string => {
  const d = new Date(ms)
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return d.toDateString() === new Date(now).toDateString() ? hhmm : `${WEEKDAYS[d.getDay()]} ${hhmm}`
}

const limitLine = (s: CacheKeeperState, now: number, lead: string): string =>
  s.stopsAt === null || s.limitMs === null
    ? `${lead}, with no limit.`
    : `${lead} until ${clockTime(s.stopsAt, now)}: it stops ${formatLimit(s.limitMs)} after your last message.`

/** The reply to `/cache-keeper` turning keep-warm on. */
export const onText = (s: CacheKeeperState, now: number): string => limitLine(s, now, 'Keep-warm on')

export const OFF_TEXT = 'Keep-warm off.'

/** The toast when the limit passed. */
export const stoppedText = (limitMs: number | null): string =>
  `Keep-warm stopped: no message for ${limitMs === null ? 'too long' : formatLimit(limitMs)}.`

const REFRESHED: Record<CacheKeeperRefresh['result'], string> = {
  warm: 'the cache was read and lives on',
  rebuilt: 'the cache had expired and was written again',
  failed: 'it failed',
}

/** The reply to `/cache-keeper` alone: keep-warm, the cache, the last refresh. */
export const stateText = (s: CacheKeeperState, now: number): string => {
  const lines = [s.isOn ? limitLine(s, now, 'Keep-warm is on') : 'Keep-warm is off.']
  const expiresAt = expiryOf(s.cache, s.lastRefresh)
  if (s.cache === null || expiresAt === null) lines.push('Nothing is cached yet.')
  else lines.push(`The prompt cache (${s.cache.ttl}) ${now < expiresAt ? 'expires' : 'expired'} at ${clockTime(expiresAt, now)}.`)
  const r = s.lastRefresh
  if (r !== null) lines.push(`Last refresh at ${clockTime(r.at, now)}: ${REFRESHED[r.result]}${r.reason ? ` (${r.reason})` : ''}.`)
  return lines.join('\n')
}

/** The toast after a refresh that did not keep the cache as it was; null for one that did. */
export const refreshToast = (r: CacheKeeperRefresh): string | null => {
  if (r.result === 'rebuilt') return 'Keep-warm: the cache had already expired, the refresh wrote it again.'
  if (r.result === 'failed') return `Keep-warm: the refresh failed (${r.reason}).`
  return null
}
