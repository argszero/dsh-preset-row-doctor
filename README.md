# @argszero/dsh-preset-row-doctor

Reports an agent preset that cannot start **at boot**, instead of letting the
first Session discover it.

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
`fiber === undefined` as `"<id> (<name>): never started"`, and `list()` carries
that on the public roster entry as `broken`. What is missing is a caller at boot
— `diagnostic()`, which produces it, is reached from `list()`, `resolve()` and a
new binding, and a new binding is what a new Session is.

This plugin adds that caller. Once the Host loader tree has settled it reads
`ctx.agentPresets.list()` once and logs every preset the registry marked
`broken`:

```
preset-row-doctor: 1 agent preset cannot start
  "standard" (Standard): tool-office (@deepseek-ai/dsh-tool-office): never started
  A new Session fails on these rows; fix them before they are needed.
```

A deployment whose presets are all usable gets one line at `info` instead, and
that line can be turned off.

## Install

npm has no build of this package yet, so install it from the repository tag:

```sh
dsh plugin add github:argszero/dsh-preset-row-doctor#v0.1.0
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

Measured on published artifacts, not inferred:

| `@deepseek-ai/dsh-agent-preset-registry` | compiled against it | result |
|---|---|---|
| `0.2.3-alpha.2` (declared floor) | yes | pass |
| `0.2.3-alpha.4` | yes | pass |
| `0.3.0-alpha.1` | yes | pass |
| `0.3.0-rc.1` | yes | pass |

The declared peer range is
`>=0.2.3-alpha.2 <0.3.0 || >=0.3.0-alpha.1 <0.3.1`, which admits
`0.2.3-alpha.2` through `0.3.0` and no prerelease of a later line. It is spelled
as one segment per minor line because the two semver readers disagree otherwise:
over the 14 published versions checked, npm's default reading and
`includePrerelease` admit exactly the same set under this spelling, and 0
disagreements were measured.

The floor is set by **cordis**, not by the registry: every registry line before
`0.2.3` declares `peerDependencies: @deepseek-ai/cordis ~4.0.5`, so a plugin
declaring `^4.2.0` cannot be installed beside it (`ERESOLVE`, measured). The
registry's own seam — the `agentPresets` context member, `list()`, and
`AgentPreset.broken` — is present in every published tarball back to
`0.2.0-rc.2`.

## Tests

22 tests in 9 suites, `npm test` green. Eight mutation arms were run against the
compiled output, each removing one behaviour; every arm turns at least one
named test red, 17 named behaviour failures in total:

| arm | behaviour removed |
|---|---|
| M1 | the audit is installed at all |
| M2 | the deferral (the audit starts inside `apply()`) |
| M3 | the distinction between an unreadable roster and a clean one |
| M4 | the refusal to read an unfilled `broken: ''` as a failure |
| M5 | the enumeration cap |
| M6 | the flag read after the settlement resolves |
| M6b | both mechanisms a disposal uses |
| M7 | the wait for the Host loader tree to settle |

M6 separated nothing on its first run: with the timer still cleared, removing the
flag changed no observable behaviour, and that exposed a path no test held —
disposal *while* the settlement is pending. The test
`is cancelled when the row is disposed while the settlement is still pending`
exists because of that arm, and M6 goes red on it now.

## License

MIT
