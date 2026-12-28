// 2.7.77 回归锁：输入框预填（空输入框 + 整段对话上下文）、账本 predict 类目、设置与统计接线
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { beforeEach, test } from 'node:test'

const storage = new Map()
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  },
})

// 旧账本（v4，没有 predict 字段）：读取端必须补默认值而不是崩
storage.set(
  'chat-demo:usage-ledger',
  JSON.stringify({
    version: 4,
    days: {
      '2026-01-01': {
        date: '2026-01-01',
        input: 10,
        output: 5,
        requests: 1,
        models: { 'deepseek-flash': { input: 10, output: 5, requests: 1 } },
        sessions: {},
        hourly: [],
      },
    },
  })
)

const root = new URL('../', import.meta.url)
const src = new URL('src/', root)
const client = new URL('services/api/client.ts', src)
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(src.href) &&
      specifier.startsWith('.') &&
      specifier.endsWith('.js')
    ) {
      const target = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL)
      if (existsSync(target)) {
        return next(target.href, context)
      }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === client.href) {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export const streamMessage = (...args) => globalThis.predictTestStream(...args)',
      }
    }
    if (url.startsWith(src.href) && url.endsWith('.txt')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))}`,
      }
    }
    return next(url, context)
  },
})

const predictText = await import('../src/services/chat/predictText.ts')
const { runPredict } = await import('../src/services/chat/predict.ts')
const {
  LEDGER_VERSION,
  clearLedger,
  createRequestUsageRecorder,
  emptyDay,
  ledgerTotals,
  noteLedgerUsage,
  useLedger,
} = await import('../src/services/chat/usageLedger.ts')
const { useSettings } = await import('../src/services/settings.ts')
hooks.deregister()

const read = (rel) => readFileSync(new URL(rel, root), 'utf8')
const usage = (input, output) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
})

const gate = (patch = {}) => ({
  text: '',
  enabled: true,
  hasKey: true,
  busy: false,
  composing: false,
  localModel: false,
  hasContext: true,
  ...patch,
})

const context = [
  { role: 'user', text: '帮我写一段周报' },
  { role: 'assistant', text: '好的，请告诉我本周做了什么' },
]

beforeEach(() => {
  clearLedger()
})

test('闸门：只在输入框为空且有上下文时请求', () => {
  const { shouldRequestPredict, PREDICT_LIMITS } = predictText
  assert.equal(shouldRequestPredict(gate()), true)
  assert.equal(shouldRequestPredict(gate({ text: '我已经打了字' })), false, '有草稿不预填')
  assert.equal(shouldRequestPredict(gate({ text: '   ' })), true, '纯空白等同空输入框')
  assert.equal(shouldRequestPredict(gate({ text: '\n' })), true)
  assert.equal(shouldRequestPredict(gate({ hasContext: false })), false, '没有对话上下文不预填')
  assert.equal(shouldRequestPredict(gate({ enabled: false })), false, '总开关关着不请求')
  assert.equal(shouldRequestPredict(gate({ hasKey: false })), false, '没 Key 不请求')
  assert.equal(shouldRequestPredict(gate({ busy: true })), false, '生成回复中不请求')
  assert.equal(shouldRequestPredict(gate({ composing: true })), false, '输入法组字中不请求')
  assert.equal(shouldRequestPredict(gate({ localModel: true })), false, '本地模型不请求')
  assert.equal(PREDICT_LIMITS.minIntervalMs > PREDICT_LIMITS.debounceMs, true, '最小间隔不短于防抖')
  assert.equal(PREDICT_LIMITS.maxTokens <= 256, true, '预填输出上限必须很小')
  assert.equal(PREDICT_LIMITS.maxContextMessages >= 4, true)
})

test('上下文：只取最近几轮，单条与总量都截断', () => {
  const { buildPredictTranscript, PREDICT_LIMITS } = predictText
  const transcript = buildPredictTranscript(context)
  assert.match(transcript, /用户：帮我写一段周报/)
  assert.match(transcript, /助手：好的，请告诉我本周做了什么/)
  const many = Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `第${index}条`,
  }))
  const tail = buildPredictTranscript(many)
  assert.equal(tail.includes('第0条'), false, '只保留最近几轮')
  assert.equal(tail.includes(`第${40 - PREDICT_LIMITS.maxContextMessages}条`), true)
  const long = buildPredictTranscript([
    { role: 'user', text: 'x'.repeat(PREDICT_LIMITS.maxContextMessageChars + 50) },
  ])
  assert.equal(long.includes('…'), true, '单条超长要截断')
  const huge = buildPredictTranscript(
    Array.from({ length: 12 }, () => ({
      role: 'user',
      text: 'y'.repeat(PREDICT_LIMITS.maxContextMessageChars),
    }))
  )
  assert.equal(huge.length <= PREDICT_LIMITS.maxContextChars, true, '总量超限要从最旧的开始丢')
  assert.equal(buildPredictTranscript([{ role: 'user', text: '   ' }]), '')
})

test('提示词：要求写出用户下一条完整消息，并带上对话记录', () => {
  const { buildPredictPrompt } = predictText
  const { system, user } = buildPredictPrompt(context)
  assert.match(system, /完整消息/)
  assert.match(system, /不要替助手回答/)
  assert.ok(user.includes('用户：帮我写一段周报'))
  assert.ok(user.includes('助手：好的，请告诉我本周做了什么'))
})

test('清洗：围栏 / 引号 / 「用户：」前缀 / 多行 / 超长 / 空', () => {
  const { sanitizeSuggestion, PREDICT_LIMITS } = predictText
  assert.equal(sanitizeSuggestion('```\n本周我完成了三件事\n```'), '本周我完成了三件事')
  assert.equal(sanitizeSuggestion('“本周我完成了三件事”'), '本周我完成了三件事')
  assert.equal(sanitizeSuggestion('用户：本周我完成了三件事'), '本周我完成了三件事')
  assert.equal(sanitizeSuggestion('我：本周我完成了三件事'), '本周我完成了三件事')
  assert.equal(sanitizeSuggestion('\n\n本周我完成了三件事'), '本周我完成了三件事')
  assert.equal(sanitizeSuggestion(''), '')
  assert.equal(sanitizeSuggestion('   \n  '), '')
  const lines = Array.from({ length: PREDICT_LIMITS.maxSuggestLines + 3 }, (_, i) => `第${i}行`)
  assert.equal(
    sanitizeSuggestion(lines.join('\n')).split('\n').length,
    PREDICT_LIMITS.maxSuggestLines
  )
  const long = sanitizeSuggestion('x'.repeat(PREDICT_LIMITS.maxSuggest + 50))
  assert.equal(long.length, PREDICT_LIMITS.maxSuggest)
  assert.equal(sanitizeSuggestion('第一行\r\n第二行'), '第一行\n第二行')
})

test('runPredict：带上整段对话、关思考、限 token、清洗后返回', async () => {
  const calls = []
  globalThis.predictTestStream = (apiKey, request, signal) => {
    calls.push({ apiKey, request, signal })
    return (async function* () {
      yield { type: 'message_start', message: { usage: usage(220, 0) } }
      yield {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: '用户：本周我完成了三件事' },
      }
      yield { type: 'message_delta', usage: usage(220, 14) }
    })()
  }
  useSettings.setState({ apiKey: 'sk-test', model: 'deepseek-flash', predictModel: '' })
  const result = await runPredict(context)
  assert.equal(result.text, '本周我完成了三件事')
  assert.equal(result.model, 'deepseek-flash')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].apiKey, 'sk-test')
  assert.equal(calls[0].request.model, 'deepseek-flash')
  assert.equal(calls[0].request.thinking.type, 'disabled')
  assert.equal(calls[0].request.temperature, 0)
  assert.equal(calls[0].request.max_tokens, predictText.PREDICT_LIMITS.maxTokens)
  assert.deepEqual(calls[0].request.tools, [])
  assert.ok(calls[0].request.messages[0].content.includes('帮我写一段周报'))
  // 用量照常入账，且落在 predict 类目里
  const day = Object.values(useLedger.getState().days)[0]
  assert.equal(day.predict.requests, 1)
  assert.equal(day.predict.input, 220)
  assert.equal(day.predict.output, 14)
  assert.equal(day.requests, 1, '同时计入日总计')
  assert.deepEqual(day.sessions, {}, '不占会话维度')
})

test('runPredict：没 Key / 本地模型 / 没上下文直接抛错，不发请求', async () => {
  let called = 0
  globalThis.predictTestStream = () => {
    called += 1
    throw new Error('不该被调用')
  }
  useSettings.setState({ apiKey: '', model: 'deepseek-flash', predictModel: '' })
  await assert.rejects(() => runPredict(context))
  useSettings.setState({ apiKey: 'sk-test', model: 'deepseek-flash', predictModel: 'webllm/foo' })
  await assert.rejects(() => runPredict(context))
  useSettings.setState({ apiKey: 'sk-test', model: 'deepseek-flash', predictModel: '' })
  await assert.rejects(() => runPredict([]))
  assert.equal(called, 0, '闸门拦下时一次请求都不该发')
})

test('账本：predict 类目独立累计，不进会话排行', () => {
  assert.equal(LEDGER_VERSION, 5)
  const at = new Date('2026-03-02T10:00:00Z')
  assert.equal(noteLedgerUsage('deepseek-flash', usage(100, 20), at, { kind: 'predict' }), true)
  assert.equal(noteLedgerUsage('deepseek-flash', usage(50, 10), at, { kind: 'predict' }), true)
  assert.equal(noteLedgerUsage('deepseek-flash', usage(30, 5), at, { kind: 'tavern' }), true)
  assert.equal(noteLedgerUsage('deepseek-flash', usage(30, 5), at, { sessionId: 's1' }), true)
  const day = useLedger.getState().days['2026-03-02']
  assert.equal(day.predict.requests, 2)
  assert.equal(day.predict.input, 150)
  assert.equal(day.predict.output, 30)
  assert.equal(day.tavern.requests, 1)
  assert.equal(day.requests, 4, '日总计含全部类目')
  assert.equal(day.models['deepseek-flash'].requests, 4)
  assert.deepEqual(Object.keys(day.sessions), ['s1'], '只有带 sessionId 的请求进会话维度')
  const totals = ledgerTotals([day])
  assert.equal(totals.predict.requests, 2)
  assert.equal(totals.predict.input, 150)
  assert.equal(totals.tavern.requests, 1)
  assert.equal(emptyDay('2026-03-03').predict.requests, 0)
})

test('账本：旧数据（无 predict 字段）读取补零', () => {
  const day = emptyDay('2026-01-01')
  assert.equal(day.predict.requests, 0)
  assert.equal(day.predict.cost, 0)
  assert.equal(day.hourly.length, 24)
})

test('请求用量记录器：kind=predict 的流式调用入账', () => {
  const recorder = createRequestUsageRecorder('deepseek-flash', { kind: 'predict' })
  recorder.observe({ type: 'message_start', message: { usage: usage(80, 0) } })
  recorder.observe({ type: 'message_delta', usage: usage(80, 16) })
  recorder.record(new Date('2026-03-04T09:00:00Z'))
  const day = useLedger.getState().days['2026-03-04']
  assert.equal(day.predict.requests, 1)
  assert.equal(day.predict.output, 16)
})

test('UI 接线：空输入框 ghost text + Tab 采纳 + 手机回车 + Esc + 占位符让位', () => {
  const input = read('src/components/chatInput/ChatInput.tsx')
  assert.match(input, /usePredict/)
  assert.match(input, /sessionId,\s+text,/)
  assert.match(input, /styles\.ghost\b/)
  assert.match(input, /styles\.ghostSuggest/)
  assert.match(input, /event\.key === 'Tab' && !isMobile/)
  assert.match(input, /ghostText !== '' && isMobile/)
  assert.match(input, /event\.key === 'Escape'/)
  assert.match(input, /ghostText !== ''\s*\?\s*''/, '有预填时让位占位符')
  assert.match(input, /\$\{text\}\$\{ghostText\}/, '镜像层要算上预填高度')
  assert.equal(/caretAtEnd/.test(input), false, '空输入框方案不再需要光标位置闸门')
  assert.match(input, /onCompositionStart=\{\(\) => setComposing\(true\)\}/)
  assert.match(input, /onCompositionEnd=\{\(\) => setComposing\(false\)\}/)
  // 实测回归锁：输入法只派发 compositionstart 时，change 事件必须兜底复位 composing
  assert.match(input, /if \(!\(event\.nativeEvent as InputEvent\)\.isComposing\) \{\s*setComposing\(false\)/)
  assert.match(input, /ghostRef\.current\.scrollTop = event\.currentTarget\.scrollTop/)
  const css = read('src/components/chatInput/ChatInput.module.css')
  assert.match(css, /^\.ghost \{/m)
  assert.match(css, /^\.ghostSuggest \{/m)
  const dts = read('src/components/chatInput/ChatInput.module.css.d.ts')
  assert.match(dts, /readonly ghost: string/)
  assert.match(dts, /readonly ghostSuggest: string/)
})

test('UI 接线：上下文读取 + 防抖 / 最小间隔 / 中止在途 / 缓存 / 失败静默', () => {
  const hook = read('src/components/chatInput/usePredict.ts')
  assert.match(hook, /readPredictContext\(sessionId\)/)
  assert.match(hook, /buildPredictTranscript\(entries\)/)
  assert.match(hook, /PREDICT_LIMITS\.debounceMs/)
  assert.match(hook, /PREDICT_LIMITS\.minIntervalMs/)
  assert.match(hook, /controllerRef\.current\?\.abort\(\)/)
  assert.match(hook, /cacheRef\.current\.get\(transcript\)/)
  assert.match(hook, /catch\(\(\) => \{/)
  const contextModule = read('src/services/chat/predictContext.ts')
  assert.match(contextModule, /getVisibleMessages/)
  assert.match(contextModule, /getRequestHistory/)
  assert.match(contextModule, /getReplyAnswerText/)
  // predict.ts 不能拖进 chat store，否则 Node 单测加载不了
  const runner = read('src/services/chat/predict.ts')
  assert.equal(/from '\.\/store\.js'/.test(runner), false)
})

test('设置与统计：开关、模型选择、账本类目展示', () => {
  const settings = read('src/services/settings.ts')
  assert.match(settings, /predictEnabled: boolean/)
  assert.match(settings, /predictModel: string/)
  assert.match(settings, /export const setPredictEnabled/)
  assert.match(settings, /export const setPredictModel/)
  const dialog = read('src/components/settings/SettingsDialog.tsx')
  assert.match(dialog, /const PredictSettings = /)
  assert.match(dialog, /setPredictEnabled/)
  assert.match(dialog, /setPredictModel/)
  assert.match(dialog, /settingsPredictModelFollow/)
  assert.match(dialog, /changelogV2777Title/)
  const statsDialog = read('src/components/session/StatsDialog.tsx')
  assert.match(statsDialog, /weekTotals\.predict\.requests > 0/)
  const statsSettings = read('src/components/settings/StatsSettings.tsx')
  assert.match(statsSettings, /totals\.predict\.requests > 0/)
  assert.match(statsSettings, /statsExtrasPredict/)
})

test('三语键齐全', () => {
  const keys = [
    'settingsPredict',
    'settingsPredictDescription',
    'settingsPredictModel',
    'settingsPredictModelDescription',
    'settingsPredictModelFollow',
    'statsWeekPredict',
    'statsExtrasPredict',
    'statsPredictNote',
    'changelogV2777Title',
    'changelogV2777Predict',
  ]
  for (const file of ['src/i18n/zh.ts', 'src/i18n/en.ts', 'src/i18n/zhTW.ts']) {
    const text = read(file)
    for (const key of keys) {
      assert.ok(text.includes(`${key}:`), `${file} 缺少 ${key}`)
    }
  }
})
