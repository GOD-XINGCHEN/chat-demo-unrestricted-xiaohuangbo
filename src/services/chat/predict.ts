/**
 * 输入框预填的请求执行器（2.7.77）。
 *
 * 与酒馆一次性 AI 任务（tavern/aiRun.ts）同款管线：云端走 streamMessage、关思考、temperature 0，
 * 只取正文，不落任何会话。区别在计费口径——预填记进账本的 predict 子结构（v5），
 * token 与费用照常进日 / 模型总计与今日额度提醒，但不占会话维度、不进会话排行：
 * 它是「帮你打字」的辅助调用，不是对话的一轮。
 *
 * 上下文由调用方从会话里读好传进来（见 predictContext.ts）：本模块刻意不 import chat store，
 * 这样 Node 能直接加载它做单测。
 */
import { streamMessage } from '../api/client.js'
import { isLocalModel } from '../local/catalog.js'
import { useSettings } from '../settings.js'
import { createRequestUsageRecorder } from './usageLedger.js'
import {
  buildPredictPrompt,
  sanitizeSuggestion,
  PREDICT_LIMITS,
  type PredictContextEntry,
} from './predictText.js'

/** 预填实际使用的模型：设置里选了用选的，没选跟随当前聊天模型 */
export const predictModelId = (): string => {
  const state = useSettings.getState()
  const picked = (state.predictModel ?? '').trim()
  return picked !== '' ? picked : state.model
}

export type PredictResult = { text: string; model: string }

/**
 * 按整段对话请求一次预填。失败（没 Key、本地模型、网络、取消）一律抛错，
 * 由调用方静默吞掉：预填只是锦上添花，不该用 toast 打扰正在打字的人。
 */
export const runPredict = async (
  entries: PredictContextEntry[],
  options?: { signal?: AbortSignal }
): Promise<PredictResult> => {
  const settings = useSettings.getState()
  const apiKey = (settings.apiKey ?? '').trim()
  if (apiKey === '') {
    throw new Error('缺少 API Key')
  }
  const model = predictModelId()
  if (model === '' || isLocalModel(model)) {
    throw new Error('预填不支持本地模型')
  }
  if (entries.length === 0) {
    throw new Error('没有可用的对话上下文')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PREDICT_LIMITS.timeoutMs)
  const forward = options?.signal
  const onAbort = () => controller.abort()
  if (forward) {
    if (forward.aborted) {
      clearTimeout(timer)
      throw new Error('已取消')
    }
    forward.addEventListener('abort', onAbort, { once: true })
  }
  const requestUsage = createRequestUsageRecorder(model, { kind: 'predict' })
  const { system, user } = buildPredictPrompt(entries)
  try {
    const events = streamMessage(
      apiKey,
      {
        model,
        system,
        messages: [{ role: 'user', content: user }],
        thinking: { type: 'disabled' },
        temperature: 0,
        max_tokens: PREDICT_LIMITS.maxTokens,
        tools: [],
      },
      controller.signal
    )
    let output = ''
    for await (const event of events) {
      requestUsage.observe(event)
      if (event.type === 'content_block_start' && event.content_block.type === 'text') {
        output += event.content_block.text
      } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        output += event.delta.text
      }
    }
    return { text: sanitizeSuggestion(output), model }
  } finally {
    // 与酒馆 / 压缩摘要同款口径：即便中途取消，已上报的 usage 也照常入账；未收到则不记
    requestUsage.record()
    clearTimeout(timer)
    if (forward) {
      forward.removeEventListener('abort', onAbort)
    }
  }
}
