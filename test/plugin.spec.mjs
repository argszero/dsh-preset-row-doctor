/**
 * The mounted plugin, measured through the context it is given.
 *
 * The case that motivated the plugin is first: a deployment whose preset roster
 * contains a row that never started says so at boot, before any Session asks.
 *
 * @module test/plugin
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import * as plugin from '../lib/index.js'

/** Wait past the plugin's own deferral, on a real timer rather than microtasks. */
async function settle() {
  // `setImmediate` rounds do not guarantee the timers phase has run, and the
  // plugin defers with `setTimeout(0)`: a helper that only turned the microtask
  // queue would let the cancellation case pass because no timer had fired yet,
  // which is the failure mode this file exists to rule out.
  await new Promise(resolve => setTimeout(resolve, 20))
}

/**
 * A context holding exactly what the plugin reads.
 * @param inventory - what the inventory read returns.
 * @param order - receives a note per call, so ordering is visible.
 */
function fakeContext(inventory, order = []) {
  const lines = []
  const ctx = {
    effect(fn) {
      ctx.cleanups.push(fn())
    },
    cleanups: [],
    get(service) {
      if (service !== 'loader') return undefined
      return {
        await: async () => { order.push('loader.await') },
      }
    },
    agentPresets: {
      compositionInventory: async () => { order.push('compositionInventory'); return inventory },
    },
    logger: {
      warn: message => lines.push({ level: 'warn', message }),
      info: message => lines.push({ level: 'info', message }),
    },
  }
  return { ctx, lines, order }
}

/** One live composition: a running row, plus the row the case is about. */
function mounted(...rest) {
  return [{ entryId: 'persona', moduleName: '@deepseek-ai/dsh-persona', enabled: true, fiberState: 2 }, ...rest]
}

describe('the reported gap', () => {
  it('reports a preset that cannot start, without a Session being created', async () => {
    const { ctx, lines } = fakeContext([{
      id: 'standard',
      name: 'Standard',
      isDefault: true,
      broken: 'tool-office (@deepseek-ai/dsh-tool-office): never started',
      rows: mounted({ entryId: 'tool-office', moduleName: '@deepseek-ai/dsh-tool-office', enabled: true }),
    }])
    plugin.apply(ctx, {})
    await settle()
    assert.equal(lines.length, 1)
    assert.equal(lines[0].level, 'warn')
    assert.match(lines[0].message, /"standard" \(Standard\) \[default\]: tool-office/)
    assert.match(lines[0].message, /never started/)
    assert.match(lines[0].message, /composition rows: 1 running, 1 never started/)
    assert.match(lines[0].message, /no new Session can start/)
  })

  it('reads the inventory only after the loader tree has settled, and only once', async () => {
    const { ctx, order } = fakeContext([])
    plugin.apply(ctx, {})
    await settle()
    assert.deepEqual(order, ['loader.await', 'compositionInventory'])
  })
})

describe('a clean deployment', () => {
  it('logs one line at info and nothing at warn', async () => {
    const { ctx, lines } = fakeContext([{ id: 'standard' }, { id: 'chat' }])
    plugin.apply(ctx, {})
    await settle()
    assert.deepEqual(lines.map(line => line.level), ['info'])
    assert.match(lines[0].message, /2 agent preset\(s\) start cleanly/)
  })

  it('can be told not to log the clean result', async () => {
    const { ctx, lines } = fakeContext([{ id: 'standard' }])
    plugin.apply(ctx, { report: false })
    await settle()
    assert.deepEqual(lines, [])
  })
})

describe('the deferral', () => {
  it('has not read the roster by the time apply() returns', () => {
    const { ctx, order } = fakeContext([])
    plugin.apply(ctx, {})
    assert.deepEqual(order, [], 'the audit is scheduled, not run inside activation')
  })

  it('is cancelled when the row is disposed before the audit runs', async () => {
    const { ctx, order } = fakeContext([])
    plugin.apply(ctx, {})
    for (const cleanup of ctx.cleanups) cleanup()
    await settle()
    assert.deepEqual(order, [])
  })

  it('is cancelled when the row is disposed while the settlement is still pending', async () => {
    // The other half of the cancellation, and the one a timer cannot do for us:
    // by the time the settlement resolves the deferral is long gone, so only the
    // flag read after the await stops the roster from being read.
    const order = []
    const lines = []
    let release
    const pending = new Promise(resolve => { release = resolve })
    const ctx = {
      cleanups: [],
      effect(fn) { ctx.cleanups.push(fn()) },
      get(service) {
        return service === 'loader'
          ? { await: async () => { order.push('loader.await'); await pending } }
          : undefined
      },
      agentPresets: { compositionInventory: async () => { order.push('compositionInventory'); return [] } },
      logger: { warn: message => lines.push(message), info: message => lines.push(message) },
    }
    plugin.apply(ctx, {})
    await settle()
    assert.deepEqual(order, ['loader.await'], 'the audit is waiting on the settlement')
    for (const cleanup of ctx.cleanups) cleanup()
    release()
    await settle()
    assert.deepEqual(order, ['loader.await'], 'a disposed row stops before reading the roster')
    assert.deepEqual(lines, [])
  })
})

describe('mode off', () => {
  it('mounts nothing at all', async () => {
    const { ctx, order } = fakeContext([])
    plugin.apply(ctx, { mode: 'off' })
    await settle()
    assert.deepEqual(order, [])
    assert.deepEqual(ctx.cleanups, [], 'no effect is installed')
  })
})
