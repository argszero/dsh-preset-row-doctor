/**
 * Report a broken agent-preset row at boot, not at the first Session.
 *
 * ## The gap
 *
 * A preset row is a Cordis plugin row inside a declaration
 * (`packages/preset/agent-preset/src/index.ts`, `plugins: z.array(z.any())`).
 * Nothing resolves those package names at compose time, so a row naming a
 * package that no longer exists — `@deepseek-ai/dsh-tool-office`, renamed to
 * `dsh-tool-document` in the `v0.2.3-alpha.2` upgrade guide — does not throw
 * while the deployment boots. It mounts as a row whose module never
 * instantiates, and the process serves its UI normally.
 *
 * The failure surfaces through the registry's own audit
 * (`packages/preset/agent-preset-registry/src/mount.ts`, `auditRows`):
 * `fiber === undefined` is reported as `"<id> (<name>): never started"`. That
 * audit runs inside `diagnostic()`, which `list()`, `resolve()` and every new
 * binding call — so the first Session reports it and everything before that is
 * silent. The deployment's own confirmation step cannot see it either:
 * `dsh --profile <profile> --dump-config` prints the stale row back as if it
 * were valid and exits 0. Reported as discussion #15443.
 *
 * ## What this plugin does
 *
 * `diagnostic()` already computes the answer; what is missing is a caller at
 * boot. This plugin calls the public composition inventory once, after the Host
 * loader tree settles, and logs every preset the registry marked `broken` — one
 * line per preset, naming the rows it could not start, marked when it is the
 * preset a Session naming none would compose.
 *
 * ## Why the inventory and not `list()`
 *
 * `list()` returns `AgentPreset` — id, name and one `broken` string, which
 * `diagnostic()` builds by joining one line per unusable row. The composition
 * inventory returns the same `broken` beside two things that string cannot
 * carry: whether the preset is the one a Session naming none would compose, and
 * each row's state. A broken *default* preset is the worse case by far — no new
 * Session can start at all — and a row tally is what distinguishes "the package
 * is gone" from "it is waiting for a service this composition does not supply".
 *
 * ## Why it defers, and why that is not a detail
 *
 * The registry's own docstring states the constraint: a mounted tree is
 * re-audited on every read, the audit waits for the Host loader tree to settle,
 * and "callers therefore must not run inside a Host row's own activation, which
 * the settlement would wait on". This plugin is a Host row, so running the audit
 * in `apply()` would be a deadlock, not a check. The work is therefore
 * scheduled past this row's activation, and cancelled if the row is disposed
 * first.
 *
 * ## What it deliberately does not do
 *
 * It never edits a profile, never rewrites a row, and never decides that a
 * `broken` string means a rename — the registry's message is passed through as
 * it was produced. It also fails open in the one direction that matters: a
 * roster that cannot be read is not evidence of a broken row, so it is reported
 * as unread rather than as clean.
 *
 * @module @argszero/dsh-preset-row-doctor
 */

import type { Context } from '@deepseek-ai/cordis'
// Type-only, and empty on purpose: it is what brings the registry's
// `declare module '@deepseek-ai/cordis' { interface Context { agentPresets } }`
// augmentation into this compilation. Erased at run time, so the plugin still
// imports nothing from the Host — the peer is a type contract, not a dependency.
import type {} from '@deepseek-ai/dsh-agent-preset-registry'

/** What the boot audit does with what it finds. */
export type DoctorMode =
  /** Log one line per broken preset, and one line when every preset is clean. */
  | 'report'
  /** Mount nothing: no roster read, no log line. */
  | 'off'

/** The configuration a loader entry may pass. Every field is optional. */
export interface Config {
  /** What to do with the audit result; see {@link DoctorMode}. Default `'report'`. */
  mode?: DoctorMode
  /** Whether to log the clean result too. Default `true`; a broken row is logged either way. */
  report?: boolean
  /** How many broken presets one log line may enumerate before it summarizes. Default 20. */
  maxRows?: number
}

/** The resolved configuration: every field carries its default. */
export interface Settings {
  readonly mode: DoctorMode
  readonly report: boolean
  readonly maxRows: number
}

