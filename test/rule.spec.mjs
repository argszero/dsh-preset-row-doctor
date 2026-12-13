/**
 * The audit as a value: what it reports, what it refuses to call a failure, and
 * when it runs.
 *
 * These tests drive the pure functions and `auditOnce` directly — no cordis, no
 * registry, no timers — so a failure names the decision rather than a mount.
 * `test/plugin.spec.mjs` then proves the same decisions are what a mounted row
 * does to a real context.
 *
 * @module test/rule
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  auditOnce, formatReport, formatTally, normalizeConfig, rowState, scheduleAudit, tallyRows, unusablePresets,
} from '../lib/index.js'

/** A logger that keeps what it was told, in order. */
function recorder() {
  const lines = []
  return {
    lines,
    logger: {
      warn: message => lines.push({ level: 'warn', message }),
      info: message => lines.push({ level: 'info', message }),
    },
  }
}

/** A live composition: one row running, and whatever else the case needs. */
function mounted(...rest) {
  return [{ entryId: 'persona', moduleName: '@deepseek-ai/dsh-persona', enabled: true, fiberState: 2 }, ...rest]
}

describe('normalizeConfig', () => {
  it('reports by default, and logs the clean result too', () => {
    const settings = normalizeConfig({})
    assert.equal(settings.mode, 'report')
    assert.equal(settings.report, true)
    assert.equal(settings.maxRows, 20)
  })

  it('reads a misspelled mode as report, not as off', () => {
    // The side of the mistake that costs a log line, rather than the silence
    // this plugin exists to remove.
    assert.equal(normalizeConfig({ mode: 'reprot' }).mode, 'report')
    assert.equal(normalizeConfig({ mode: 'off' }).mode, 'off')
  })

  it('drops an enumeration cap that would name nothing', () => {
    assert.equal(normalizeConfig({ maxRows: 0 }).maxRows, 20)
    assert.equal(normalizeConfig({ maxRows: -3 }).maxRows, 20)
    assert.equal(normalizeConfig({ maxRows: 2.5 }).maxRows, 20)
    assert.equal(normalizeConfig({ maxRows: 5 }).maxRows, 5)
  })
})

describe('rowState', () => {
  it('reads an absent fiber as never started, and every Cordis state by name', () => {
    // `mountedCompositionRows` omits `fiberState` when `entry.fiber` is
    // undefined, which is the row the registry reports as "never started".
    assert.equal(rowState({}), 'never-started')
    assert.equal(rowState({ fiberState: undefined }), 'never-started')
    assert.equal(rowState({ fiberState: 0 }), 'pending')
    assert.equal(rowState({ fiberState: 1 }), 'loading')
    assert.equal(rowState({ fiberState: 2 }), 'running')
    assert.equal(rowState({ fiberState: 3 }), 'failed')
    assert.equal(rowState({ fiberState: 4 }), 'disposed')
    assert.equal(rowState({ fiberState: 5 }), 'unloading')
  })

  it('does not invent a state for a number it does not know', () => {
    assert.equal(rowState({ fiberState: 99 }), 'unknown')
  })
})

describe('tallyRows', () => {
  it('counts states, and refuses to tally a composition that is not mounted', () => {
    assert.equal(
      formatTally(tallyRows(mounted({ fiberState: 0 }, { fiberState: 3 }))),
      '1 running, 1 waiting for a service, 1 failed',
    )
    // Only declared rows: nothing mounted, so a tally would claim every row
    // "never started" and say nothing true about the deployment.
    assert.equal(tallyRows([{ entryId: 'a', moduleName: 'x' }]), undefined)
    assert.equal(tallyRows([]), undefined)
  })

  it('counts a disabled row apart, because the audit skips it by design', () => {
    const tally = tallyRows(mounted({ enabled: false }))
    assert.equal(tally.disabled, 1)
    assert.equal(tally.neverStarted, 0)
  })

  it('does not count a conditional row as disabled', () => {
    // `'conditional'` means a `!!js` expression could not be evaluated outside
    // a mount — not that the row is off.
    assert.equal(tallyRows(mounted({ enabled: 'conditional' })).neverStarted, 1)
  })
})

describe('unusablePresets', () => {
  it('takes the presets the registry marked, and leaves the clean ones alone', () => {
    const broken = unusablePresets([
      { id: 'standard', broken: 'tool-office (@deepseek-ai/dsh-tool-office): never started' },
      { id: 'chat' },
      { id: 'minimal', broken: 'a\nb' },
    ])
    assert.deepEqual(broken.map(preset => preset.id), ['standard', 'minimal'])
    assert.deepEqual(broken[0].lines, ['tool-office (@deepseek-ai/dsh-tool-office): never started'])
    assert.deepEqual(broken[1].lines, ['a', 'b'], 'a multi-row diagnostic keeps one line per row')
    assert.equal(broken[0].isDefault, false)
  })

  it('marks the preset a Session naming none would compose', () => {
    const broken = unusablePresets([{ id: 'standard', isDefault: true, broken: 'x' }])
    assert.equal(broken[0].isDefault, true)
  })

  it('does not read an empty message as a failure', () => {
    // `broken: ''` is a field the registry did not fill, not a preset that
    // failed: reporting it would invent a defect.
    assert.deepEqual(unusablePresets([{ id: 'a', broken: '' }, { id: 'b', broken: '  \n ' }]), [])
  })

  it('skips a preset it could not name in a log line', () => {
    assert.deepEqual(
      unusablePresets([{ broken: 'x' }, null, { id: 'c', broken: 'y' }]).map(preset => preset.id),
      ['c'],
    )
  })

  it('carries the tally only when the composition is mounted', () => {
    const [live] = unusablePresets([{ id: 'a', broken: 'x', rows: mounted({ fiberState: 3 }) }])
    assert.equal(formatTally(live.tally), '1 running, 1 failed')
    const [declared] = unusablePresets([{ id: 'a', broken: 'x', rows: [{ entryId: 'a', moduleName: 'y' }] }])
    assert.equal(declared.tally, undefined)
  })
})

