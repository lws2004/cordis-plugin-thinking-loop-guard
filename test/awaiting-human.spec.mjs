/**
 * Waiting-on-a-human: the guard must not talk over a prompt.
 *
 * Issue #4 asked for this after the `repeatRatio` false positive: when the guard
 * fires while the session is paused for a human — an approval prompt, or an
 * `ask_user_question` call the model has not got an answer to yet — the
 * correction is delivered into a turn that is waiting on that person. It
 * preempts the question and, in the `cancel` setting, can abort the step the
 * prompt belongs to.
 *
 * The wait is observable without injecting an interaction service. Both signals
 * are ordinary session events:
 *
 *   // packages/interaction/user-approval/src/index.ts — the audit pair, which
 *   // the service refuses to write outside one open turn
 *   session.append('approval/asked', { id, toolName, ...callId ? { callId } : {} })
 *   session.append('approval/decided', { id, outcome })
 *
 *   // packages/core/agent-loop/src/tool-calls.ts — a call, then later its result
 *   session.append('tool/call', { turn, step, callId: block.id, name, arguments })
 *   session.append('tool/result', { turn, step, message, ... })   // message.callId
 *
 * `ask_user_question` is registered by `packages/interaction/tool-ask-user`; in
 * its default `legacy` mode the call returns only after the human answers, so
 * "called with no result yet" IS "waiting on a human". (`timed` mode answers at
 * once and the reply arrives later, which the README states as a boundary.)
 *
 * What this file pins: the correction is held, the held correction is delivered
 * exactly once when the answer lands, and nothing is held when no prompt is
 * open — so the guard has not simply gone quiet.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { Config } from '../lib/index.js'
import * as plugin from '../lib/index.js'

/** A minimal Cordis-shaped context that also dispatches session events. */
function fakeContext(agent) {
  const streams = []
  const feeds = []
  return {
    on(name, listener) {
      if (name === 'llm/stream') streams.push(listener)
      else feeds.push([name, listener])
    },
    logger: { warn() {}, debug() {}, info() {} },
    agents: { get: () => agent },
    /** Dispatch one `session/event` exactly as the session service would. */
    sessionEvent(type, data) {
      for (const [name, listener] of feeds) {
        if (name === 'session/event') listener({ id: 's1' }, { type, data })
      }
    },
    disposeSession() {
      for (const [name, listener] of feeds) {
        if (name === 'session/disposed') listener({ id: 's1' })
      }
    },
    fire(options, next) {
      assert.equal(streams.length, 1, 'apply() must register exactly one llm/stream listener')
      return streams[0](options, next)
    },
  }
}

/** A guard-able agent stand-in recording every reaction it receives. */
function fakeAgent() {
  const steers = []
  const injects = []
  const cancels = []
  return {
    steers,
    injects,
    cancels,
    steer: message => { steers.push(message) },
    inject: message => { injects.push(message) },
    cancel: cause => { cancels.push(cause) },
  }
}

/** Deterministic high-entropy reasoning text, as in `detection.spec.mjs`. */
function reasoning(seed, length = 400) {
  let hash = 0
  for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  let out = ''
  while (out.length < length) {
    hash = (hash * 1103515245 + 12345) >>> 0
    out += String.fromCharCode(97 + (hash % 26))
  }
  return out
}

