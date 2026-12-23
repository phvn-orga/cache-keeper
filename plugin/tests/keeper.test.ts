import { expect, mock, test } from 'claude-code/testing'
import type { Plugin } from 'claude-code/testing'

import type { CacheKeeperState } from '../types'

const MIN = 60_000
const HOUR = 60 * MIN
// Local time, so that the texts' clock times read the same on any machine.
const T0 = new Date(2026, 11, 23, 14, 0).getTime()

type Cache = { expiresAt?: number; ttl: '5m' | '1h' }

// Stands for the engine beneath: the clock, the main thread's prompt cache as
// `$.session.usage()` reads it, the keep-warm requests, and what the session
// shows. The kit cannot raise `session.load`, whose `{ id }` only the engine
// answers: a conversation change is not covered here. `read`: what a
// keep-warm request reads from the cache, 0 for one that fails; `isMoved`:
// whether a request moves the engine's expiry, as it did when observed;
// `isRegisterRefused`: `$.command.register` throws.
// `state`: the mod's stored value, given to stand for one a reload finds.
const engine = (on: any, cache: Cache | null, state: CacheKeeperState | null = null) => {
  const clock = mock.clock(on, { now: T0 })
  const w = { cache, read: 90_000, isMoved: true, isRegisterRefused: false, forks: [] as number[], toasts: [] as string[], commands: [] as string[], state }
  // Kept as the engine keeps it: a write on a version gone is refused.
  let version = state === null ? 0 : 1
  on('state.get', (_: any, e: any, next: any) => (w.state !== null ? { value: { value: w.state, version } } : next(e)))
  on('state.set', (_: any, e: any) => {
    if (e.ifVersion !== undefined && e.ifVersion !== version) return { value: { isSet: false, version } } as any
    w.state = e.value
    version += 1
    return { value: { isSet: true, version } } as any
  })
  on('session.usage', () => ({
    value: {
      startedAt: T0 - HOUR,
      context: { tokens: 90_000, window: 200_000, percent: 45 },
      rateLimits: [],
      ...(w.cache && { promptCache: { isWarm: true, ...w.cache } }),
    },
  }) as any)
  on('model.fork', () => {
    w.forks.push(clock.now())
    if (w.read === 0) return { value: { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded_error', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } } as any
    if (w.cache && w.isMoved) w.cache = { ...w.cache, expiresAt: clock.now() + HOUR }
    return { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: w.read, cache_creation_input_tokens: 0 } } } as any
  })
  on('ui.toast', (_: any, e: any) => (w.toasts.push(e.text), { value: undefined }) as any)
  on('ui.log', () => ({ value: undefined }) as any)
  on('command.register', (_: any, e: any) => {
    if (w.isRegisterRefused) throw new Error('refused')
    w.commands.push(e.name)
    return { value: { command: e.name } } as any
  })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.measure', (_: any, e: any) => ({ changed: e.changed }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  return { clock, w }
}

const start = ($: any) => $.session.start({ cwd: '/work/repo', surface: 'terminal', isInteractive: true })
const command = async ($: any, args = '') => (await $.command.run({ command: 'cache-keeper', args })).text as string
// What the engine raises after a main-thread turn moved the cache.
const measured = ($: any) => $.session.measure({ context: { tokens: 90_000, window: 200_000, percent: 45 }, rateLimits: [], changed: ['promptCache'] })
const typed = ($: any, kind = 'composer') => $.prompt.submit({ text: 'go on', wait: false, origin: { kind } })
const turnStarts = ($: any, agentId?: string) => $.turn.start({ text: 'go on', turnId: 't1', ...(agentId && { agentId }) })
const turnEnds = ($: any, agentId?: string) =>
  $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 't1', reason: 'answer', ...(agentId && { agentId }) })

test('the session start registers /cache-keeper, and keep-warm starts off', async ($, on) => {
  const { w } = engine(on, { expiresAt: T0 + 5 * MIN, ttl: '1h' })
  await start($)
  expect(w.commands).toEqual(['cache-keeper'])
  expect(await command($)).toBe('Keep-warm is off.\nThe prompt cache (1h) expires at 14:05.')
  expect(w.forks).toEqual([])
})

// The bug the mod was extracted for: turned on with less than the lead left,
// it waited for a moment that had passed.
test('turned on with five minutes left, it refreshes at once', async ($, on) => {
  const { clock, w } = engine(on, { expiresAt: T0 + 5 * MIN, ttl: '1h' })
  await start($)
  expect(await command($, '4h')).toBe('Keep-warm on until 18:00: it stops 4h after your last message.')
  await clock.settle()
  expect(w.forks).toEqual([T0])
  expect(w.state!.lastRefresh).toEqual({ at: T0, result: 'warm' })
})

