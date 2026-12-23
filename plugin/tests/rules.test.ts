import { expect, test } from 'claude-code/testing'

import type { CacheKeeperState } from '../types'
import {
  LEAD_MS,
  OFF,
  TTL_MS,
  USAGE,
  decide,
  expiryOf,
  formatLimit,
  onText,
  parseCommand,
  parseLimit,
  refreshOf,
  refreshToast,
  stateText,
  stoppedText,
} from '../hooks/rules'

const MIN = 60_000
const HOUR = 60 * MIN
// Local time, so that the texts' clock times read the same on any machine.
const T0 = new Date(2026, 11, 23, 14, 0).getTime()
const EXPIRES = T0 + 30 * MIN

// On with no limit, over a one-hour cache that expires in 30 minutes.
const ON: CacheKeeperState = { ...OFF, isOn: true, cache: { expiresAt: EXPIRES, ttl: '1h' } }
const DUE = EXPIRES - LEAD_MS

test('nothing happens while keep-warm is off', async () => {
  expect(decide({ ...ON, isOn: false }, DUE + 1000, false)).toEqual({ action: 'wait', until: null })
})

test('it waits for the lead while the cache is far from expiring', async () => {
  expect(decide(ON, T0, false)).toEqual({ action: 'wait', until: DUE })
})

test('it refreshes in the last ten minutes before expiry', async () => {
  expect(decide(ON, DUE, false)).toEqual({ action: 'refresh' })
})

test('turned on with less than ten minutes left, it refreshes at once', async () => {
  const fiveLeft = { ...ON, cache: { expiresAt: T0 + 5 * MIN, ttl: '1h' as const } }
  expect(decide(fiveLeft, T0, false)).toEqual({ action: 'refresh' })
})

test('an expired cache is left alone', async () => {
  expect(decide(ON, EXPIRES, false)).toEqual({ action: 'wait', until: null })
  expect(decide({ ...ON, cache: { expiresAt: null, ttl: '1h' } }, T0, false)).toEqual({ action: 'wait', until: null })
})

test('nothing is refreshed before the first response', async () => {
  expect(decide({ ...ON, cache: null }, T0, false)).toEqual({ action: 'wait', until: null })
})

test('it never refreshes during a main-thread turn, whose own requests refresh the cache', async () => {
  expect(decide(ON, DUE, true)).toEqual({ action: 'wait', until: null })
  // The stop still comes.
  expect(decide({ ...ON, limitMs: HOUR, stopsAt: DUE + MIN }, DUE, true)).toEqual({ action: 'wait', until: DUE + MIN })
})

test('a refresh that read the cache counts, even when the engine expiry does not move', async () => {
  const s = { ...ON, lastRefresh: { at: DUE, result: 'warm' as const } }
  expect(expiryOf(s.cache, s.lastRefresh)).toBe(DUE + HOUR)
  expect(decide(s, DUE + 1000, false)).toEqual({ action: 'wait', until: DUE + HOUR - LEAD_MS })
  expect(decide(s, DUE + HOUR - LEAD_MS, false)).toEqual({ action: 'refresh' })
})

test('after a refresh, no other for the lead unless the engine expiry moved', async () => {
  const s = { ...ON, cache: { expiresAt: T0 + 5 * MIN, ttl: '1h' as const }, lastRefresh: { at: T0, result: 'warm' as const } }
  // Moved by the request, or by a request of the main thread: the engine's figure rules.
  expect(decide({ ...s, cache: { expiresAt: T0 + 2 * HOUR, ttl: '1h' } }, T0 + 1000, false)).toEqual({ action: 'wait', until: T0 + 2 * HOUR - LEAD_MS })
  // A failed one moved nothing: the cache is left to expire, never asked again at once.
  const failed = { ...s, lastRefresh: { at: T0, result: 'failed' as const, reason: 'api-error' } }
  expect(expiryOf(failed.cache, failed.lastRefresh)).toBe(T0 + 5 * MIN)
  expect(decide(failed, T0 + 1000, false)).toEqual({ action: 'wait', until: null })
})

test('a five-minute cache is refreshed half-way, and a refresh never calls for another at once', async () => {
  const short: CacheKeeperState = { ...ON, cache: { expiresAt: T0 + TTL_MS['5m'], ttl: '5m' } }
  expect(decide(short, T0, false)).toEqual({ action: 'wait', until: T0 + 2.5 * MIN })
  const after = { ...short, lastRefresh: { at: T0 + 2.5 * MIN, result: 'warm' as const } }
  expect(decide(after, T0 + 2.5 * MIN, false)).toEqual({ action: 'wait', until: T0 + 5 * MIN })
  expect(decide({ ...after, cache: { expiresAt: T0 + 7.5 * MIN, ttl: '5m' } }, T0 + 2.5 * MIN, false)).toEqual({ action: 'wait', until: T0 + 5 * MIN })
})

