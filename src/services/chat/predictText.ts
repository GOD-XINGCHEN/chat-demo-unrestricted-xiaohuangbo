/**
 * 输入框预输入的纯逻辑（2.7.77）：什么时候才该发请求、上下文怎么拼、模型吐回来的脏东西怎么洗。
 *
 * 行为口径（按需求改过一轮）：不再是「用户打了几个字后补全半句」，而是
 * **输入框为空时，根据整段对话预填一整条用户可能要发的消息**——
 * 电脑端 Tab 采纳、再按回车发送；手机端回车采纳、再按一次发送。
 *
 * 这里不 import 任何网络 / 浏览器模块，Node 可以直接加载做单测；
 * 请求与入账在 predict.ts，会话上下文读取在 predictContext.ts。
 */

export const PREDICT_LIMITS = {
  /** 上下文里最多带多少条消息（只取最近的几轮） */
  maxContextMessages: 12,
  /** 单条消息最多取多少字符 */
  maxContextMessageChars: 400,
  /** 上下文总字符上限，超出时从最旧的开始丢，保留最近的对话 */
  maxContextChars: 3000,
  /** 预填文本上限（字符） */
  maxSuggest: 400,
  /** 预填文本最多保留几行 */
  maxSuggestLines: 6,
  /** 输入框变空后多久才请求 */
  debounceMs: 700,
  /** 两次请求之间的最小间隔，防止连打 */
  minIntervalMs: 1500,
  /** 单次请求的输出上限（token）：一整条消息比半句补全长，但也不该放开 */
  maxTokens: 192,
  /** 单次请求超时 */
  timeoutMs: 10000,
} as const

/** 参与预填的上下文条目：与压缩摘要同款形状 */
export type PredictContextEntry = { role: 'user' | 'assistant'; text: string }

export type PredictGate = {
  /** 当前草稿原文；预填只在输入框为空时触发 */
  text: string
  /** 设置里的总开关 */
  enabled: boolean
  /** 有没有 API Key */
  hasKey: boolean
  /** 正在生成回复 / 导入历史 / 语音录音中等，不该抢请求 */
  busy: boolean
  /** 输入法组字中（中文拼音还没上屏） */
  composing: boolean
  /** 选中的模型是浏览器内本地模型：本地推理太慢，做不了实时预填 */
  localModel: boolean
  /** 当前会话里有没有可用的对话上下文（没有会话 / 还没有消息就不预填） */
  hasContext: boolean
}

export const shouldRequestPredict = (gate: PredictGate): boolean =>
  gate.enabled &&
  gate.hasKey &&
  !gate.busy &&
  !gate.composing &&
  !gate.localModel &&
  gate.hasContext &&
  gate.text.trim() === ''

/**
 * 把上下文拼成带角色的纯文本：只取最近几轮，单条与总量都截断。
 * 总量超限时从最旧的开始丢——预填要贴近「当前」，旧对话价值最低。
 */
export const buildPredictTranscript = (entries: PredictContextEntry[]): string => {
  const lines: string[] = []
  for (const entry of entries.slice(-PREDICT_LIMITS.maxContextMessages)) {
    const text = entry.text.trim()
    if (text === '') {
      continue
    }
    const clipped =
      text.length > PREDICT_LIMITS.maxContextMessageChars
        ? `${text.slice(0, PREDICT_LIMITS.maxContextMessageChars)}…`
        : text
    lines.push(`${entry.role === 'user' ? '用户' : '助手'}：${clipped}`)
  }
  let joined = lines.join('\n\n')
  while (joined.length > PREDICT_LIMITS.maxContextChars && lines.length > 1) {
    lines.shift()
    joined = lines.join('\n\n')
  }
  return joined
}

/**
 * 提示词：让模型站在「用户」这一侧，写出下一条要发的完整消息。
 * 经验上模型很爱替助手回答、或加「用户：」前缀，所以除了提示词禁止，
 * sanitizeSuggestion 还会再兜一层。
 */
export const buildPredictPrompt = (
  entries: PredictContextEntry[]
): { system: string; user: string } => ({
  system: [
    '你是聊天输入框的智能预填引擎。',
    '根据下面这段对话，预测用户接下来最可能发送的那一条完整消息，直接写进输入框。',
    '规则：',
    '1. 只输出用户要发的那条消息本身，不要解释、不要加引号、不要用代码块；',
    '2. 不要替助手回答问题，也不要重复对话里已经说过的话；',
    '3. 语气、称呼与语言沿用用户此前发消息的风格；',
    '4. 如果确实无从判断，只输出空字符串。',
  ].join('\n'),
  user: `对话记录：\n<<<\n${buildPredictTranscript(entries)}\n>>>\n请输出用户接下来要发送的完整消息：`,
})

/**
 * 洗掉模型常见的脏东西：围栏代码块、整段引号、「用户：」前缀、多行长篇。
 * 返回空串表示「这次没有可用预填」，调用方据此不显示 ghost text。
 */
export const sanitizeSuggestion = (raw: string): string => {
  let text = raw.replace(/\r\n?/g, '\n')
  text = text.replace(/^```[a-zA-Z]*\n?/, '').replace(/\n?```\s*$/, '')
  text = text.trim()
  // 模型很爱给预填加「用户：」「我：」这类前缀
  text = text.replace(/^(用户|我|User|Me)\s*[:：]\s*/i, '')
  text = text.replace(/^["'“”「『]+/, '').replace(/["'“”」』]+$/, '')
  text = text.replace(/^\s+/, '')
  const lines = text.split('\n')
  if (lines.length > PREDICT_LIMITS.maxSuggestLines) {
    text = lines.slice(0, PREDICT_LIMITS.maxSuggestLines).join('\n')
  }
  if (text.length > PREDICT_LIMITS.maxSuggest) {
    text = text.slice(0, PREDICT_LIMITS.maxSuggest)
  }
  return text.trim()
}
