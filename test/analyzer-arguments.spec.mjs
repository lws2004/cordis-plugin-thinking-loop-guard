/**
 * Fixture tests for the analyzer's tool-call argument channel.
 *
 * Discussion #14925's reporters have the session file: one `generate_image` call
 * streamed 44,791 argument deltas over nearly fifteen minutes, ~97% of them from
 * five cycling fragments, and never formed JSON. `0.5.0` added the breaker that
 * cuts it — and left the offline analyzer unanswerable for that channel, so the
 * tool said "0 call(s) would be cut" about the exact shape the release was built
 * for. The plugin's own contract (README, "Analyzing a session offline") is that
 * every shipped rule is answered here in the same release; these arms hold it.
 *
 * The first two arms fail on `0.5.0`'s analyzer on their own assertions
 * (`argumentBreak` reports `null`), not on a missing symbol.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Config } from '../lib/index.js'

const ANALYZER = fileURLToPath(new URL('../tools/analyze-session.mjs', import.meta.url))

/** The five fragments #14925 reports, in the reported order. */
const FRAGMENTS = ['{"pro', 'mpt": "', 'a cat', '", "siz', 'e": 1}']

const scratchDirs = []
process.on('exit', () => {
  for (const dir of scratchDirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
})

function writeSession(lines) {
  const dir = mkdtempSync(join(tmpdir(), 'tlg-args-'))
  scratchDirs.push(dir)
  const file = join(dir, 'session.jsonl')
  writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n')
  return file
}

function run(file, extra = []) {
  const out = execFileSync(
    process.execPath,
    [ANALYZER, file, '--json', '--min-chars', '8', '--threshold', '2', ...extra],
    { encoding: 'utf8' },
  )
  return JSON.parse(out)
}

/** One v1 chunk event, so a fixture can address a specific tool-call block. */
function delta(turn, step, index, text, name) {
  return {
    type: 'assistant/chunk',
    seq: 0,
    time: 0,
    data: { turn, step, chunk: { type: 'tool-call-delta', index, name, argumentsDelta: text } },
  }
}

test('analyzer flags a call whose tool arguments cycle, which no other breaker sees', () => {
  // The packed v2 shape: 120 deltas drawn from the five reported fragments.
  const args = Array.from({ length: 120 }, (_, i) => [i, FRAGMENTS[i % FRAGMENTS.length]])
  const file = writeSession([
    { type: 'assistant/attempt', seq: 0, time: 0, data: { turn: 2, step: 6, stream: [
      { type: 'tool-call-chunks', time0: 0, args },
    ] } },
  ])
  const { steps } = run(file)
  assert.equal(steps.length, 1)
  assert.equal(steps[0].argumentChars, args.reduce((sum, [, text]) => sum + text.length, 0), 'every argument delta is read')
  assert.notEqual(steps[0].argumentBreak, null, 'the argument rule must judge this call')
  assert.equal(steps[0].wouldBreakBy, 'repeating-tool-arguments')
  assert.equal(steps[0].wouldBreak, true)
  // The three rules that existed before it are all blind to this channel.
  assert.equal(steps[0].repeatedRun, 0)
  assert.equal(steps[0].cycleSpan, 0)
  assert.equal(steps[0].reasoningCycleSpan, 0)
})

test('analyzer reads the argument shape from v1 events and keeps the block index and tool name', () => {
  const lines = []
  for (let i = 0; i < 120; i++) lines.push(delta(3, 1, 5, FRAGMENTS[i % FRAGMENTS.length], 'generate_image'))
  const { steps } = run(writeSession(lines))
  assert.equal(steps[0].wouldBreakBy, 'repeating-tool-arguments')
  assert.equal(steps[0].argumentBreak.index, 5, 'the block index is what makes a parallel sibling separable')
  assert.equal(steps[0].argumentBreak.name, 'generate_image')
})

test('analyzer does not flag a legitimate large argument payload', () => {
  const lines = []
  for (let i = 0; i < 400; i++) lines.push(delta(0, 0, 0, `"k${i}": "value number ${i} with distinct content",\n`, 'write'))
  const { steps } = run(writeSession(lines))
  assert.equal(steps[0].argumentBreak, null)
  assert.equal(steps[0].wouldBreak, false)
  assert.ok(steps[0].argumentChars > 10000, 'the control must genuinely reach the size where a budget rule could apply')
})

test('two parallel tool calls are judged separately, and the stuck one is named', () => {
  const lines = []
  for (let i = 0; i < 120; i++) {
    lines.push(delta(0, 0, 0, FRAGMENTS[i % FRAGMENTS.length], 'generate_image'))
    lines.push(delta(0, 0, 1, `"k${i}": "value number ${i} with distinct content",\n`, 'write'))
  }
  const { steps } = run(writeSession(lines))
  assert.equal(steps[0].wouldBreakBy, 'repeating-tool-arguments')
  assert.equal(steps[0].argumentBreak.index, 0, 'only the stuck block trips')
  assert.equal(steps[0].argumentBreak.name, 'generate_image')
})

test('the argument budget is a separate rule and reports itself as such', () => {
  const lines = []
  for (let i = 0; i < 40; i++) lines.push(delta(0, 0, 0, `"k${i}": "distinct value ${i}",\n`, 'write'))
  const { steps } = run(writeSession(lines), ['--max-tool-argument', '64'])
  assert.equal(steps[0].wouldBreakBy, 'tool-argument-budget')
  assert.equal(steps[0].argumentBreak.rule, 'tool-argument-budget')
})

/**
 * The drift guard, and the reason this file exists as much as the arms above.
 *
 * `0.5.0` shipped three schema keys the tool never learned, and nothing caught it
 * because no test compared the two lists. Every numeric key the schema resolves
 * is a decision threshold, so each must be answerable here at the same default;
 * `pollMs`/`graceMs` are excluded because they are runtime scheduling, not a
 * rule. A key added to the schema and forgotten here now fails this test by name.
 */
test("the analyzer's defaults match the plugin's for every numeric rule", () => {
  const file = writeSession([
    { type: 'assistant/attempt', seq: 0, time: 0, data: { turn: 0, step: 0, stream: [
      { type: 'text-chunks', time0: 0, texts: [[0, 'a healthy call']] },
    ] } },
  ])
  const printed = JSON.parse(execFileSync(process.execPath, [ANALYZER, file, '--json'], { encoding: 'utf8' })).config
  const schema = Config({})
  const scheduling = new Set(['pollMs', 'graceMs'])
  for (const [key, value] of Object.entries(schema)) {
    if (typeof value !== 'number') continue
    if (scheduling.has(key)) continue
    assert.ok(key in printed, `the analyzer must carry ${key}, which the schema resolves to ${value}`)
    assert.equal(printed[key], value, `the analyzer's ${key} must equal the plugin default`)
  }
})
