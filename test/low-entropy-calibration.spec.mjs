/**
 * Single-call `low-entropy` repetition is off by default (issue #4).
 *
 * Issue #4 reported a `low-entropy` verdict steering a turn that had just
 * produced an ordinary 748-character table, and attributed it to the
 * 4-character gram being "about two Chinese words". Re-measured on the shipped
 * function the cause is length rather than script: at the `minReasoningChars`
 * floor of 2,048 characters ordinary Chinese scores 0.81 and ordinary English
 * 0.82, so the old default of 0.5 flagged prose in either language, and no
 * threshold separates a loop from a legitimate log (0.98) by a usable margin.
 *
 * These tests pin the decision — the arm is off unless asked for — together with
 * the numbers behind it, so the default cannot drift back without the
 * measurement being re-read. The samples are generated rather than quoted so
 * the construction stays in view: many distinct subjects in many distinct
 * sentences, which is what high-entropy prose looks like to a 4-gram count.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { Config, LoopDetector, ReasoningRepetitionDetector, repeatRatio } from '../lib/index.js'
import * as plugin from '../lib/index.js'

/** Distinct subjects, so no sentence repeats another's content. */
const TOPICS = [
  '缓存键', '超时策略', '日志轮转', '权限模型', '灰度分支', '回滚方案', '指标埋点', '错误分类',
  '并发上限', '压缩算法', '接口版本', '字段命名', '索引重建', '快照格式', '降级开关', '限流窗口',
  '重试退避', '会话隔离', '构建产物', '依赖锁定',
]

/** Distinct sentence shapes, so the grammar does not repeat either. */
const FRAMES = [
  '需要先确认的是，%s 的默认值是否会随版本升级而改变，如果会，就要在升级说明里写清楚。',
  '%s 这一层目前只在主干生效，补丁分支不会带上它，所以两条线的行为会不一致，需要单独验证。',
  '关于 %s，我倾向于先把可观测性补齐，再动策略本身，否则出了问题无法判断是哪一步引起的。',
  '如果 %s 走异步，就要考虑进程退出时未完成的任务如何处理，这块现有代码没有覆盖。',
  '%s 的改动面比看起来大，至少还有两个调用点依赖旧语义，必须一起修改并补断言。',
]

/** Ordinary Chinese deliberation, cut to the length the arm is allowed to judge. */
const ZH = TOPICS.flatMap(topic => FRAMES.map(frame => frame.replace('%s', topic))).join('').slice(0, 2400)

/** The same construction in English: same order of magnitude, no CJK at all. */
const EN_FRAMES = [
  'The first thing to settle is whether the default for %s moves when the version does, and if it does the upgrade note has to say so.',
  'The %s layer only takes effect on the trunk today, so a patch branch will not carry it and the two lines will behave differently.',
  'On %s I would rather add the observability first and change the policy second, otherwise a later failure cannot be attributed.',
  'If %s goes asynchronous, the exit path has to say what happens to work that has not finished, which the current code does not cover.',
  'The %s change is wider than it looks: two other call sites depend on the old semantics and need the same edit and its assertions.',
]
const EN_TOPICS = ['the cache key', 'the timeout policy', 'log rotation', 'the permission model', 'the canary branch']
const EN = EN_TOPICS.flatMap(topic => EN_FRAMES.map(frame => frame.replace('%s', topic))).join(' ').slice(0, 2400)

/** A genuine loop: the shape the arm was built on. */
const LOOP = '好。执行。'.repeat(800)

/** Three genuinely different sentences: a real stall that is not verbatim-identical. */
const CYCLED = (() => {
  const eight = TOPICS.slice(0, 8).map(topic => FRAMES[0].replace('%s', topic))
  let out = ''
  for (let i = 0; out.length < 2400; i++) out += eight[i % eight.length]
  return out.slice(0, 2400)
})()

/** A legitimate listing: repetitive by construction, and not a loop. */
const LISTING = ('配置加载开始。\n' + '| 会话 abcdef12 | 读取配置 | 成功 | 耗时 12ms | 无告警 |\n'.repeat(60) + '配置加载完成。\n').slice(0, 2400)

/**
 * Low-entropy without a periodic tail: pseudo-random text over a four-letter
 * alphabet. The 4-gram space is small enough that the coverage ratio is high,
 * while no tail is an exact repetition of one period — which keeps the
 * mid-stream breaker out of a test about the post-call judgement.
 *
 * The bits matter: this generator's low bits are degenerate (`% 2` yields
 * `abab…`, whose period the reasoning breaker finds immediately), so the draw
 * comes from high bits. {@link LOW_DIVERSITY} asserts the isolation at the top
 * of the file rather than trusting it.
 */
function lowDiversity(seed, length = 2200) {
  let hash = 0
  for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  let out = ''
  while (out.length < length) {
    hash = (hash * 1103515245 + 12345) >>> 0
    out += 'abcd'[(hash >>> 13) % 4]
  }
  return out
}

/** The fixture every `low-entropy` arm below uses, checked once at module load. */
const LOW_DIVERSITY = lowDiversity('call-0')

/** A minimal Cordis-shaped context capturing the `llm/stream` listener. */
function fakeContext(agent) {
  const listeners = []
  return {
    on(name, listener) {
      if (name === 'llm/stream') listeners.push(listener)
    },
    logger: { warn() {}, debug() {} },
    agents: { get: () => agent },
    fire(options, next) {
      assert.equal(listeners.length, 1, 'apply() must register exactly one llm/stream listener')
      return listeners[0](options, next)
    },
  }
}

/** A guard-able agent stand-in recording every steering message. */
function fakeAgent() {
  const steers = []
  return {
    steers,
    steer: text => { steers.push(text) },
    inject: () => {},
    cancel: () => {},
  }
}

