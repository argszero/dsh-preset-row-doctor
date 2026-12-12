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

import { auditOnce, brokenRows, formatReport, normalizeConfig, scheduleAudit } from '../lib/index.js'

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

describe('brokenRows', () => {
  it('takes the presets the registry marked, and leaves the clean ones alone', () => {
    const broken = brokenRows([
      { id: 'standard', broken: 'tool-office (@deepseek-ai/dsh-tool-office): never started' },
      { id: 'chat' },
      { id: 'minimal', broken: 'a\nb' },
    ])
    assert.deepEqual(broken.map(preset => preset.id), ['standard', 'minimal'])
    assert.deepEqual(broken[0].lines, ['tool-office (@deepseek-ai/dsh-tool-office): never started'])
    assert.deepEqual(broken[1].lines, ['a', 'b'], 'a multi-row diagnostic keeps one line per row')
  })

  it('does not read an empty message as a failure', () => {
    // `broken: ''` is a field the registry did not fill, not a preset that
    // failed: reporting it would invent a defect.
    assert.deepEqual(brokenRows([{ id: 'a', broken: '' }, { id: 'b', broken: '  \n ' }]), [])
  })

  it('skips a row it could not name in a log line', () => {
    assert.deepEqual(brokenRows([{ broken: 'x' }, null, { id: 'c', broken: 'y' }]).map(preset => preset.id), ['c'])
  })
})

describe('formatReport', () => {
  it('says how many presets cannot start, and what each one reported', () => {
    const settings = normalizeConfig({})
    const text = formatReport(brokenRows([
      { id: 'standard', name: 'Standard', broken: 'tool-office: never started' },
    ]), settings)
    assert.match(text, /1 agent preset cannot start/)
    assert.match(text, /"standard" \(Standard\): tool-office: never started/)
    assert.match(text, /A new Session fails on these rows/)
  })

  it('counts in the plural, and keeps the registry wording', () => {
    const settings = normalizeConfig({})
    const text = formatReport(brokenRows([
      { id: 'a', broken: 'x' },
      { id: 'b', broken: 'y' },
    ]), settings)
    assert.match(text, /2 agent presets cannot start/)
    assert.match(text, /"a": x/)
    assert.match(text, /"b": y/)
  })

  it('stops enumerating at the cap, and says how many it left out', () => {
    const settings = normalizeConfig({ maxRows: 1 })
    const text = formatReport(brokenRows([
      { id: 'a', broken: 'x' },
      { id: 'b', broken: 'y' },
      { id: 'c', broken: 'z' },
    ]), settings)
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
      { listPresets: async () => [{ id: 'standard', broken: 'tool-office: never started' }], logger },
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
      { listPresets: async () => [{ id: 'a' }, { id: 'b' }], logger },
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
      { listPresets: async () => { throw new Error('registry unavailable') }, logger },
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
      { listPresets: async () => { reads += 1; return [] }, logger },
      normalizeConfig({ mode: 'off' }),
    )
    assert.deepEqual(broken, [])
    assert.equal(reads, 0)
    assert.deepEqual(lines, [])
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
      { listPresets: async () => { reads += 1; return [] }, logger },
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