test('turned on with half an hour left, it refreshes ten minutes before expiry, then every fifty minutes', async ($, on) => {
  const { clock, w } = engine(on, { expiresAt: T0 + 30 * MIN, ttl: '1h' })
  await start($)
  await command($, 'always')
  await clock.advance(20 * MIN - 1000)
  expect(w.forks).toEqual([])
  await clock.advance(1000)
  expect(w.forks).toEqual([T0 + 20 * MIN])
  await clock.advance(50 * MIN)
  expect(w.forks).toEqual([T0 + 20 * MIN, T0 + 70 * MIN])
  expect(await command($)).toBe(
    ['Keep-warm is on, with no limit.', 'The prompt cache (1h) expires at 16:10.', 'Last refresh at 15:10: the cache was read and lives on.'].join('\n'),
  )
})

test('a main-thread turn that moved the cache moves the refresh with it', async ($, on) => {
  const { clock, w } = engine(on, { expiresAt: T0 + 30 * MIN, ttl: '1h' })
  await start($)
  await command($, '4h')
  await clock.advance(10 * MIN)
  w.cache = { expiresAt: T0 + 70 * MIN, ttl: '1h' }
  await measured($)
  await clock.advance(15 * MIN)
  expect(w.forks).toEqual([])
  await clock.advance(35 * MIN)
  expect(w.forks).toEqual([T0 + 60 * MIN])
})

test('an expired cache is left alone, until a request warms it again', async ($, on) => {
  const { clock, w } = engine(on, { expiresAt: T0 - MIN, ttl: '1h' })
  await start($)
  await command($, '4h')
  await clock.advance(30 * MIN)
  expect(w.forks).toEqual([])
  w.cache = { expiresAt: T0 + 90 * MIN, ttl: '1h' }
  await measured($)
  await clock.advance(50 * MIN)
  expect(w.forks).toEqual([T0 + 80 * MIN])
})

test('the engine expiry not moving after a refresh, keep-warm goes on for hours', async ($, on) => {
  const { clock, w } = engine(on, { expiresAt: T0 + 30 * MIN, ttl: '1h' })
  w.isMoved = false
  await start($)
  await command($, 'always')
  await clock.advance(5 * HOUR)
  // Each refresh times the next, fifty minutes on: never two in a row, never a lapse.
  expect(w.forks).toEqual([20, 70, 120, 170, 220, 270].map(m => T0 + m * MIN))
  expect(w.state?.isOn).toBe(true)
})

test('a failed refresh is told, and the cache left to expire rather than asked again at once', async ($, on) => {
  const { clock, w } = engine(on, { expiresAt: T0 + 5 * MIN, ttl: '1h' })
  w.read = 0
  await start($)
  await command($, '4h')
  await clock.settle()
  await clock.advance(HOUR)
  expect(w.forks).toEqual([T0])
  expect(w.toasts).toEqual(['Keep-warm: the refresh failed (api-error).'])
  expect(w.state?.lastRefresh).toEqual({ at: T0, result: 'failed', reason: 'api-error' })
})

test('no refresh during a main-thread turn: its end looks again', async ($, on) => {
  const { clock, w } = engine(on, { expiresAt: T0 + 30 * MIN, ttl: '1h' })
  await start($)
  await command($, 'always')
  await clock.advance(15 * MIN)
  await turnStarts($)
  // A subagent's turn ending does not end the main thread's.
  await turnStarts($, 'a1')
  await turnEnds($, 'a1')
  await clock.advance(10 * MIN)
  expect(w.forks).toEqual([])
  await turnEnds($)
  await clock.settle()
  expect(w.forks).toEqual([T0 + 25 * MIN])
})

test('a reload finds keep-warm on and times it again, even when the command cannot be registered', async ($, on) => {
  const on4h: CacheKeeperState = { isOn: true, limitMs: 4 * HOUR, stopsAt: T0 + 4 * HOUR, cache: null, lastRefresh: null }
  const { clock, w } = engine(on, { expiresAt: T0 + 30 * MIN, ttl: '1h' }, on4h)
  w.isRegisterRefused = true
  await start($).catch(() => undefined)
  await clock.advance(20 * MIN)
  expect(w.forks).toEqual([T0 + 20 * MIN])
})

