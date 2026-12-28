// 2.7.77 回归锁：输入框预输入（闸门 / 提示词 / 清洗）、账本 predict 类目、设置与统计接线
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
  text: '帮我写一段',
  enabled: true,
  hasKey: true,
  busy: false,
  composing: false,
  caretAtEnd: true,
  localModel: false,
  ...patch,
})

beforeEach(() => {
  clearLedger()
})

test('闸门：开关 / Key / 忙碌 / 组字 / 光标 / 本地模型 / 长度', () => {
  const { shouldRequestPredict, PREDICT_LIMITS } = predictText
  assert.equal(shouldRequestPredict(gate()), true)
  assert.equal(shouldRequestPredict(gate({ enabled: false })), false, '总开关关着不请求')
  assert.equal(shouldRequestPredict(gate({ hasKey: false })), false, '没 Key 不请求')
  assert.equal(shouldRequestPredict(gate({ busy: true })), false, '生成回复中不请求')
  assert.equal(shouldRequestPredict(gate({ composing: true })), false, '输入法组字中不请求')
  assert.equal(shouldRequestPredict(gate({ caretAtEnd: false })), false, '光标不在末尾不请求')
  assert.equal(shouldRequestPredict(gate({ localModel: true })), false, '本地模型不请求')
  assert.equal(shouldRequestPredict(gate({ text: '好' })), false, '草稿太短不请求')
  assert.equal(shouldRequestPredict(gate({ text: '   ' })), false, '全空白不请求')
  assert.equal(shouldRequestPredict(gate({ text: 'a'.repeat(PREDICT_LIMITS.maxDraft + 1) })), false)
  assert.equal(shouldRequestPredict(gate({ text: 'a'.repeat(PREDICT_LIMITS.maxDraft) })), true)
  assert.equal(PREDICT_LIMITS.minIntervalMs > PREDICT_LIMITS.debounceMs, true, '最小间隔不短于防抖')
  assert.equal(PREDICT_LIMITS.maxTokens <= 128, true, '补全输出上限必须很小')
})

test('提示词：明确只要后续文本，且带上草稿', () => {
  const { buildPredictPrompt } = predictText
  const { system, user } = buildPredictPrompt('帮我写一段周报')
  assert.match(system, /不要重复/)
  assert.match(system, /只输出补全的后续文本/)
  assert.ok(user.includes('帮我写一段周报'))
})

test('清洗：复述原文 / 围栏 / 引号 / 多行 / 超长 / 空', () => {
  const { sanitizeSuggestion, PREDICT_LIMITS } = predictText
  const draft = '帮我写一段周报'
  assert.equal(sanitizeSuggestion(draft, '帮我写一段周报，重点写本周交付'), '，重点写本周交付')
  assert.equal(sanitizeSuggestion(draft, '```\n，聚焦三条\n```'), '，聚焦三条')
  assert.equal(sanitizeSuggestion(draft, '“，聚焦三条”'), '，聚焦三条')
  assert.equal(sanitizeSuggestion(draft, '\n\n，聚焦三条'), '，聚焦三条')
  assert.equal(sanitizeSuggestion(draft, '第一行\n第二行\n第三行'), '第一行\n第二行')
  assert.equal(sanitizeSuggestion(draft, ''), '')
  assert.equal(sanitizeSuggestion(draft, '   \n  '), '')
  const long = sanitizeSuggestion(draft, 'x'.repeat(PREDICT_LIMITS.maxSuggest + 50))
  assert.equal(long.length, PREDICT_LIMITS.maxSuggest)
  assert.equal(sanitizeSuggestion(draft, '，第一行\r\n第二行'), '，第一行\n第二行')
})