describe('formatReport', () => {
  it('says how many presets cannot start, and what each one reported', () => {
    const text = formatReport(unusablePresets([
      { id: 'standard', name: 'Standard', broken: 'tool-office: never started' },
    ]), normalizeConfig({}))
    assert.match(text, /1 agent preset cannot start/)
    assert.match(text, /"standard" \(Standard\): tool-office: never started/)
    assert.match(text, /A new Session fails on these rows/)
    assert.doesNotMatch(text, /\[default\]/)
  })

  it('counts in the plural, and keeps the registry wording', () => {
    const text = formatReport(unusablePresets([
      { id: 'a', broken: 'x' },
      { id: 'b', broken: 'y' },
    ]), normalizeConfig({}))
    assert.match(text, /2 agent presets cannot start/)
    assert.match(text, /"a": x/)
    assert.match(text, /"b": y/)
  })

  it('names a broken default as the case where nothing can start', () => {
    const text = formatReport(unusablePresets([
      { id: 'standard', name: 'Standard', isDefault: true, broken: 'tool-office: never started' },
    ]), normalizeConfig({}))
    assert.match(text, /"standard" \(Standard\) \[default\]/)
    assert.match(text, /no new Session can start/)
    assert.doesNotMatch(text, /fix them before they are needed/)
  })

  it('reports the row tally under the preset, not in place of its diagnostic', () => {
    const text = formatReport(unusablePresets([
      { id: 'standard', isDefault: true, broken: 'tool-office: never started', rows: mounted({ fiberState: 3 }) },
    ]), normalizeConfig({}))
    assert.match(text, /"standard" \[default\]: tool-office: never started/)
    assert.match(text, /composition rows: 1 running, 1 failed/)
  })

  it('stops enumerating at the cap, and says how many it left out', () => {
    const text = formatReport(unusablePresets([
      { id: 'a', broken: 'x' },
      { id: 'b', broken: 'y' },
      { id: 'c', broken: 'z' },
    ]), normalizeConfig({ maxRows: 1 }))
    assert.match(text, /3 agent presets cannot start/)
    assert.match(text, /"a": x/)
    assert.doesNotMatch(text, /"b": y/)
    assert.match(text, /… and 2 more/)
  })
})

describe('auditOnce', () => {
  it('logs every broken preset once, at warn', async () => {
    const { lines, logger } = recorder()
    const broken = await auditOnce(
      { readInventory: async () => [{ id: 'standard', broken: 'tool-office: never started' }], logger },
      normalizeConfig({}),
    )
    assert.equal(broken.length, 1)
    assert.equal(lines.length, 1)
    assert.equal(lines[0].level, 'warn')
    assert.match(lines[0].message, /cannot start/)
  })

  it('says nothing at warn when every preset is clean, and names the count at info', async () => {
    const { lines, logger } = recorder()
    const broken = await auditOnce(
      { readInventory: async () => [{ id: 'a' }, { id: 'b' }], logger },
      normalizeConfig({}),
    )
    assert.deepEqual(broken, [])
    assert.deepEqual(lines.map(line => line.level), ['info'])
    assert.match(lines[0].message, /2 agent preset\(s\) start cleanly/)
  })

  it('reads a roster it cannot read as unread, never as clean', async () => {
    // The one distinction the plugin exists for: "no preset is broken" and
    // "nobody looked" must not print the same thing.
    const { lines, logger } = recorder()
    const broken = await auditOnce(
      { readInventory: async () => { throw new Error('registry unavailable') }, logger },
      normalizeConfig({}),
    )
    assert.deepEqual(broken, [])
    assert.equal(lines.length, 1)
    assert.equal(lines[0].level, 'warn')
    assert.match(lines[0].message, /could not be read/)
    assert.match(lines[0].message, /registry unavailable/)
    assert.doesNotMatch(lines[0].message, /clean/)
  })

  it('does not read the roster at all when the mode is off', async () => {
    const { lines, logger } = recorder()
    let reads = 0
    const broken = await auditOnce(
      { readInventory: async () => { reads += 1; return [] }, logger },
      normalizeConfig({ mode: 'off' }),
    )
    assert.deepEqual(broken, [])
    assert.equal(reads, 0)
    assert.deepEqual(lines, [])
  })

  it('logs a broken preset even when the clean result is turned off', async () => {
    const { lines, logger } = recorder()
    await auditOnce(
      { readInventory: async () => [{ id: 'a', broken: 'x' }], logger },
      normalizeConfig({ report: false }),
    )
    assert.deepEqual(lines.map(line => line.level), ['warn'])
  })
})

describe('scheduleAudit', () => {
  it('does not read the roster before the deferred task runs', async () => {
    // The deferral is the load-bearing part: the roster's own diagnostic waits
    // for the Host loader tree to settle, so a reader that ran inside its own
    // activation would wait on itself.
    const { logger } = recorder()
    const tasks = []
    let reads = 0
    scheduleAudit(
      { readInventory: async () => { reads += 1; return [] }, logger },
      normalizeConfig({}),
      task => { tasks.push(task) },
    )
    assert.equal(reads, 0, 'nothing is read synchronously')
    assert.equal(tasks.length, 1)
    tasks[0]()
    await Promise.resolve()
    assert.equal(reads, 1)
  })
})
