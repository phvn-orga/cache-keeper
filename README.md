# cache-keeper

A Claude Code mod that keeps a session's prompt cache warm while you are away.

The prompt cache makes each turn cheaper and faster, but it expires a few minutes (or one hour) after the last request. Come back after a coffee and the whole conversation is written again. With keep-warm on, the mod sends one tool-less request over the session's own transcript shortly before the cache would expire. The request reads the cached prefix, which restarts its life, and nothing joins the conversation. It stops on its own once a limit counted from your last message has passed.

It draws nothing: you turn it on and off with a command, and its state says where it stands.

## Install

```sh
claude plugin marketplace add phvn-orga/cache-keeper
claude plugin install cache-keeper@cache-keeper
```

## Usage

One slash command, `/cache-keeper`:

| Command | Effect |
| --- | --- |
| `/cache-keeper` | Prints where keep-warm stands: on or off, its limit, when the cache expires, the last refresh. |
| `/cache-keeper 30m`, `4h`, `1d` | Turns keep-warm on for this session, stopping that long after your last message. |
| `/cache-keeper always` | Turns it on with no limit. |
| `/cache-keeper on` | Turns it on with the default limit. |
| `/cache-keeper off` | Turns it off. |

Each message you send moves the stop forward, so the limit counts from your last message. Keep-warm belongs to the conversation: a `/clear`, a resume or a branch turns it off, a rewind does not. The command also works from Remote Control.

Behaviour worth knowing:

- The refresh goes 10 minutes before the cache expires (half its life for a 5-minute cache). Turned on with less than that left, it refreshes at once.
- It reads the cache's expiry from the engine, not from its own bookkeeping.
- A cache that has already expired is left alone: warming it would write the whole conversation again for a session nobody is using. Your next message warms it.
- Nothing is sent while a main-thread turn runs; the turn's own requests keep the cache alive, and its end looks again.
- A toast tells you when keep-warm stops, when a refresh had to rebuild an expired cache, and when a refresh failed.

## Options

Set when the plugin is enabled (`userConfig`).

| Option | Default | Description |
| --- | --- | --- |
| `defaultLimit` | `24h` | How long keep-warm runs after the last message when turned on without a limit: a duration such as `30m`, `4h` or `1d`, or `always`. |

## For other mods

The mod adds the noun `$.cacheKeeper` and publishes its data in its own state, typed in [`plugin/types/index.d.ts`](plugin/types/index.d.ts).

```ts
const r = await $.cacheKeeper.set({ isOn: true, limit: '4h' })
// { ok: true } or { ok: false, error: string }
```

The state `cache-keeper` / `keepWarm` holds:

| Field | Meaning |
| --- | --- |
| `isOn` | Whether keep-warm is on. |
| `limitMs` | The limit after the last message, in ms; `null` with no limit, and while off. |
| `stopsAt` | When keep-warm stops on its own (ms); `null` with no limit, and while off. |
| `cache` | `{ expiresAt, ttl }` as the engine last measured it for the main thread; `null` before the first response. |
| `lastRefresh` | `{ at, result, reason? }` with `result` one of `warm`, `rebuilt` or `failed`; `null` before the first refresh. |

## Limits

> [!NOTE]
> A failed refresh is not retried: the cache then expires, as it would have without the mod.

- It keeps the main thread's cache only, not a subagent's.
- Keep-warm is per conversation and not persisted across `/clear`, resume or branch.
- The refresh is a model request: it uses a little of the session's usage each time, far less than rebuilding the cache.
- It works on Linux and Windows; Windows is exercised in the CI matrix.