/**
 * One row of a preset's composition, as far as this plugin reads it.
 *
 * Structural rather than imported: the shape below is the part of the
 * registry's `AgentPresetCompositionRow` this plugin consumes, so a registry
 * that grows a field does not break the build.
 */
export interface CompositionRow {
  readonly entryId?: string | null
  readonly moduleName?: string
  /** `'conditional'` when a `!!js` `disabled` expression could not be evaluated. */
  readonly enabled?: boolean | 'conditional'
  /** Root-fiber state; absent when the row never started or was never mounted. */
  readonly fiberState?: number
}

/** One preset as the registry's composition inventory reports it. */
export interface PresetComposition {
  readonly id: string
  readonly name?: string
  /** Whether a Session naming no preset composes this one. */
  readonly isDefault?: boolean
  /** Why this preset cannot compose a Session; absent when it can. */
  readonly broken?: string
  readonly rows?: readonly CompositionRow[]
}

/**
 * A row's state in words.
 *
 * `never-started` is the absent state, not a zero: `mountedCompositionRows`
 * omits `fiberState` when `entry.fiber` is undefined, which is exactly the row
 * the registry reports as "never started".
 */
export type RowState =
  | 'running'
  | 'never-started'
  | 'pending'
  | 'loading'
  | 'failed'
  | 'disposed'
  | 'unloading'
  | 'unknown'

/** How many rows of one composition are in each state. */
export interface RowTally {
  readonly running: number
  readonly neverStarted: number
  readonly pending: number
  readonly loading: number
  readonly failed: number
  readonly disposed: number
  readonly unloading: number
  readonly unknown: number
  /** Rows the composition disables: skipped by the registry's audit by design. */
  readonly disabled: number
}

/** One preset the registry could not compose, with what the inventory adds. */
export interface BrokenPreset {
  readonly id: string
  readonly name?: string
  /** True when a Session naming no preset would compose this one. */
  readonly isDefault: boolean
  /** The registry's own diagnostic, one line per unusable row. */
  readonly lines: readonly string[]
  /** Row states, present only when the composition is actually mounted. */
  readonly tally?: RowTally
}

/** How many broken presets one log line names before it stops enumerating. */
const DEFAULT_MAX_ROWS = 20

/** Cordis `FiberState.ACTIVE`. */
const FIBER_ACTIVE = 2

/**
 * The state of one composition row, in words.
 * @param row - one inventory row.
 * @returns the state; `never-started` when the row carries no fiber at all.
 */
export function rowState(row: CompositionRow): RowState {
  const state = row.fiberState
  if (state === undefined) return 'never-started'
  // Cordis `FiberState`: PENDING 0, LOADING 1, ACTIVE 2, FAILED 3, DISPOSED 4,
  // UNLOADING 5. A number outside those is reported rather than guessed at.
  if (state === 0) return 'pending'
  if (state === 1) return 'loading'
  if (state === 2) return 'running'
  if (state === 3) return 'failed'
  if (state === 4) return 'disposed'
  if (state === 5) return 'unloading'
  return 'unknown'
}

/**
 * Count how many rows of one composition are in each state.
 *
 * Returns `undefined` when the composition is not mounted: only a live mount
 * carries fiber states, so a tally built from declared rows would claim every
 * row "never started" and say nothing about the deployment. One running row is
 * the evidence that the preset is mounted at all.
 * @param rows - the preset's inventory rows.
 * @returns the counts, or undefined when there is nothing to count.
 */
export function tallyRows(rows: readonly CompositionRow[]): RowTally | undefined {
  const counts = {
    running: 0, neverStarted: 0, pending: 0, loading: 0, failed: 0,
    disposed: 0, unloading: 0, unknown: 0, disabled: 0,
  }
  for (const row of rows) {
    // A disabled row never mounts, so its absent fiber says nothing; it is
    // counted apart, and only for a composition that is otherwise live.
    if (row.enabled === false) {
      counts.disabled += 1
      continue
    }
    const state = rowState(row)
    if (state === 'running') counts.running += 1
    else if (state === 'never-started') counts.neverStarted += 1
    else if (state === 'pending') counts.pending += 1
    else if (state === 'loading') counts.loading += 1
    else if (state === 'failed') counts.failed += 1
    else if (state === 'disposed') counts.disposed += 1
    else if (state === 'unloading') counts.unloading += 1
    else counts.unknown += 1
  }
  if (counts.running === 0) return undefined
  return counts
}