test('it stops once the limit passed, and looks again at the stop', async () => {
  const limited = { ...ON, limitMs: 4 * HOUR, stopsAt: T0 + 10 * MIN }
  expect(decide(limited, T0, false)).toEqual({ action: 'wait', until: T0 + 10 * MIN })
  expect(decide(limited, T0 + 10 * MIN, false)).toEqual({ action: 'stop' })
  // The stop comes even with the cache expired.
  expect(decide({ ...limited, cache: null }, T0 + 10 * MIN, false)).toEqual({ action: 'stop' })
})

test('a request that read the cache kept it; one that wrote more than it read rebuilt it; one that did neither failed', async () => {
  const usage = (read: number, written: number) => ({ input_tokens: 10, output_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: written })
  expect(refreshOf({ isAnswered: true, text: 'ok', usage: usage(90_000, 0) }, T0)).toEqual({ at: T0, result: 'warm' })
  // The system prompt still read, the conversation written again.
  expect(refreshOf({ isAnswered: true, text: 'ok', usage: usage(4_000, 86_000) }, T0)).toEqual({ at: T0, result: 'rebuilt' })
  expect(refreshOf({ isAnswered: false, reason: 'nothing-to-fork' }, T0)).toEqual({ at: T0, result: 'failed', reason: 'nothing-to-fork' })
  expect(refreshOf({ isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded_error', usage: usage(0, 0) } as any, T0)).toEqual({
    at: T0,
    result: 'failed',
    reason: 'api-error',
  })
})

test('a refresh that failed or found the cache expired is told', async () => {
  expect(refreshToast({ at: T0, result: 'failed', reason: 'api-error' })).toBe('Keep-warm: the refresh failed (api-error).')
  expect(refreshToast({ at: T0, result: 'warm' })).toBeNull()
  expect(refreshToast({ at: T0, result: 'rebuilt' })).toBe('Keep-warm: the cache had already expired, the refresh wrote it again.')
})

test('a limit is a whole number of minutes, hours or days, or always', async () => {
  expect(parseLimit('30m')).toBe(30 * MIN)
  expect(parseLimit('4h')).toBe(4 * HOUR)
  expect(parseLimit(' 1D ')).toBe(24 * HOUR)
  expect(parseLimit('always')).toBeNull()
  for (const bad of ['', '0h', '4', 'h', '1.5h', '-1h', '4 hours', '1h30m']) expect(parseLimit(bad)).toBeUndefined()
})

test('a limit reads back as it is written', async () => {
  expect(formatLimit(30 * MIN)).toBe('30m')
  expect(formatLimit(90 * MIN)).toBe('90m')
  expect(formatLimit(4 * HOUR)).toBe('4h')
  expect(formatLimit(48 * HOUR)).toBe('2d')
})

test('the command takes a limit, always, on and off; alone it shows the state', async () => {
  expect(parseCommand('')).toEqual({ action: 'show' })
  expect(parseCommand(' off ')).toEqual({ action: 'off' })
  expect(parseCommand('on')).toEqual({ action: 'on' })
  expect(parseCommand('4h')).toEqual({ action: 'on', limit: '4h' })
  expect(parseCommand('always')).toEqual({ action: 'on', limit: 'always' })
  expect(parseCommand('soon')).toBeNull()
  expect(USAGE).toContain('/cache-keeper [30m | 4h | 1d | always | on | off]')
})

test('the command says where keep-warm stands, the cache and the last refresh', async () => {
  const limited = { ...ON, limitMs: 4 * HOUR, stopsAt: T0 + 4 * HOUR, lastRefresh: { at: T0 - 20 * MIN, result: 'warm' as const } }
  expect(stateText(limited, T0)).toBe(
    [
      'Keep-warm is on until 18:00: it stops 4h after your last message.',
      'The prompt cache (1h) expires at 14:40.',
      'Last refresh at 13:40: the cache was read and lives on.',
    ].join('\n'),
  )
  expect(stateText(ON, T0)).toBe('Keep-warm is on, with no limit.\nThe prompt cache (1h) expires at 14:30.')
  expect(stateText(OFF, T0)).toBe('Keep-warm is off.\nNothing is cached yet.')
  expect(stateText({ ...OFF, cache: { expiresAt: T0 - 5 * MIN, ttl: '1h' } }, T0)).toBe('Keep-warm is off.\nThe prompt cache (1h) expired at 13:55.')
  const failed = { ...OFF, lastRefresh: { at: T0 - MIN, result: 'failed' as const, reason: 'api-error' } }
  expect(stateText(failed, T0)).toBe('Keep-warm is off.\nNothing is cached yet.\nLast refresh at 13:59: it failed (api-error).')
})

test('a stop on another day names the day', async () => {
  const tomorrow = { ...ON, limitMs: 24 * HOUR, stopsAt: T0 + 24 * HOUR }
  expect(onText(tomorrow, T0)).toBe('Keep-warm on until Thu 14:00: it stops 1d after your last message.')
  expect(onText(ON, T0)).toBe('Keep-warm on, with no limit.')
  expect(stoppedText(4 * HOUR)).toBe('Keep-warm stopped: no message for 4h.')
})
