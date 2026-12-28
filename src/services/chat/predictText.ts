/**
 * 输入框预输入的纯逻辑（2.7.77）：什么时候才该发请求、提示词怎么拼、模型吐回来的脏东西怎么洗。
 *
 * 这里不 import 任何网络 / 浏览器模块，Node 可以直接加载做单测；真正的请求与入账在 predict.ts。
 * 预输入每次都是一次真实模型调用（计费），所以闸门宁严勿松：草稿太短、正在生成回复、
 * 输入法组字中、光标不在末尾、选的是本地模型——统统不请求。
 */

export const PREDICT_LIMITS = {
  /** 草稿至少这么长才请求，避免刚敲一个字就烧一次调用 */
  minDraft: 2,
  /** 草稿超过这个长度就不请求：预输入是补全一句话，不是续写长文 */
  maxDraft: 400,
  /** 补全文本上限（字符） */
  maxSuggest: 240,
  /** 停止输入多久之后才请求 */
  debounceMs: 700,
  /** 两次请求之间的最小间隔，防止连打 */
  minIntervalMs: 1500,
  /** 单次请求的输出上限（token）：补全只要一句话 */
  maxTokens: 64,
  /** 单次请求超时：补全等不起，超时就当没有 */
  timeoutMs: 8000,
} as const

export type PredictGate = {
  /** 当前草稿原文 */
  text: string
  /** 设置里的总开关 */
  enabled: boolean
  /** 有没有 API Key */
  hasKey: boolean
  /** 正在生成回复 / 导入历史 / 语音录音中等，不该抢请求 */
  busy: boolean
  /** 输入法组字中（中文拼音还没上屏），文本未定稿 */
  composing: boolean
  /** 光标在末尾且没有选区：补全接在末尾才有意义 */
  caretAtEnd: boolean
  /** 选中的模型是浏览器内本地模型：本地推理太慢，做不了实时补全 */
  localModel: boolean
}

export const shouldRequestPredict = (gate: PredictGate): boolean => {
  if (
    !gate.enabled ||
    !gate.hasKey ||
    gate.busy ||
    gate.composing ||
    !gate.caretAtEnd ||
    gate.localModel
  ) {
    return false
  }
  const trimmed = gate.text.trim()
  return trimmed.length >= PREDICT_LIMITS.minDraft && gate.text.length <= PREDICT_LIMITS.maxDraft
}

/**
 * 提示词：只让模型输出「后续文本」。经验上模型很爱把原文复述一遍，
 * 所以除了在提示词里禁止，sanitizeSuggestion 还会再兜一层。
 */
export const buildPredictPrompt = (draft: string): { system: string; user: string } => ({
  system: [
    '你是输入框的实时补全引擎。',
    '用户正在输入框里写一条要发给 AI 助手的消息，请补全他接下来最可能写的内容。',
    '规则：',
    '1. 只输出补全的后续文本，绝对不要重复用户已经写出的内容；',
    '2. 不要解释、不要加引号、不要用代码块包裹；',
    '3. 补全要简短自然，延续原文的语气与语言；',
    '4. 如果确实无从补全，只输出空字符串。',
  ].join('\n'),
  user: `用户已写出的内容：\n<<<\n${draft}\n>>>\n请只输出紧随其后的补全文本：`,
})

/**
 * 洗掉模型常见的脏东西：围栏代码块、整段引号、复述原文、多行长篇。
 * 返回空串表示「这次没有可用补全」，调用方据此不显示 ghost text。
 */
export const sanitizeSuggestion = (draft: string, raw: string): string => {
  let text = raw.replace(/\r\n?/g, '\n')
  text = text.replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```\s*$/, '')
  text = text.trim()
  const trimmedDraft = draft.trim()
  if (trimmedDraft !== '' && text.startsWith(trimmedDraft)) {
    text = text.slice(trimmedDraft.length)
  }
  text = text.replace(/^["'“”「『]+/, '').replace(/["'“”」』]+$/, '')
  // 补全要接在草稿末尾，前导空白（尤其是换行）一律去掉
  text = text.replace(/^\s+/, '')
  const lines = text.split('\n')
  if (lines.length > 2) {
    text = lines.slice(0, 2).join('\n')
  }
  if (text.length > PREDICT_LIMITS.maxSuggest) {
    text = text.slice(0, PREDICT_LIMITS.maxSuggest)
  }
  return text.trim()
}