/** One call that produced output and whose wording has almost no diversity. */
async function* flatWording(text) {
  yield { type: 'reasoning-delta', index: 0, text }
  yield { type: 'text-delta', index: 1, text: 'ok' }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function drain(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

const OPTIONS = markAgentLoopRequest({ sessionId: 's1', provider: 'p', model: 'm', messages: [] })

/* -------------------------------------------------------------------------- */
/* the default                                                                */
/* -------------------------------------------------------------------------- */

test('the default config leaves the single-call low-entropy arm off', () => {
  const resolved = Config({})
  assert.equal(
    resolved.repeatRatio,
    0,
    'a non-zero default is what flagged ordinary prose in issue #4; 0 means disabled',
  )
})

test('an ordinary long call is not a stall under the defaults', () => {
  const detector = new LoopDetector(Config({}))
  assert.ok(ZH.length >= 2048, `the fixture must clear the floor to be judged: ${ZH.length}`)
  assert.equal(
    detector.observe({ hasOutput: true, reasoning: ZH }),
    undefined,
    'a call that produced output and wrote ordinary prose is progress',
  )
})

test('three ordinary long calls do not escalate under the defaults', () => {
  const detector = new LoopDetector(Config({}))
  for (const sample of [ZH, EN, CYCLED.slice(0, 2400)]) {
    assert.equal(detector.observe({ hasOutput: true, reasoning: sample }), undefined)
  }
  assert.equal(detector.takeFire(), undefined, 'no reaction may be due for ordinary prose')
})

/* -------------------------------------------------------------------------- */
/* the arm is opt-in, not removed                                             */
/* -------------------------------------------------------------------------- */

test('the arm still fires when it is asked for explicitly', () => {
  const detector = new LoopDetector(Config({ repeatRatio: 0.5, similarityThreshold: 0 }))
  assert.equal(
    detector.observe({ hasOutput: true, reasoning: lowDiversity('one') }),
    'low-entropy',
    'an explicitly configured ratio must still judge one call',
  )
})

test('the fixture is low-entropy without being periodic, so it isolates the post-call arm', () => {
  const config = Config({ repeatRatio: 0.5, similarityThreshold: 0 })
  assert.ok(repeatRatio(LOW_DIVERSITY) >= 0.5, `the fixture must trip the ratio: ${repeatRatio(LOW_DIVERSITY).toFixed(4)}`)
  const breaker = new ReasoningRepetitionDetector(config)
  assert.equal(
    breaker.push(LOW_DIVERSITY),
    false,
    'a periodic fixture would be cut mid-stream, and the post-call judgement never reached',
  )
})

test('the measure, not the script, is what makes 0.5 unusable', () => {
  // Both scripts clear the old default at the length the arm judges, which is
  // why the fix is a default rather than a CJK-aware window.
  assert.ok(repeatRatio(ZH) > 0.5, `ordinary Chinese: ${repeatRatio(ZH).toFixed(4)}`)
  assert.ok(repeatRatio(EN) > 0.5, `ordinary English: ${repeatRatio(EN).toFixed(4)}`)
  // And a real loop still separates from prose — the rule was never wrong about
  // its own shape, only about how much of the file shared it.
  assert.ok(repeatRatio(LOOP) > 0.95, `a true loop: ${repeatRatio(LOOP).toFixed(4)}`)
  // The overlap that defeats any threshold: a legitimate listing scores between
  // ordinary prose and a real loop.
  assert.ok(repeatRatio(LISTING) > repeatRatio(ZH), `listing ${repeatRatio(LISTING).toFixed(4)} > prose ${repeatRatio(ZH).toFixed(4)}`)
  assert.ok(repeatRatio(CYCLED) > repeatRatio(ZH), `cycled ${repeatRatio(CYCLED).toFixed(4)} > prose ${repeatRatio(ZH).toFixed(4)}`)
})

/* -------------------------------------------------------------------------- */
/* the notice                                                                 */
/* -------------------------------------------------------------------------- */

test('the notice states the measurement instead of claiming a loop', async () => {
  const agent = fakeAgent()
  const ctx = fakeContext(agent)
  plugin.apply(ctx, Config({ repeatRatio: 0.5, similarityThreshold: 0, escalate: 'steer' }))
  for (let call = 0; call < 3; call++) {
    await drain(ctx.fire(OPTIONS, () => flatWording(lowDiversity(`call-${call}`))))
  }
  assert.equal(agent.steers.length, 1, 'the third judged call must steer exactly once')
  // `agent.steer` receives a message object (`createUserMessage`), not a string.
  const text = agent.steers[0].content.map(block => block.text ?? '').join('')
  assert.doesNotMatch(text, /self-repeating reasoning loop/, `the notice must not claim a loop: ${text}`)
  assert.match(text, /repeated wording inside a single call/, `the notice must state what was measured: ${text}`)
})

/* -------------------------------------------------------------------------- */
/* the offline tool                                                           */
/* -------------------------------------------------------------------------- */

test("the offline analyzer's defaults agree with the plugin's", () => {
  const source = readFileSync(new URL('../tools/analyze-session.mjs', import.meta.url), 'utf8')
  const match = /^\s*repeatRatio: ([0-9.]+),$/m.exec(source)
  assert.ok(match, 'the analyzer must declare its repeatRatio default explicitly')
  assert.equal(
    Number(match[1]),
    Config({}).repeatRatio,
    'a tool that reproduces the plugin verdicts must be given the plugin defaults',
  )
})

test('the analyzer can still be asked for the arm', () => {
  const source = readFileSync(new URL('../tools/analyze-session.mjs', import.meta.url), 'utf8')
  assert.match(source, /'--repeat-ratio': 'repeatRatio'/, 'an off-by-default arm needs a flag to be inspectable offline')
})
