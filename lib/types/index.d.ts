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
import type { Context } from '@deepseek-ai/cordis';
/** What the boot audit does with what it finds. */
export type DoctorMode = 
/** Log one line per broken preset, and one line when every preset is clean. */
'report'
/** Mount nothing: no roster read, no log line. */
 | 'off';
/** The configuration a loader entry may pass. Every field is optional. */
export interface Config {
    /** What to do with the audit result; see {@link DoctorMode}. Default `'report'`. */
    mode?: DoctorMode;
    /** Whether to log the clean result too. Default `true`; a broken row is logged either way. */
    report?: boolean;
    /** How many broken presets one log line may enumerate before it summarizes. Default 20. */
    maxRows?: number;
}
/** The resolved configuration: every field carries its default. */
export interface Settings {
    readonly mode: DoctorMode;
    readonly report: boolean;
    readonly maxRows: number;
}
/**
 * One row of a preset's composition, as far as this plugin reads it.
 *
 * Structural rather than imported: the shape below is the part of the
 * registry's `AgentPresetCompositionRow` this plugin consumes, so a registry
 * that grows a field does not break the build.
 */
export interface CompositionRow {
    readonly entryId?: string | null;
    readonly moduleName?: string;
    /** `'conditional'` when a `!!js` `disabled` expression could not be evaluated. */
    readonly enabled?: boolean | 'conditional';
    /** Root-fiber state; absent when the row never started or was never mounted. */
    readonly fiberState?: number;
}
/** One preset as the registry's composition inventory reports it. */
export interface PresetComposition {
    readonly id: string;
    readonly name?: string;
    /** Whether a Session naming no preset composes this one. */
    readonly isDefault?: boolean;
    /** Why this preset cannot compose a Session; absent when it can. */
    readonly broken?: string;
    readonly rows?: readonly CompositionRow[];
}
/**
 * A row's state in words.
 *
 * `never-started` is the absent state, not a zero: `mountedCompositionRows`
 * omits `fiberState` when `entry.fiber` is undefined, which is exactly the row
 * the registry reports as "never started".
 */
export type RowState = 'running' | 'never-started' | 'pending' | 'loading' | 'failed' | 'disposed' | 'unloading' | 'unknown';
/** How many rows of one composition are in each state. */
export interface RowTally {
    readonly running: number;
    readonly neverStarted: number;
    readonly pending: number;
    readonly loading: number;
    readonly failed: number;
    readonly disposed: number;
    readonly unloading: number;
    readonly unknown: number;
    /** Rows the composition disables: skipped by the registry's audit by design. */
    readonly disabled: number;
}
/** One preset the registry could not compose, with what the inventory adds. */
export interface BrokenPreset {
    readonly id: string;
    readonly name?: string;
    /** True when a Session naming no preset would compose this one. */
    readonly isDefault: boolean;
    /** The registry's own diagnostic, one line per unusable row. */
    readonly lines: readonly string[];
    /** Row states, present only when the composition is actually mounted. */
    readonly tally?: RowTally;
}
/**
 * The state of one composition row, in words.
 * @param row - one inventory row.
 * @returns the state; `never-started` when the row carries no fiber at all.
 */
export declare function rowState(row: CompositionRow): RowState;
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
export declare function tallyRows(rows: readonly CompositionRow[]): RowTally | undefined;
/**
 * Resolve a loader entry's configuration.
 *
 * A misspelled `mode` falls back to `'report'` rather than `'off'`: a deployment
 * that typed its intent wrong gets the audit, which is the side of the mistake
 * that costs a log line rather than the silence this plugin exists to remove.
 * @param config - what the entry passed.
 * @returns the settings every other function reads.
 */
export declare function normalizeConfig(config?: Config): Settings;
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
export declare function unusablePresets(presets: readonly PresetComposition[]): readonly BrokenPreset[];
/**
 * Render a row tally as the short clause the report carries.
 * @param tally - what {@link tallyRows} counted.
 * @returns counts joined for one line, problems after the healthy total.
 */
export declare function formatTally(tally: RowTally): string;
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
export declare function formatReport(broken: readonly BrokenPreset[], settings: Settings): string;
/** What the audit reads, so the rule can be driven without a cordis context. */
export interface AuditDeps {
    /** The registry's public inventory read, `ctx.agentPresets.compositionInventory()`. */
    readonly readInventory: () => Promise<readonly PresetComposition[]>;
    /** Where the result goes. */
    readonly logger: {
        readonly warn: (message: string) => void;
        readonly info: (message: string) => void;
    };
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
export declare function auditOnce(deps: AuditDeps, settings: Settings): Promise<readonly BrokenPreset[]>;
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
export declare function scheduleAudit(deps: AuditDeps, settings: Settings, schedule?: (task: () => void) => unknown): void;
/** Cordis services this plugin reads. Declared, because an undeclared read throws. */
export declare const inject: string[];
export declare const name = "preset-row-doctor";
/**
 * Install the boot audit for as long as this plugin is mounted.
 * @param ctx - the plugin context; `agentPresets` must be available (see {@link inject}).
 * @param config - what the loader entry passed.
 */
export declare function apply(ctx: Context, config?: Config): void;
declare const _default: {
    name: string;
    inject: string[];
    apply: typeof apply;
};
export default _default;
//# sourceMappingURL=index.d.ts.map