/**
 * Tool-argument repetition breaker — the discussion #14925 shape.
 *
 * #14925 is one `generate_image` call that streamed 44,791 argument deltas over
 * nearly 15 minutes, ~97% of them from the same five short fragments: the
 * arguments never formed JSON, the tool never ran, and the turn died when the
 * provider dropped the stream. Nothing in 0.4.2 could reach it — the visible
 * breaker never receives a `tool-call-delta`, the reasoning breaker never
 * receives one either, and the per-call detector only judges a call after it
 * ends, which this one never did.
 *
 * Every arm here runs against the built `lib/index.js`, so these also pin the
 * shipped artifact.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ToolArgumentBreaker } from '../lib/index.js'

/** The resolved settings the breaker reads; only these three knobs matter to it. */
const CONFIG = {
  maxToolArgumentChars: 0,
  maxRepeatedArgumentCycleChars: 64,
  minRepeatedArgumentCycleChars: 256,
}

/**
 * Feed one block's deltas until a rule fires.
 *
 * @returns the trip, or `undefined` when the whole run stayed healthy.
 */
function feed(breaker, index, deltas, name = 'generate_image') {
  for (const argumentsDelta of deltas) {
    const trip = breaker.push({ index, name, argumentsDelta })
    if (trip !== undefined) return trip
  }
  return undefined
}

test('the reported shape — five short fragments cycling — is cut and names the tool', () => {
  const breaker = new ToolArgumentBreaker(CONFIG)
  const fragments = ['{"pro', 'mpt": "', 'a cat', '", "siz', 'e": 1}']
  const deltas = Array.from({ length: 80 }, (_, i) => fragments[i % fragments.length])
  const trip = feed(breaker, 0, deltas)
  assert.ok(trip, 'a cycled argument stream must trip')
  assert.equal(trip.rule, 'repeating-tool-arguments')
  assert.equal(trip.name, 'generate_image', 'the diagnostic has to be able to name the tool')
  assert.equal(trip.index, 0)
  assert.ok(trip.chars >= CONFIG.minRepeatedArgumentCycleChars)
})

test('a legitimate large argument payload is never cut', () => {
  const breaker = new ToolArgumentBreaker(CONFIG)
  // A big `write`: thousands of characters, every row distinct — the shape the
  // rule must not mistake for a loop, and the reason exactness was chosen.
  const body = Array.from({ length: 400 }, (_, i) => `"row${i}": ${i * 7 + 3},`).join('')
  assert.ok(body.length > 4000, 'the control payload has to be big enough to reach the floor')
  const deltas = body.match(/.{1,24}/gs) ?? []
  assert.equal(feed(breaker, 0, deltas, 'write'), undefined)
})

test('two parallel tool calls are judged separately', () => {
  const breaker = new ToolArgumentBreaker(CONFIG)
  const cycle = ['{"a":', ' 1}', '{"a":', ' 1}']
  let trip
  for (let i = 0; i < 120; i++) {
    trip ??= breaker.push({ index: 0, name: 'generate_image', argumentsDelta: cycle[i % cycle.length] })
    breaker.push({ index: 1, name: 'read', argumentsDelta: `{"path": "/tmp/f${i}.txt", "n": ${i}}` })
  }
  assert.ok(trip, 'the stuck call must trip even though its sibling keeps progressing')
  assert.equal(trip.index, 0, 'the trip must name the call that is stuck, not the other one')
})

test('the argument budget fires when a deployment sets one, and names the tool', () => {
  const breaker = new ToolArgumentBreaker({
    ...CONFIG, maxRepeatedArgumentCycleChars: 0, maxToolArgumentChars: 64,
  })
  const deltas = Array.from({ length: 20 }, (_, i) => `"k${i}": ${i},`)
  const trip = feed(breaker, 2, deltas, 'present')
  assert.ok(trip, 'a configured budget must bound one call')
  assert.equal(trip.rule, 'tool-argument-budget')
  assert.equal(trip.index, 2)
  assert.equal(trip.name, 'present')
  assert.ok(trip.chars > 64)
})

test('an unset budget never cuts a call, however long the arguments run', () => {
  const breaker = new ToolArgumentBreaker({ ...CONFIG, maxRepeatedArgumentCycleChars: 0 })
  const deltas = Array.from({ length: 2000 }, (_, i) => `"k${i}": ${i},`)
  assert.equal(feed(breaker, 0, deltas, 'write'), undefined, 'the default must not abort a legitimate call')
})

test('both rules off means nothing is observed at all', () => {
  const breaker = new ToolArgumentBreaker({
    maxToolArgumentChars: 0, maxRepeatedArgumentCycleChars: 0, minRepeatedArgumentCycleChars: 256,
  })
  const cycle = ['x', 'y']
  const deltas = Array.from({ length: 600 }, (_, i) => cycle[i % cycle.length])
  assert.equal(feed(breaker, 0, deltas), undefined)
})
