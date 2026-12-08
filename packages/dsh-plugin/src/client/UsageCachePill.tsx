import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { DatabaseIcon } from './icons'
import { formatCompactTokens, formatTokens } from './types'

interface TokenUsageSnapshot {
  uncachedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

interface PanelCoords {
  left: number
  top: number
}

function roundedPercentUnits(cacheReadTokens: number, denominator: number): number {
  const scale = 100
  const doubledScale = scale * 2
  const denominatorQuotient = Math.floor(denominator / doubledScale)
  const denominatorRemainder = denominator % doubledScale
  let lower = 0
  let upper = scale
  while (lower < upper) {
    const candidate = Math.floor((lower + upper + 1) / 2)
    const factor = candidate * 2 - 1
    const threshold =
      factor * denominatorQuotient + Math.ceil((factor * denominatorRemainder) / doubledScale)
    if (cacheReadTokens >= threshold) lower = candidate
    else upper = candidate - 1
  }
  return lower
}

function formatCacheHitPercent(cacheReadTokens: number, promptTokens: number): string | null {
  if (promptTokens <= 0) return null
  const missedInputTokens = promptTokens - cacheReadTokens
  if (missedInputTokens <= 0) return '100'

  const rounded = roundedPercentUnits(cacheReadTokens, promptTokens)
  if (rounded < 100) return String(rounded)

  let distinguishingPlaces = 1
  let scaledDoubleGap = missedInputTokens * 200
  const denominatorTens = Math.floor(promptTokens / 10)
  while (scaledDoubleGap <= denominatorTens) {
    scaledDoubleGap *= 10
    distinguishingPlaces += 1
  }
  const denominatorOnes = promptTokens % 10
  let roundedLoss = 5
  for (let loss = 1; loss < 5; loss += 1) {
    const factor = loss * 2 + 1
    const threshold = factor * denominatorTens + Math.floor((factor * denominatorOnes) / 10)
    if (scaledDoubleGap <= threshold) {
      roundedLoss = loss
      break
    }
  }
  return `99.${'9'.repeat(distinguishingPlaces - 1)}${10 - roundedLoss}`
}

export function UsageCachePill({
  sessionId,
  useProjection,
  useDocumentPortal,
  useDocumentViewport,
}: PropsRuntime<'conversation.composer.dock'>) {
  const DocumentPortal = useDocumentPortal()
  const viewport = useDocumentViewport()
  const usage = useProjection('tokenUsage' as never) as TokenUsageSnapshot | undefined
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<PanelCoords | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const dialogId = useId()

  useEffect(() => {
    setOpen(false)
  }, [sessionId])

  const reposition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const panelWidth = Math.min(330, Math.max(260, viewport.width - 24))
    const panelHeight = panelRef.current?.offsetHeight || 240
    const gap = 8

    const spaceAbove = rect.top - gap - 12
    const spaceBelow = viewport.height - rect.bottom - gap - 12
    const placeAbove = spaceAbove >= panelHeight || spaceAbove >= spaceBelow
    const top = placeAbove
      ? Math.max(12, rect.top - gap - panelHeight)
      : Math.min(viewport.height - panelHeight - 12, rect.bottom + gap)
    const left = Math.max(12, Math.min(rect.left, viewport.width - panelWidth - 12))

    setCoords({ left: Math.round(left), top: Math.round(top) })
  }, [viewport.height, viewport.width])

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null)
      return
    }
    reposition()
    window.addEventListener('resize', reposition)
    window.addEventListener('scroll', reposition, true)
    return () => {
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
    }
  }, [open, reposition, usage])

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) {
        return
      }
      setOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
    }
  }, [open])

  const handlePortalKeyDown = useCallback((event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      setOpen(false)
      triggerRef.current?.focus()
    }
  }, [])

  if (!usage) return null
  const billedInput =
    usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
  if (billedInput === 0 && usage.outputTokens === 0) return null

  const total = billedInput + usage.outputTokens
  const totalText = `${formatCompactTokens(total)} tok`
  const exactTotalText = `${formatTokens(total)} tok`
  const cacheHit = formatCacheHitPercent(usage.cacheReadTokens, billedInput)
  const cacheHitText = cacheHit !== null ? `缓存命中 ${cacheHit}%` : null
  const ariaLabel = cacheHitText ? `${totalText} · ${cacheHitText}` : totalText

  return (
    <span className="mz-dock-anchor" data-composer-stat="usage">
      <button
        ref={triggerRef}
        type="button"
        className="mz-dock-pill"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        aria-label={ariaLabel}
        title={ariaLabel}
        onClick={() => setOpen((prev) => !prev)}
      >
        <DatabaseIcon size={14} />
        <span className="mz-dock-label">
          <span>{totalText}</span>
          {cacheHitText !== null && (
            <>
              <span className="mz-dock-sep" aria-hidden="true">
                ·
              </span>
              <span>{cacheHitText}</span>
            </>
          )}
        </span>
      </button>

      {open && (
        <DocumentPortal onKeyDown={handlePortalKeyDown}>
          <div
            ref={panelRef}
            id={dialogId}
            className="mz-usage-panel"
            role="dialog"
            aria-label="Token 用量"
            style={
              coords
                ? { left: `${coords.left}px`, top: `${coords.top}px` }
                : { left: '-9999px', top: '-9999px', visibility: 'hidden' }
            }
          >
            <div className="mz-usage-title">
              <span className="mz-usage-title-label">
                <DatabaseIcon size={14} />
                <span>Token 用量</span>
              </span>
              <span className="mz-usage-title-val mz-tabular">{exactTotalText}</span>
            </div>

            <div className="mz-usage-rule" aria-hidden="true" />

            <dl className="mz-usage-dl mz-tabular">
              {cacheHit !== null && (
                <>
                  <dt>缓存命中</dt>
                  <dd>{cacheHit}%</dd>
                </>
              )}
              <dt>输入</dt>
              <dd>{formatTokens(usage.uncachedInputTokens)} tok</dd>
              <dt>缓存读取</dt>
              <dd>{formatTokens(usage.cacheReadTokens)} tok</dd>
              {usage.cacheWriteTokens !== 0 && (
                <>
                  <dt>缓存写入</dt>
                  <dd>{formatTokens(usage.cacheWriteTokens)} tok</dd>
                </>
              )}
              <dt>输出</dt>
              <dd>{formatTokens(usage.outputTokens)} tok</dd>
            </dl>

            <div className="mz-usage-rule" aria-hidden="true" />

            <div className="mz-usage-morphize-note">
              <strong>Morphize 活跃上下文</strong>
              <span>
                按需精简与重组上下文会降低 KV 缓存命中率，但单轮实际输入 Token 更少、整体消耗更可控。
              </span>
            </div>
          </div>
        </DocumentPortal>
      )}
    </span>
  )
}