/**
 * Resolve a loader entry's configuration.
 *
 * A misspelled `mode` falls back to `'report'` rather than `'off'`: a deployment
 * that typed its intent wrong gets the audit, which is the side of the mistake
 * that costs a log line rather than the silence this plugin exists to remove.
 * @param config - what the entry passed.
 * @returns the settings every other function reads.
 */
export function normalizeConfig(config: Config = {}): Settings {
  const mode = config.mode
  const maxRows = config.maxRows
  return {
    mode: mode === undefined ? 'report' : mode === 'report' || mode === 'off' ? mode : 'report',
    report: config.report ?? true,
    maxRows: typeof maxRows === 'number' && Number.isInteger(maxRows) && maxRows > 0 ? maxRows : DEFAULT_MAX_ROWS,
  }
}

/**
 * The presets the registry reported as unable to compose a Session.
 *
 * The registry marks a preset `broken` with a message, and that message may be
 * several lines: `diagnostic()` joins one line per unusable row. Empty or
 * whitespace-only messages are not failures, and a preset without a string `id`
 * cannot be named in a log line, so it is skipped rather than guessed at.
 * @param presets - the inventory as `compositionInventory()` returned it.
 * @returns one entry per broken preset, in inventory order.
 */
export function unusablePresets(presets: readonly PresetComposition[]): readonly BrokenPreset[] {
  const broken: BrokenPreset[] = []
  for (const preset of presets) {
    if (typeof preset?.id !== 'string') continue
    const message = preset.broken
    if (typeof message !== 'string') continue
    const lines = message.split('\n').map(line => line.trim()).filter(line => line !== '')
    if (lines.length === 0) continue
    const tally = preset.rows === undefined ? undefined : tallyRows(preset.rows)
    broken.push({
      id: preset.id,
      ...preset.name === undefined ? {} : { name: preset.name },
      isDefault: preset.isDefault === true,
      lines,
      ...tally === undefined ? {} : { tally },
    })
  }
  return broken
}

/**
 * Render a row tally as the short clause the report carries.
 * @param tally - what {@link tallyRows} counted.
 * @returns counts joined for one line, problems after the healthy total.
 */
export function formatTally(tally: RowTally): string {
  const parts: string[] = [`${tally.running} running`]
  if (tally.neverStarted > 0) parts.push(`${tally.neverStarted} never started`)
  if (tally.pending > 0) parts.push(`${tally.pending} waiting for a service`)
  if (tally.failed > 0) parts.push(`${tally.failed} failed`)
  if (tally.loading > 0) parts.push(`${tally.loading} loading`)
  if (tally.disposed > 0) parts.push(`${tally.disposed} disposed`)
  if (tally.unloading > 0) parts.push(`${tally.unloading} unloading`)
  if (tally.unknown > 0) parts.push(`${tally.unknown} in an unknown state`)
  if (tally.disabled > 0) parts.push(`${tally.disabled} disabled`)
  return parts.join(', ')
}

/**
 * Render what the audit found as the lines a deployment log will carry.
 *
 * One line per preset, so a reader sees every broken preset at once rather than
 * the first; the rows under each preset keep the registry's own wording, so a
 * rename the registry names stays named. A broken *default* preset is called
 * out because nothing can start at all in that deployment.
 * @param broken - what {@link unusablePresets} found.
 * @param settings - the resolved configuration, for the enumeration cap.
 * @returns the message to log; never empty when `broken` is non-empty.
 */
export function formatReport(broken: readonly BrokenPreset[], settings: Settings): string {
  const shown = broken.slice(0, settings.maxRows)
  const header = broken.length === 1
    ? 'preset-row-doctor: 1 agent preset cannot start'
    : `preset-row-doctor: ${broken.length} agent presets cannot start`
  const body: string[] = []
  for (const preset of shown) {
    const label = preset.name === undefined ? `"${preset.id}"` : `"${preset.id}" (${preset.name})`
    const marker = preset.isDefault ? ' [default]' : ''
    body.push(`  ${label}${marker}: ${preset.lines.join('; ')}`)
    if (preset.tally !== undefined) body.push(`    composition rows: ${formatTally(preset.tally)}`)
  }
  const omitted = broken.length - shown.length
  if (omitted > 0) body.push(`  … and ${omitted} more`)
  const trailer = broken.some(preset => preset.isDefault)
    ? '  The default preset cannot compose a Session: no new Session can start until it is fixed.'
    : '  A new Session fails on these rows; fix them before they are needed.'
  return [header, ...body, trailer].join('\n')
}

