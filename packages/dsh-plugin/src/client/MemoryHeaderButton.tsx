import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { useMorphizeSession } from './api'
import { MemoryChipIcon } from './icons'
import { pressureLabel, pressureTone } from './types'

export interface MemoryHeaderButtonInjected {
  openInspector: () => void
}

export type MemoryHeaderButtonProps = PropsRuntime<'conversation.session.header.utilities'> &
  MemoryHeaderButtonInjected

export function MemoryHeaderButton({ sessionId, openInspector }: MemoryHeaderButtonProps) {
  const { snapshot } = useMorphizeSession(sessionId, true)
  const pressure = snapshot.state?.pressure
  const tone = pressure ? pressureTone(pressure.level) : 'normal'
  const hint = pressure
    ? `打开 Morphize 上下文面板 (${pressureLabel(pressure.level)})`
    : '打开 Morphize 上下文面板'

  return (
    <button
      type="button"
      className="mz-header-btn"
      data-tone={tone}
      onClick={openInspector}
      title={hint}
      aria-label={hint}
    >
      <MemoryChipIcon size={15} />
      <span className="mz-header-btn-label">上下文</span>
      {tone !== 'normal' && <span className="mz-dot" data-tone={tone} aria-hidden="true" />}
    </button>
  )
}