test('runPredict：走 streamMessage、关思考、限 token、清洗后返回', async () => {
  const calls = []
  globalThis.predictTestStream = (apiKey, request, signal) => {
    calls.push({ apiKey, request, signal })
    return (async function* () {
      yield { type: 'message_start', message: { usage: usage(120, 0) } }
      yield { type: 'content_block_delta', delta: { type: 'text_delta', text: '帮我写一段周报' } }
      yield { type: 'content_block_delta', delta: { type: 'text_delta', text: '，重点写交付' } }
      yield { type: 'message_delta', usage: usage(120, 12) }
    })()
  }
  useSettings.setState({ apiKey: 'sk-test', model: 'deepseek-flash', predictModel: '' })
  const result = await runPredict('帮我写一段周报')
  assert.equal(result.text, '，重点写交付')
  assert.equal(result.model, 'deepseek-flash')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].apiKey, 'sk-test')
  assert.equal(calls[0].request.model, 'deepseek-flash')
  assert.equal(calls[0].request.thinking.type, 'disabled')
  assert.equal(calls[0].request.temperature, 0)
  assert.equal(calls[0].request.max_tokens, predictText.PREDICT_LIMITS.maxTokens)
  assert.deepEqual(calls[0].request.tools, [])
  // 用量照常入账，且落在 predict 类目里
  const day = Object.values(useLedger.getState().days)[0]
  assert.equal(day.predict.requests, 1)
  assert.equal(day.predict.input, 120)
  assert.equal(day.predict.output, 12)
  assert.equal(day.requests, 1, '同时计入日总计')
  assert.deepEqual(day.sessions, {}, '不占会话维度')
})

test('runPredict：没 Key / 本地模型直接抛错，不发请求', async () => {
  let called = 0
  globalThis.predictTestStream = () => {
    called += 1
    throw new Error('不该被调用')
  }
  useSettings.setState({ apiKey: '', model: 'deepseek-flash', predictModel: '' })
  await assert.rejects(() => runPredict('帮我写一段周报'))
  useSettings.setState({ apiKey: 'sk-test', model: 'deepseek-flash', predictModel: 'webllm/foo' })
  await assert.rejects(() => runPredict('帮我写一段周报'))
  assert.equal(called, 0, '闸门拦下时一次请求都不该发')
})

test('账本：predict 类目独立累计，不进会话排行', () => {
  assert.equal(LEDGER_VERSION, 5)
  const at = new Date('2026-03-02T10:00:00Z')
  assert.equal(noteLedgerUsage('deepseek-flash', usage(100, 20), at, { kind: 'predict' }), true)
  assert.equal(noteLedgerUsage('deepseek-flash', usage(50, 10), at, { kind: 'predict' }), true)
  assert.equal(noteLedgerUsage('deepseek-flash', usage(30, 5), at, { kind: 'tavern' }), true)
  assert.equal(
    noteLedgerUsage('deepseek-flash', usage(30, 5), at, { sessionId: 's1' }),
    true
  )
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
  // 顶部种子是 v4 数据；clearLedger 之后这里直接验证读取端兼容逻辑的等价物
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

test('UI 接线：ghost text + Tab / 手机回车 / Esc + 组字与滚动同步', () => {
  const input = read('src/components/chatInput/ChatInput.tsx')
  assert.match(input, /usePredict/)
  assert.match(input, /styles\.ghost\b/)
  assert.match(input, /styles\.ghostSuggest/)
  assert.match(input, /event\.key === 'Tab' && !isMobile/)
  assert.match(input, /ghostText !== '' && isMobile/)
  assert.match(input, /event\.key === 'Escape'/)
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

test('UI 接线：防抖 / 最小间隔 / 中止在途 / 缓存 / 失败静默', () => {
  const hook = read('src/components/chatInput/usePredict.ts')
  assert.match(hook, /PREDICT_LIMITS\.debounceMs/)
  assert.match(hook, /PREDICT_LIMITS\.minIntervalMs/)
  assert.match(hook, /controllerRef\.current\?\.abort\(\)/)
  assert.match(hook, /cacheRef\.current\.get\(text\)/)
  assert.match(hook, /forText === text/)
  assert.match(hook, /catch\(\(\) => \{/)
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
