import { useCallback, useEffect, useRef, useState } from 'react'
import { runPredict } from '../../services/chat/predict.js'
import { PREDICT_LIMITS, shouldRequestPredict } from '../../services/chat/predictText.js'

export type UsePredictOptions = {
  /** 当前草稿原文 */
  text: string
  /** 设置里的总开关 */
  enabled: boolean
  hasKey: boolean
  busy: boolean
  composing: boolean
  caretAtEnd: boolean
  localModel: boolean
}

/** 同一段文本的补全结果缓存上限：删删改改回到同一句时直接命中，不再花钱 */
const CACHE_LIMIT = 50

/**
 * 输入框预输入（2.7.77）：停止输入一小会儿后请求一次补全，文本一变就中止在途请求。
 *
 * 计费护栏：防抖 + 两次请求最小间隔 + 同一段文本只请求一次（缓存）+ 失败静默。
 * 返回的 suggestion 只对「生成时的那段文本」有效，文本变了立刻作废——
 * 所以采纳（Tab / 回车）之后不会出现「补全叠在旧文本上」的错位。
 */
export const usePredict = (options: UsePredictOptions) => {
  const { text, enabled, hasKey, busy, composing, caretAtEnd, localModel } = options
  const [suggestion, setSuggestion] = useState('')
  const [forText, setForText] = useState('')
  const controllerRef = useRef<AbortController | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastAtRef = useRef(0)
  const cacheRef = useRef(new Map<string, string>())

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
    setForText('')
  }, [stop])

  useEffect(() => {
    setSuggestion('')
    setForText('')
    stop()
    if (!shouldRequestPredict({ text, enabled, hasKey, busy, composing, caretAtEnd, localModel })) {
      return
    }
    const cached = cacheRef.current.get(text)
    if (cached !== undefined) {
      setSuggestion(cached)
      setForText(text)
      return
    }
    const elapsed = Date.now() - lastAtRef.current
    const wait = Math.max(PREDICT_LIMITS.debounceMs, PREDICT_LIMITS.minIntervalMs - elapsed)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      const controller = new AbortController()
      controllerRef.current = controller
      lastAtRef.current = Date.now()
      runPredict(text, { signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted || result.text === '') {
            return
          }
          const cache = cacheRef.current
          cache.set(text, result.text)
          if (cache.size > CACHE_LIMIT) {
            const oldest = cache.keys().next().value
            if (oldest !== undefined) {
              cache.delete(oldest)
            }
          }
          setSuggestion(result.text)
          setForText(text)
        })
        .catch(() => {
          // 预输入失败一律静默：网络抖动 / 没 Key / 取消都不该弹 toast 打扰打字
        })
    }, wait)
    return stop
  }, [text, enabled, hasKey, busy, composing, caretAtEnd, localModel, stop])

  return {
    /** 当前可显示的补全文本；文本已变或已采纳时为空串 */
    suggestion: suggestion !== '' && forText === text ? suggestion : '',
    dismiss,
  }
}
