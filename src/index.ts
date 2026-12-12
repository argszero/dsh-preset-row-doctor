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
 * boot. This plugin calls the public roster method once, after the Host loader
 * tree settles, and logs every preset the registry marked `broken` — one line
 * per preset, naming the rows it could not start.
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
 * The part of one roster row this plugin reads.
 *
 * Structural rather than imported: `AgentPreset` is a type-only import from a
 * package this plugin does not depend on at runtime, and the plugin reads three
 * fields of it.
 */
export interface PresetRow {
  readonly id: string
  readonly name?: string
  readonly broken?: string
}

/** One preset the registry could not start, with the lines it reported. */
export interface BrokenPreset {
  readonly id: string
  readonly name?: string
  readonly lines: readonly string[]
}

/** How many broken presets one log line names before it stops enumerating. */
const DEFAULT_MAX_ROWS = 20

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
 * The presets the registry reported as unstartable.
 *
 * The registry marks a preset `broken` with a message, and that message may be
 * several lines: `diagnostic()` joins one line per unusable row. Empty or
 * whitespace-only messages are not failures, and a row without a string `id`
 * cannot be named in a log line, so it is skipped rather than guessed at.
 * @param presets - the roster as `list()` returned it.
 * @returns one entry per broken preset, in roster order.
 */
export function brokenRows(presets: readonly PresetRow[]): readonly BrokenPreset[] {
  const broken: BrokenPreset[] = []
  for (const row of presets) {
    if (typeof row?.id !== 'string') continue
    const message = row.broken
    if (typeof message !== 'string') continue
    const lines = message.split('\n').map(line => line.trim()).filter(line => line !== '')
    if (lines.length === 0) continue
    broken.push({ id: row.id, ...row.name === undefined ? {} : { name: row.name }, lines })
  }
  return broken
}

/**
 * Render what the audit found as the lines a deployment log will carry.
 *
 * One line per preset, so a reader sees every broken preset at once rather than
 * the first; the rows under each preset keep the registry's own wording, so a
 * rename the registry names stays named.
 * @param broken - what {@link brokenRows} found.
 * @param settings - the resolved configuration, for the enumeration cap.
 * @returns the message to log; never empty when `broken` is non-empty.
 */
export function formatReport(broken: readonly BrokenPreset[], settings: Settings): string {
  const shown = broken.slice(0, settings.maxRows)
  const header = broken.length === 1
    ? 'preset-row-doctor: 1 agent preset cannot start'
    : `preset-row-doctor: ${broken.length} agent presets cannot start`
  const body = shown.map(preset => {
    const label = preset.name === undefined ? `"${preset.id}"` : `"${preset.id}" (${preset.name})`
    return `  ${label}: ${preset.lines.join('; ')}`
  })
  const omitted = broken.length - shown.length
  if (omitted > 0) body.push(`  … and ${omitted} more`)
  return [header, ...body, '  A new Session fails on these rows; fix them before they are needed.'].join('\n')
}

/** What the audit reads, so the rule can be driven without a cordis context. */
export interface AuditDeps {
  /** The registry's public roster read, `ctx.agentPresets.list()`. */
  readonly listPresets: () => Promise<readonly PresetRow[]>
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
 * @param deps - the roster read and the log sink.
 * @param settings - the resolved configuration.
 * @returns the broken presets, so a caller can act on them without re-reading.
 */
export async function auditOnce(deps: AuditDeps, settings: Settings): Promise<readonly BrokenPreset[]> {
  if (settings.mode === 'off') return []
  let presets: readonly PresetRow[]
  try {
    presets = await deps.listPresets()
  } catch (error: unknown) {
    if (settings.report) {
      deps.logger.warn(`preset-row-doctor: the preset roster could not be read (${String(error)}); no row was checked`)
    }
    return []
  }
  const broken = brokenRows(presets)
  if (broken.length === 0) {
    if (settings.report) deps.logger.info(`preset-row-doctor: ${presets.length} agent preset(s) start cleanly`)
    return broken
  }
  if (settings.report || broken.length > 0) deps.logger.warn(formatReport(broken, settings))
  return broken
}

/**
 * Run the audit later, never inside the caller's own activation.
 *
 * The scheduling is a parameter because the deferral is the load-bearing part:
 * a test can prove the roster is not read synchronously, which a real timer
 * alone would not show.
 * @param deps - the roster read and the log sink.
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
      listPresets: () => ctx.agentPresets.list(),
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
