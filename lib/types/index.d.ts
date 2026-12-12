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
 * The part of one roster row this plugin reads.
 *
 * Structural rather than imported: `AgentPreset` is a type-only import from a
 * package this plugin does not depend on at runtime, and the plugin reads three
 * fields of it.
 */
export interface PresetRow {
    readonly id: string;
    readonly name?: string;
    readonly broken?: string;
}
/** One preset the registry could not start, with the lines it reported. */
export interface BrokenPreset {
    readonly id: string;
    readonly name?: string;
    readonly lines: readonly string[];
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
export declare function normalizeConfig(config?: Config): Settings;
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
export declare function brokenRows(presets: readonly PresetRow[]): readonly BrokenPreset[];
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
export declare function formatReport(broken: readonly BrokenPreset[], settings: Settings): string;
/** What the audit reads, so the rule can be driven without a cordis context. */
export interface AuditDeps {
    /** The registry's public roster read, `ctx.agentPresets.list()`. */
    readonly listPresets: () => Promise<readonly PresetRow[]>;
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
 * @param deps - the roster read and the log sink.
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
 * @param deps - the roster read and the log sink.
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