/** What the audit reads, so the rule can be driven without a cordis context. */
export interface AuditDeps {
  /** The registry's public inventory read, `ctx.agentPresets.compositionInventory()`. */
  readonly readInventory: () => Promise<readonly PresetComposition[]>
  /** Where the result goes. */
  readonly logger: {
    readonly warn: (message: string) => void
    readonly info: (message: string) => void
  }
}

/**
 * Read the roster once and report what cannot start.
 *
 * Fails open in two places, both deliberate: a message the registry did not mark
 * is not a failure, and a roster that throws is reported as unreadable rather
 * than as clean — the difference between "no preset is broken" and "nobody
 * looked" is the whole point of the plugin.
 * @param deps - the inventory read and the log sink.
 * @param settings - the resolved configuration.
 * @returns the broken presets, so a caller can act on them without re-reading.
 */
export async function auditOnce(deps: AuditDeps, settings: Settings): Promise<readonly BrokenPreset[]> {
  if (settings.mode === 'off') return []
  let presets: readonly PresetComposition[]
  try {
    presets = await deps.readInventory()
  } catch (error: unknown) {
    if (settings.report) {
      deps.logger.warn(`preset-row-doctor: the preset roster could not be read (${String(error)}); no row was checked`)
    }
    return []
  }
  const broken = unusablePresets(presets)
  if (broken.length === 0) {
    if (settings.report) deps.logger.info(`preset-row-doctor: ${presets.length} agent preset(s) start cleanly`)
    return broken
  }
  deps.logger.warn(formatReport(broken, settings))
  return broken
}

/**
 * Run the audit later, never inside the caller's own activation.
 *
 * The scheduling is a parameter because the deferral is the load-bearing part:
 * a test can prove the roster is not read synchronously, which a real timer
 * alone would not show.
 * @param deps - the inventory read and the log sink.
 * @param settings - the resolved configuration.
 * @param schedule - how to defer; defaults to the next timer tick.
 */
export function scheduleAudit(
  deps: AuditDeps,
  settings: Settings,
  schedule: (task: () => void) => unknown = task => setTimeout(task, 0),
): void {
  schedule(() => { void auditOnce(deps, settings) })
}

/** Cordis services this plugin reads. Declared, because an undeclared read throws. */
export const inject = ['agentPresets']

export const name = 'preset-row-doctor'

/**
 * Install the boot audit for as long as this plugin is mounted.
 * @param ctx - the plugin context; `agentPresets` must be available (see {@link inject}).
 * @param config - what the loader entry passed.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const settings = normalizeConfig(config)
  if (settings.mode === 'off') return
  ctx.effect(() => {
    let disposed = false
    const deps: AuditDeps = {
      readInventory: () => ctx.agentPresets.compositionInventory(),
      logger: { warn: message => ctx.logger.warn(message), info: message => ctx.logger.info(message) },
    }
    const run = async (): Promise<void> => {
      if (disposed) return
      // The roster's own diagnostic waits for the Host loader tree to settle, so
      // a reader that runs mid-boot would wait on itself. Waiting here is the
      // same settlement seen from the other side.
      const loader = ctx.get('loader') as { await: () => Promise<void> } | undefined
      if (loader !== undefined) await loader.await()
      if (disposed) return
      await auditOnce(deps, settings)
    }
    const timer = setTimeout(() => {
      void run().catch((error: unknown) => {
        ctx.logger.warn(`preset-row-doctor: the boot audit did not finish (${String(error)}); no row was reported`)
      })
    }, 0)
    // An audit is not a reason to keep a process alive.
    const unrefable = timer as unknown as { unref?: () => void }
    if (typeof unrefable.unref === 'function') unrefable.unref()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  })
}

export default { name, inject, apply }
