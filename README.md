# @argszero/dsh-preset-row-doctor

Reports an agent preset that cannot start **at boot**, instead of letting the
first Session discover it — and says which of its rows did not start.

A preset row is an ordinary Cordis plugin row inside a declaration
(`packages/preset/agent-preset/src/index.ts`, `plugins: z.array(z.any())`).
Nothing resolves those package names when the deployment is composed, so a row
naming a package that has since been renamed or removed does not fail the boot:
it mounts as a row whose module never instantiates, and the process serves its
UI normally. The first Session then fails with

```
agent-preset/invalid: tool-office (@deepseek-ai/dsh-tool-office): never started
```

`dsh --profile <profile> --dump-config` does not catch it. It prints the stale
row back as though it were valid, exits 0, and the deployment looks confirmed.

Reported as discussion
[#15443](https://github.com/deepseek-ai/deepseek-harness/discussions/15443).

## What it does

The registry already computes the answer: `auditRows()` in
`packages/preset/agent-preset-registry/src/mount.ts` reports
`fiber === undefined` as `"<id> (<name>): never started"`. What is missing is a
caller at boot — `diagnostic()`, which produces it, is reached from `list()`,
`resolve()` and a new binding, and a new binding is what a new Session is.

This plugin adds that caller. Once the Host loader tree has settled it reads
`ctx.agentPresets.compositionInventory()` once and logs every preset the
registry marked `broken`:

```
preset-row-doctor: 1 agent preset cannot start
  "standard" (Standard) [default]: tool-office (@deepseek-ai/dsh-tool-office): never started
    composition rows: 3 running, 1 never started
  The default preset cannot compose a Session: no new Session can start until it is fixed.
```

A deployment whose presets are all usable gets one line at `info` instead, and
that line can be turned off.

## Why the inventory and not the roster

`list()` returns one `broken` string per preset: an id, a name, and whatever
`diagnostic()` joined together. `compositionInventory()` returns the same
`broken` beside three things that string cannot carry.

| the inventory carries | what a reader gets from it |
|---|---|
| `isDefault` | whether this is the preset a Session naming none would compose — the case where *nothing* can start, as opposed to the presets that name this one |
| one row per composition: `entryId`, `moduleName`, `enabled`, `fiberState` | **which** row, not just "some row" |
| a live mount's fiber states | whether the row **never started** (the package is gone), is **waiting for a service** this composition does not supply, or **failed** while activating — three different fixes that one `never started` line conflates |

Row states are read from `fiberState`, and an absent value is a state of its own:
`mountedCompositionRows` omits it exactly when the row never started.

| `fiberState` | reported as | meaning |
|---|---|---|
| absent | `never started` | the module never instantiated — a renamed or removed package |
| `0` | `waiting for a service` | mounted, but a required service is not in this composition |
| `1` | `loading` | still activating |
| `2` | `running` | healthy |
| `3` | `failed` | activation threw |
| `4` | `disposed` | torn down |
| `5` | `unloading` | tearing down |
| any other number | `in an unknown state` | reported, never guessed at |

Two counting rules follow from the registry's own audit, and both are tested:

- A tally is printed **only for a composition that is actually mounted**. A
  declared-but-unmounted row set carries no fiber states, so a tally built from
  it would call every row `never started` and say nothing true about the
  deployment. One running row is the evidence that the preset is mounted at all.
- A row with `enabled: false` is counted **apart**, because the registry's audit
  skips it by design. A row whose `disabled` expression could not be evaluated
  outside a mount reports `enabled: 'conditional'`, and that is **not** counted
  as disabled — the deployment still means to run it.

## Install

npm has no build of this package yet, so install it from the repository tag:

```sh
dsh plugin add github:argszero/dsh-preset-row-doctor#v0.2.0
```

The bundle patch mounts the row and declares its `inject`; nothing else has to
be edited. To place it yourself, the row is:

```yaml
- id: preset-row-doctor
  name: '@argszero/dsh-preset-row-doctor'
  inject:
    - agentPresets
  config:
    mode: report
```

## Configuration

| key | default | meaning |
|---|---|---|
| `mode` | `'report'` | `'report'` logs the audit; `'off'` mounts nothing at all — no roster read, no log line. A misspelled value falls back to `'report'`: the side of the mistake that costs a log line, not the silence this plugin exists to remove. |
| `report` | `true` | Whether the clean result is logged too. A broken preset is logged either way. |
| `maxRows` | `20` | How many broken presets one message enumerates before it summarizes the rest as `… and N more`. A zero, negative or fractional value is ignored. |

## Why it defers

The registry's own docstring states the constraint:

> a mounted tree is re-audited on every read … the audit waits for the Host
> Loader tree to settle before reporting the row as unusable. Callers therefore
> must not run inside a Host row's own activation, which the settlement would
> wait on.

This plugin is a Host row, so running the audit inside `apply()` would wait on
itself. The read is therefore scheduled past this row's activation, it waits for
`ctx.get('loader').await()` first, and it is abandoned if the row is disposed —
both before the deferral fires and while the settlement is still pending.

## What it does not do

- It does not edit a profile, rewrite a row, or repair anything. It reports.
- It does not read a `broken` message as a rename. The registry's wording is
  passed through as produced.
- It fails open in the one direction that matters: a roster that cannot be read
  is logged as **unread**, never as clean. "No preset is broken" and "nobody
  looked" do not print the same thing.
- It does not treat an unfilled `broken: ''` as a failure, and it does not name
  a preset it has no `id` for.

## Compatibility

The declared peer range is
`>=0.2.3-alpha.2 <0.3.0 || >=0.3.0-alpha.1 <0.3.1`, which admits
`0.2.3-alpha.2` through `0.3.0` and no prerelease of a later line. It is spelled
as one segment per minor line because the two semver readers disagree otherwise:
over the 14 published versions checked, npm's default reading and
`includePrerelease` admit exactly the same set under this spelling, and 0
disagreements were measured.

`compositionInventory()`, per-row `fiberState`, `enabled` and `isDefault` are
present in every published registry version that range admits, read from each
tarball's own `index.d.ts`:

| registry version | `compositionInventory()` | row `fiberState` / `enabled` | `isDefault` |
|---|---|---|---|
| `0.2.3-alpha.2` (declared floor) | yes | yes | yes |
| `0.2.3-alpha.3` | yes | yes | yes |
| `0.2.3-alpha.4` | yes | yes | yes |
| `0.3.0-alpha.1` | yes | yes | yes |
| `0.3.0-rc.1` | yes | yes | yes |

The suite is compiled and run against `0.3.0-rc.1`. The registry is a **type
contract only**: nothing is imported from it at run time, which is why the tests
drive the plugin's own functions with plain objects and need no Host to mount.

The floor is set by **cordis**, not by the registry: every registry line before
`0.2.3` declares `peerDependencies: @deepseek-ai/cordis ~4.0.5`, so a plugin
declaring `^4.2.0` cannot be installed beside it (`ERESOLVE`, measured).

## Tests

32 tests in 11 suites, `npm test` green.

The pure functions are new in 0.2.0, so they cannot be run against the 0.1.0
build at all — that build has no such exports. The measurement that does say
something is mutation arms on the 0.2.0 tree: each arm reverts one behaviour,
recompiles, and runs the same 32 tests. Arm A0 reverts the report to exactly the
0.1.0 shape (no `isDefault`, no row tally) and turns **5** named tests red; the
seven single-behaviour arms add 19 more, **24 named failures** in total.

| arm | behaviour removed | tests red |
|---|---|---|
| — | nothing (compiles, tests run) | 0 of 32 |
| A0 | the whole 0.2.0 report shape — the 0.1.0 answer | 5 |
| M1 | `isDefault` is read at all | 4 |
| M2 | the row tally is built at all | 3 |
| M3 | `pending` told apart from `never started` (the 0.1.0 flattening) | 2 |
| M4 | a `enabled: false` row counted apart | 1 |
| M5 | a tally refused for an unmounted composition | 2 |
| M6 | the preset name in the report line | 3 |
| M7 | `'conditional'` not counted as disabled | 4 |

The reds name the behaviour, not a missing symbol — A0 goes red on
`reports a preset that cannot start, without a Session being created`,
`marks the preset a Session naming none would compose`,
`carries the tally only when the composition is mounted`,
`names a broken default as the case where nothing can start` and
`reports the row tally under the preset, not in place of its diagnostic`.

## License

MIT
