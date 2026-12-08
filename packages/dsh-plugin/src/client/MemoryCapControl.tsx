import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { useMorphizeSession } from './api'
import { MemoryChipIcon } from './icons'
import { MemoryBar, MemoryRing } from './MemoryBar'
import {
  formatCompactTokens,
  formatTokens,
  HARD_LIMIT_PRESETS,
  MAX_HARD_LIMIT,
  MIN_HARD_LIMIT,
  parseCustomLimitInput,
  pressureLabel,
  pressureTone,
} from './types'

export interface MemoryCapControlInjected {
  openInspector: () => void
}

export type MemoryCapControlProps = PropsRuntime<'conversation.input.right'> &
  MemoryCapControlInjected

interface PopoverCoords {
  left: number
  top: number
  placement: 'above' | 'below'
}

export function MemoryCapControl({
  sessionId,
  useDocumentPortal,
  useDocumentViewport,
  openInspector,
}: MemoryCapControlProps) {
  const DocumentPortal = useDocumentPortal()
  const viewport = useDocumentViewport()
  const { snapshot, store } = useMorphizeSession(sessionId, true)
  const [open, setOpen] = useState(false)
  const [customInput, setCustomInput] = useState('')
  const [inputError, setInputError] = useState<string | null>(null)
  const [coords, setCoords] = useState<PopoverCoords | null>(null)

  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const popoverId = useId()

  // Close popover whenever active session changes
  useEffect(() => {
    setOpen(false)
    setInputError(null)
  }, [sessionId])

  const reposition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const popoverWidth = Math.min(304, Math.max(260, viewport.width - 24))
    const estimatedHeight = popoverRef.current?.offsetHeight || 316
    const gap = 8

    const spaceAbove = rect.top - gap - 12
    const spaceBelow = viewport.height - rect.bottom - gap - 12
    const placement: 'above' | 'below' =
      spaceAbove >= estimatedHeight || spaceAbove >= spaceBelow ? 'above' : 'below'

    const rawTop =
      placement === 'above'
        ? Math.max(12, rect.top - gap - estimatedHeight)
        : Math.min(viewport.height - estimatedHeight - 12, rect.bottom + gap)

    const rawLeft = rect.right - popoverWidth
    const clampedLeft = Math.max(12, Math.min(rawLeft, viewport.width - popoverWidth - 12))

    setCoords({
      left: Math.round(clampedLeft),
      top: Math.round(rawTop),
      placement,
    })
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
  }, [open, reposition, snapshot.state])

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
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

  const state = snapshot.state
  const pressure = state?.pressure
  const budget = state?.budget
  const tone = pressure ? pressureTone(pressure.level) : 'normal'

  const usedLabel = pressure ? formatCompactTokens(pressure.estimatedTokens) : '0'
  const capLabel = budget
    ? budget.sessionHardTokenLimit !== null
      ? formatCompactTokens(budget.effectiveHardLimit)
      : 'Auto'
    : 'Auto'

  const handleSelectPreset = async (value: number | null) => {
    if (!store || snapshot.savingLimit) return
    setInputError(null)
    await store.setHardLimit(value)
  }

  const handleCustomSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!store || snapshot.savingLimit) return
    const parsed = parseCustomLimitInput(customInput)
    if (parsed === null) {
      setInputError(`请输入 ${MIN_HARD_LIMIT} ~ ${MAX_HARD_LIMIT}（如 96k 或 96000）`)
      return
    }
    setInputError(null)
    const ok = await store.setHardLimit(parsed)
    if (ok) {
      setCustomInput('')
    }
  }

  const freeTokens = pressure
    ? Math.max(0, pressure.hardLimit - pressure.estimatedTokens)
    : 0
  const effectiveInboxTokens = pressure
    ? Math.max(
        pressure.inboxTokens,
        pressure.estimatedTokens - pressure.mindTokens - pressure.overheadTokens,
      )
    : 0
  const usagePct =
    pressure && budget && budget.effectiveHardLimit > 0
      ? (pressure.estimatedTokens / budget.effectiveHardLimit) * 100
      : 0
  const usagePercentLabel =
    usagePct === 0 ? '0%' : usagePct < 10 ? `${usagePct.toFixed(1)}%` : `${Math.round(usagePct)}%`

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="mz-cap-trigger"
        data-open={open ? 'true' : 'false'}
        data-tone={tone}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popoverId : undefined}
        onClick={() => setOpen((prev) => !prev)}
        title="调整活跃上下文上限"
      >
        <MemoryRing pressure={pressure} size={16} />
        <span className="mz-cap-readout mz-tabular">
          <span>{usedLabel}</span>
          <span className="mz-cap-sep">/</span>
          <span className="mz-cap-limit">{capLabel}</span>
        </span>
        {tone !== 'normal' && <span className="mz-dot" data-tone={tone} aria-hidden="true" />}
      </button>

      {open && (
        <DocumentPortal onKeyDown={handlePortalKeyDown}>
          <div
            ref={popoverRef}
            id={popoverId}
            role="dialog"
            aria-label="Morphize 活跃上下文设置"
            className="mz-cap-popover"
            data-placement={coords?.placement ?? 'above'}
            style={
              coords
                ? { left: `${coords.left}px`, top: `${coords.top}px` }
                : { left: '-9999px', top: '-9999px', visibility: 'hidden' }
            }
          >
            <div className="mz-popover-head">
              <div className="mz-popover-title-row">
                <MemoryChipIcon size={15} className="mz-popover-title-icon" />
                <span className="mz-popover-title">活跃上下文</span>
              </div>
              {pressure && (
                <span className="mz-badge" data-tone={tone}>
                  {pressureLabel(pressure.level)}
                </span>
              )}
            </div>

            {pressure && budget ? (
              <>
                <div className="mz-popover-meter">
                  <div className="mz-popover-usage mz-tabular">
                    <span className="mz-popover-usage-nums">
                      <strong>{formatTokens(pressure.estimatedTokens)}</strong>
                      <span>/ {formatTokens(budget.effectiveHardLimit)} tok</span>
                    </span>
                    <span className="mz-popover-pct" data-tone={tone}>
                      {usagePercentLabel}
                    </span>
                  </div>
                  <MemoryBar pressure={pressure} variant="detailed" />
                  <div className="mz-popover-breakdown mz-tabular">
                    <span className="mz-kv-dot" data-series="mind">
                      Mind {formatCompactTokens(pressure.mindTokens)}
                    </span>
                    <span className="mz-kv-dot" data-series="inbox">
                      Inbox {formatCompactTokens(effectiveInboxTokens)}
                    </span>
                    <span className="mz-kv-dot" data-series="free">
                      空闲 {formatCompactTokens(freeTokens)}
                    </span>
                  </div>
                  {state?.inspection && (
                    <div className="mz-popover-db-row mz-tabular">
                      <span>历史归档</span>
                      <span>
                        {state.inspection.totalObservations} 条 · 归档{' '}
                        {state.inspection.retiredObservations}
                      </span>
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="mz-popover-loading">
                {snapshot.error ? `加载失败: ${snapshot.error}` : '正在读取当前会话活跃窗口状态…'}
              </div>
            )}

            <div className="mz-preset-section">
              <div className="mz-preset-grid" role="group" aria-label="容量预设">
                {HARD_LIMIT_PRESETS.map((preset) => {
                  const active =
                    budget !== undefined && budget.sessionHardTokenLimit === preset.value
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      className="mz-preset-btn mz-tabular"
                      data-active={active ? 'true' : 'false'}
                      disabled={snapshot.savingLimit || !store}
                      onClick={() => void handleSelectPreset(preset.value)}
                    >
                      {preset.label}
                    </button>
                  )
                })}
              </div>

              <form className="mz-custom-form" onSubmit={(e) => void handleCustomSubmit(e)}>
                <input
                  type="text"
                  className="mz-custom-input mz-tabular"
                  value={customInput}
                  onChange={(e) => {
                    setCustomInput(e.target.value)
                    if (inputError) setInputError(null)
                  }}
                  placeholder="自定义上限，如 96k"
                  aria-label="自定义活跃上下文上限"
                  disabled={snapshot.savingLimit || !store}
                />
                <button
                  type="submit"
                  className="mz-custom-apply"
                  disabled={snapshot.savingLimit || !store || customInput.trim().length === 0}
                >
                  应用
                </button>
              </form>
              {inputError && <div className="mz-inline-error">{inputError}</div>}
              {snapshot.error && budget && <div className="mz-inline-error">{snapshot.error}</div>}
            </div>

            <div className="mz-popover-foot">
              <button
                type="button"
                className="mz-inspector-link"
                onClick={() => {
                  setOpen(false)
                  openInspector()
                }}
              >
                打开上下文面板
              </button>
            </div>
          </div>
        </DocumentPortal>
      )}
    </>
  )
}