test('it stops at the limit counted from the last message the person sent, and says so', async ($, on) => {
  const { clock, w } = engine(on, { expiresAt: T0 + HOUR, ttl: '1h' })
  await start($)
  await command($, '30m')
  await clock.advance(20 * MIN)
  await typed($)
  expect(w.state!.stopsAt).toBe(T0 + 50 * MIN)
  // A prompt a plugin or a task sent is not the person's.
  await clock.advance(5 * MIN)
  await typed($, 'task-notification')
  await typed($, 'plugin')
  expect(w.state!.stopsAt).toBe(T0 + 50 * MIN)
  await clock.advance(25 * MIN)
  expect(w.toasts).toEqual(['Keep-warm stopped: no message for 30m.'])
  expect(w.state).toMatchObject({ isOn: false, limitMs: null, stopsAt: null })
  // Off, it no longer refreshes.
  await clock.advance(HOUR)
  expect(w.forks).toEqual([])
})

test('a message from Remote Control counts as the person\'s', async ($, on) => {
  const { w } = engine(on, { expiresAt: T0 + HOUR, ttl: '1h' })
  await start($)
  await command($, '1h')
  await typed($, 'bridge')
  expect(w.state!.stopsAt).toBe(T0 + HOUR)
})

test('/cache-keeper off stops it', async ($, on) => {
  const { clock, w } = engine(on, { expiresAt: T0 + 30 * MIN, ttl: '1h' })
  await start($)
  await command($, '4h')
  expect(await command($, 'off')).toBe('Keep-warm off.')
  await clock.advance(30 * MIN)
  expect(w.forks).toEqual([])
  expect(w.state).toMatchObject({ isOn: false, limitMs: null, stopsAt: null })
})

test('turned on with no limit given, it takes the configured default', { options: { defaultLimit: '2h' } }, async ($, on) => {
  engine(on, { expiresAt: T0 + HOUR, ttl: '1h' })
  await start($)
  expect(await command($, 'on')).toBe('Keep-warm on until 16:00: it stops 2h after your last message.')
})

test('the default limit is a day', async ($, on) => {
  engine(on, { expiresAt: T0 + HOUR, ttl: '1h' })
  await start($)
  expect(await command($, 'on')).toBe('Keep-warm on until Thu 14:00: it stops 1d after your last message.')
})

test('a configured default that is not a limit is said, and keep-warm stays off', { options: { defaultLimit: 'soon' } }, async ($, on) => {
  const { w } = engine(on, { expiresAt: T0 + HOUR, ttl: '1h' })
  await start($)
  expect(await command($, 'on')).toBe(`The mod's default limit, "soon" is not a limit: give a duration such as 30m, 4h or 1d, or always.`)
  expect(w.state?.isOn).not.toBe(true)
})

test('arguments the command does not take print its usage', async ($, on) => {
  engine(on, null)
  await start($)
  expect(await command($, 'soon')).toMatch(/^Usage: \/cache-keeper /)
  expect(await command($)).toBe('Keep-warm is off.\nNothing is cached yet.')
})

// Another mod calling the noun, as the Orca companion does: its `set` command
// takes the arguments, and prints the answer.
const cockpit: Plugin = {
  name: 'cockpit',
  register: on => {
    on('command.run', { command: 'set' }, async ($, e) => ({ text: JSON.stringify(await $.cacheKeeper.set(JSON.parse(e.args))) }))
  },
}
const callSet = async ($: any, args: unknown) => JSON.parse((await $.command.run({ command: 'set', args: JSON.stringify(args) })).text)

test('the noun turns keep-warm on and off as the command does', { plugins: [cockpit] }, async ($, on) => {
  const { clock, w } = engine(on, { expiresAt: T0 + 5 * MIN, ttl: '1h' })
  await start($)
  expect(await callSet($, { isOn: true, limit: '4h' })).toEqual({ ok: true })
  await clock.settle()
  expect(w.forks).toEqual([T0])
  expect(w.state).toMatchObject({ isOn: true, limitMs: 4 * HOUR, stopsAt: T0 + 4 * HOUR })
  expect(await callSet($, { isOn: true })).toEqual({ ok: true })
  expect(w.state!.limitMs).toBe(24 * HOUR)
  expect(await callSet($, { isOn: true, limit: 'soon' })).toEqual({
    ok: false,
    error: '"soon" is not a limit: give a duration such as 30m, 4h or 1d, or always.',
  })
  expect(await callSet($, { isOn: 'yes' })).toEqual({ ok: false, error: 'isOn must be true or false' })
  expect(await callSet($, { isOn: false })).toEqual({ ok: true })
  expect(w.state!.isOn).toBe(false)
})

