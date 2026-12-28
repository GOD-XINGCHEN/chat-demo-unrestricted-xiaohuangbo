import { useCallback, useEffect, useRef, useState } from 'react'
import { useChatStore } from '../../services/chat/store.js'
import { runPredict } from '../../services/chat/predict.js'
import { readPredictContext } from '../../services/chat/predictContext.js'
import {
  PREDICT_LIMITS,
  buildPredictTranscript,
  shouldRequestPredict,
} from '../../services/chat/predictText.js'

export type UsePredictOptions = {
  sessionId: string | null
  /** 当前草稿原文；预填只在输入框为空时触发 */
  text: string
  /** 设置里的总开关 */
  enabled: boolean
  hasKey: boolean
  busy: boolean
  composing: boolean
  localModel: boolean
}

/** 同一段上下文的预填结果缓存上限：反复清空输入框时直接命中，不再花钱 */
const CACHE_LIMIT = 20

/**
 * 输入框预填（2.7.77）：输入框为空时，按整段对话预填一整条用户可能要发的消息。
 *
 * 计费护栏：防抖 + 两次请求最小间隔 + 同一段上下文只请求一次（缓存）+ 失败静默；
 * 文本一变、上下文一变就中止在途请求。
 */
export const usePredict = (options: UsePredictOptions) => {
  const { sessionId, text, enabled, hasKey, busy, composing, localModel } = options
  const [suggestion, setSuggestion] = useState('')
  const controllerRef = useRef<AbortController | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastAtRef = useRef(0)
  const cacheRef = useRef(new Map<string, string>())

  // 上下文版本：会话 id + 消息条数 + 最后一条 id。流式期间这三者都不变，不会每帧重跑；
  // 发完一条消息、切换会话时才会变，正好触发下一次预填。
  const version = useChatStore((state) => {
    const session = sessionId ? state.sessionCache[sessionId] : undefined
    if (!session) {
      return ''
    }
    const last = session.messages[session.messages.length - 1]
    return `${sessionId}|${session.messages.length}|${last?.id ?? ''}`
  })

  const stop = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    controllerRef.current?.abort()
    controllerRef.current = null
  }, [])

  const dismiss = useCallback(() => {
    stop()
    setSuggestion('')
  }, [stop])

  useEffect(() => {
    setSuggestion('')
    stop()
    if (
      !shouldRequestPredict({
        text,
        enabled,
        hasKey,
        busy,
        composing,
        localModel,
        hasContext: version !== '',
      })
    ) {
      return
    }
    const entries = readPredictContext(sessionId)
    if (entries.length === 0) {
      return
    }
    const transcript = buildPredictTranscript(entries)
    if (transcript === '') {
      return
    }
    const cached = cacheRef.current.get(transcript)
    if (cached !== undefined) {
      setSuggestion(cached)
      return
    }
    const elapsed = Date.now() - lastAtRef.current
    const wait = Math.max(PREDICT_LIMITS.debounceMs, PREDICT_LIMITS.minIntervalMs - elapsed)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      const controller = new AbortController()
      controllerRef.current = controller
      lastAtRef.current = Date.now()
      runPredict(entries, { signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted || result.text === '') {
            return
          }
          const cache = cacheRef.current
          cache.set(transcript, result.text)
          if (cache.size > CACHE_LIMIT) {
            const oldest = cache.keys().next().value
            if (oldest !== undefined) {
              cache.delete(oldest)
            }
          }
          setSuggestion(result.text)
        })
        .catch(() => {
          // 预填失败一律静默：网络抖动 / 没 Key / 取消都不该弹 toast 打扰打字
        })
    }, wait)
    return stop
  }, [sessionId, version, text, enabled, hasKey, busy, composing, localModel, stop])

  return { suggestion, dismiss }
}
