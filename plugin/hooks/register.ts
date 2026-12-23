// The cache-keeper mod: keeps the main thread's prompt cache warm while the
// person is away, with one tool-less request over the session's own
// transcript shortly before the cache would expire, until a limit counted
// from the person's last message. It draws nothing: `/cache-keeper` and
// `$.cacheKeeper.set` turn it on and off, its state says where it stands.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { CacheKeeper, CacheKeeperSetArgs, CacheKeeperSetResult, CacheKeeperState } from '../types'
import {
  OFF,
  OFF_TEXT,
  REFRESH_PROMPT,
  USAGE,
  badLimitText,
  cacheOf,
  decide,
  isSameCache,
  onText,
  parseCommand,
  parseLimit,
  refreshOf,
  refreshToast,
  stateText,
  stoppedText,
} from './rules'

type $ = EngineInterface

const keepWarm = atom({ plugin: 'cache-keeper', key: 'keepWarm' } as const, OFF)

const unavailable = async (): Promise<CacheKeeperSetResult> => ({ ok: false, error: 'the cache-keeper mod did not answer' })

/** The noun as `engine.create` adds it: this mod's hooks answer its calls. */
const STUB: CacheKeeper = { set: unavailable }

// Gone at a reload, whose `session.start` looks again from the state. A
// reload lands between turns, so `isTurn` starts over at false.
let timer: { cancel: () => void } | null = null
let checks: Promise<void> = Promise.resolve()
let defaultLimit = '24h'
let isTurn = false

/** Runs a check after the ones under way: two at once could send two requests. */
function schedule($: $) {
  checks = checks.then(() => check($)).catch(error => $.ui.log(`cache-keeper: ${String(error)}`, { to: 'debug' }))
}

// Takes the engine's figure for the cache, then refreshes, stops or sets the
// timer for the next look. Everything that moves the decision looks again:
// turning on, a measure of the cache, a main-thread turn's end, the timer.
async function check($: $) {
  const [usage, now] = await Promise.all([$.session.usage(), $.clock.now()])
  const cache = cacheOf(usage.promptCache)
  let s = await read($, keepWarm)
  if (!isSameCache(s.cache, cache)) s = await update($, keepWarm, v => ({ ...v, cache }))
  timer?.cancel()
  timer = null
  const d = decide(s, now, isTurn)
  if (d.action === 'stop') {
    await update($, keepWarm, v => ({ ...v, isOn: false, limitMs: null, stopsAt: null }))
    $.ui.toast(stoppedText(s.limitMs))
    return
  }
  if (d.action === 'refresh') {
    await refresh($, now)
    return check($)
  }
  if (d.until !== null) timer = $.clock.after(Math.max(0, d.until - now), () => schedule($))
}

// One request over the session's own transcript, which reads the cached
// prefix and so restarts the cache's life. Nothing joins the conversation.
async function refresh($: $, at: number) {
  const r = refreshOf(await $.model.fork({ prompt: REFRESH_PROMPT }), at)
  await update($, keepWarm, v => ({ ...v, lastRefresh: r }))
  const toast = refreshToast(r)
  if (toast !== null) $.ui.toast(toast)
}

async function set($: $, isOn: boolean, limit: string | undefined): Promise<{ ok: true; state: CacheKeeperState } | { ok: false; error: string }> {
  if (!isOn) {
    const state = await update($, keepWarm, v => ({ ...v, isOn: false, limitMs: null, stopsAt: null }))
    schedule($)
    return { ok: true, state }
  }
  const text = limit ?? defaultLimit
  const limitMs = parseLimit(text)
  if (limitMs === undefined) return { ok: false, error: badLimitText(text, limit === undefined) }
  const now = await $.clock.now()
  const state = await update($, keepWarm, v => ({ ...v, isOn: true, limitMs, stopsAt: limitMs === null ? null : now + limitMs }))
  // Not awaited: the answer does not wait for the request. Turned on with
  // less than the lead left, the check refreshes at once.
  schedule($)
  return { ok: true, state }
}

async function answer($: $, args: string): Promise<string> {
  const c = parseCommand(args)
  if (c === null) return USAGE
  if (c.action === 'show') {
    const [s, usage, now] = await Promise.all([read($, keepWarm), $.session.usage(), $.clock.now()])
    return stateText({ ...s, cache: cacheOf(usage.promptCache) }, now)
  }
  const r = await set($, c.action === 'on', c.action === 'on' ? c.limit : undefined)
  if (!r.ok) return r.error
  return r.state.isOn ? onText(r.state, await $.clock.now()) : OFF_TEXT
}

async function callSet($: $, e: CacheKeeperSetArgs): Promise<CacheKeeperSetResult> {
  if (typeof e?.isOn !== 'boolean') return { ok: false, error: 'isOn must be true or false' }
  if (e.limit !== undefined && typeof e.limit !== 'string') return { ok: false, error: 'limit must be a string such as 4h, or always' }
  const r = await set($, e.isOn, e.limit)
  return r.ok ? { ok: true } : r
}

// The limit counts from the person's last message: each one moves the stop.
async function personSpoke($: $) {
  const s = await read($, keepWarm)
  if (!s.isOn || s.limitMs === null) return
  const now = await $.clock.now()
  await update($, keepWarm, v => (v.isOn && v.limitMs !== null ? { ...v, stopsAt: now + v.limitMs } : v))
}

export const register: Register = (on, options) => {
  if (typeof options.defaultLimit === 'string') defaultLimit = options.defaultLimit

  on('engine.create', async (_, e, next) => ({ ...(await next(e)), cacheKeeper: STUB }))
  on('cacheKeeper.set', async ($, e) => ({ value: await callSet($, e) }))

  // Once per load: the session's start, or a reload, which keeps the state.
  on('session.start', async ($, e, next) => {
    // First: a command refused must not leave keep-warm untimed after a reload.
    schedule($)
    await $.command
      .register({
        name: 'cache-keeper',
        description: "Keep the prompt cache warm while you're away, or show where it stands",
        argumentHint: '[30m | 4h | 1d | always | on | off]',
      })
      .catch(error => $.ui.log(`cache-keeper: /cache-keeper not registered: ${String(error)}`, { to: 'debug' }))
    return next(e)
  })

  on('command.run', { command: 'cache-keeper' }, async ($, e) => ({ text: await answer($, e.args), isTextDisplayOnly: true }))

  // A prompt the person sent, from the terminal or Remote Control: not one a
  // plugin, a task or another session sent. Never in the prompt's way.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'composer' || e.origin.kind === 'bridge') await personSpoke($).catch(() => undefined)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) isTurn = true
    return next(e)
  })
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) {
      isTurn = false
      schedule($)
    }
    return result
  })

  // After each main-thread turn: the cache's new expiry.
  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    if (e.changed.includes('promptCache')) schedule($)
    return result
  })

  // Keep-warm belongs to a conversation: a /clear, a resume or a branch
  // enters another, a rewind stays in the same one.
  on('session.load', async ($, e, next) => {
    const before = await $.session.id().catch(() => null)
    const result = await next(e)
    if (result.skip === undefined && result.id !== before) {
      await update($, keepWarm, () => OFF).catch(() => undefined)
      schedule($)
    }
    return result
  })
}