/** One reasoning-only call: zero text, zero tool deltas — shape 1 of the loop. */
async function* reasoningOnly(text) {
  yield { type: 'reasoning-delta', index: 0, text }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function drain(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

const OPTIONS = markAgentLoopRequest({ sessionId: 's1', provider: 'p', model: 'm', messages: [] })

/** Drive `maxThinkingSteps` stalled calls so the detector escalates. */
async function escalate(ctx) {
  for (let call = 0; call < 3; call++) {
    await drain(ctx.fire(OPTIONS, () => reasoningOnly(reasoning('the same stalled subject', 2400))))
  }
}

/**
 * The shipped defaults, untouched.
 *
 * `minReasoningChars` keeps its default of 2048, so the fixture below feeds
 * 2,400-character reasoning: a shorter burst is deliberately not counted
 * toward `maxThinkingSteps`, and a fixture under the floor would test nothing.
 */
function config(overrides = {}) {
  return Config({ ...overrides })
}

const STEER_TEXT = /Stop deliberating/

test('control: with no prompt open the correction goes out at once', async () => {
  const agent = fakeAgent()
  const ctx = fakeContext(agent)
  plugin.apply(ctx, config())

  await escalate(ctx)

  assert.equal(agent.steers.length, 1, 'a stalled loop must still be corrected when nobody is being asked')
  assert.match(JSON.stringify(agent.steers[0]), STEER_TEXT)
})

test('an open approval holds the correction until the decision lands', async () => {
  const agent = fakeAgent()
  const ctx = fakeContext(agent)
  plugin.apply(ctx, config())

  ctx.sessionEvent('approval/asked', { id: 'a1', toolName: 'bash', callId: 'c1' })
  await escalate(ctx)

  assert.equal(agent.steers.length, 0, 'a prompt is open: the correction must not preempt it')
  assert.equal(agent.injects.length, 0)

  ctx.sessionEvent('approval/decided', { id: 'a1', outcome: 'approved' })

  assert.equal(agent.steers.length, 1, 'the held correction must be delivered once the human answered')
  assert.match(JSON.stringify(agent.steers[0]), STEER_TEXT, 'the release must deliver the correction, not a placeholder')
})

test('an unanswered ask_user_question holds the correction too', async () => {
  const agent = fakeAgent()
  const ctx = fakeContext(agent)
  plugin.apply(ctx, config())

  ctx.sessionEvent('tool/call', { turn: 1, step: 1, callId: 'q1', name: 'ask_user_question', arguments: '{}' })
  await escalate(ctx)
  assert.equal(agent.steers.length, 0, 'the question is still with the human: no correction yet')

  ctx.sessionEvent('tool/result', { turn: 1, step: 1, message: { callId: 'q1', content: [], isError: false } })
  assert.equal(agent.steers.length, 1, 'the answer releases the held correction')
})

test('a non-question tool call holds nothing', async () => {
  const agent = fakeAgent()
  const ctx = fakeContext(agent)
  plugin.apply(ctx, config())

  ctx.sessionEvent('tool/call', { turn: 1, step: 1, callId: 'c9', name: 'bash', arguments: '{}' })
  await escalate(ctx)

  assert.equal(agent.steers.length, 1, 'an ordinary tool call is not a human, and must not mute the guard')
})

test('two open prompts release only when the last one is answered', async () => {
  const agent = fakeAgent()
  const ctx = fakeContext(agent)
  plugin.apply(ctx, config())

  ctx.sessionEvent('approval/asked', { id: 'a1', toolName: 'bash' })
  ctx.sessionEvent('tool/call', { turn: 1, step: 1, callId: 'q2', name: 'ask_user_question', arguments: '{}' })
  await escalate(ctx)
  assert.equal(agent.steers.length, 0)

  ctx.sessionEvent('approval/decided', { id: 'a1', outcome: 'approved' })
  assert.equal(agent.steers.length, 0, 'a second prompt is still open')

  ctx.sessionEvent('tool/result', { turn: 1, step: 1, message: { callId: 'q2', content: [], isError: false } })
  assert.equal(agent.steers.length, 1, 'the last answer delivers the correction exactly once')
})

test('escalate:cancel is withheld while a prompt is open, and works again after', async () => {
  const agent = fakeAgent()
  const ctx = fakeContext(agent)
  plugin.apply(ctx, config({ escalate: 'cancel' }))

  ctx.sessionEvent('approval/asked', { id: 'a1', toolName: 'bash' })
  await escalate(ctx)
  assert.equal(agent.cancels.length, 0, 'aborting a turn that is paused for a human answers nothing')

  ctx.sessionEvent('approval/decided', { id: 'a1', outcome: 'approved' })
  assert.equal(agent.cancels.length, 0, 'a withheld cancel is dropped, not replayed against a turn the human just unblocked')

  await escalate(ctx)
  assert.equal(agent.cancels.length, 1, 'once no prompt is open the cancel is the operator\'s setting again')
})

test('turn/end sweeps a prompt that never got its decision', async () => {
  const agent = fakeAgent()
  const ctx = fakeContext(agent)
  plugin.apply(ctx, config())

  ctx.sessionEvent('approval/asked', { id: 'a1', toolName: 'bash' })
  // The human closed the prompt and the step was cancelled: no approval/decided.
  ctx.sessionEvent('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  await escalate(ctx)

  assert.equal(agent.steers.length, 1, 'one abandoned prompt must not mute the guard for the rest of the session')
})

test('deferWhileAwaitingHuman:false restores the unconditional reaction', async () => {
  const agent = fakeAgent()
  const ctx = fakeContext(agent)
  plugin.apply(ctx, config({ deferWhileAwaitingHuman: false }))

  ctx.sessionEvent('approval/asked', { id: 'a1', toolName: 'bash' })
  await escalate(ctx)

  assert.equal(agent.steers.length, 1, 'the option is the operator escape hatch and must be honoured')
})
