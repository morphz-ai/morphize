import type { ContextPressureDto } from './types'
import { formatTokens, pressureLabel, pressureTone } from './types'

export interface MemoryRingProps {
  pressure?: ContextPressureDto
  size?: number
  strokeWidth?: number
}

export function MemoryRing({
  pressure,
  size = 16,
  strokeWidth = 2.1,
}: MemoryRingProps) {
  const center = 8
  const radius = 5.75
  const circumference = 2 * Math.PI * radius
  const hard = pressure ? Math.max(1, pressure.hardLimit) : 1

  const overflowTokens = pressure
    ? Math.max(
        0,
        pressure.estimatedTokens -
          pressure.mindTokens -
          pressure.inboxTokens -
          pressure.overheadTokens,
      )
    : 0
  let mindFrac = pressure ? Math.max(0, pressure.mindTokens / hard) : 0
  let inboxFrac = pressure ? Math.max(0, (pressure.inboxTokens + overflowTokens) / hard) : 0
  let overheadFrac = pressure ? Math.max(0, pressure.overheadTokens / hard) : 0
  const sumFrac = mindFrac + inboxFrac + overheadFrac

  if (sumFrac > 1) {
    mindFrac /= sumFrac
    inboxFrac /= sumFrac
    overheadFrac /= sumFrac
  } else if (pressure && pressure.estimatedTokens > 0 && sumFrac > 0 && sumFrac < 0.04) {
    // Ensure tiny non-zero memory usage remains visibly distinct on a 16px ring.
    const boost = 0.04 - sumFrac
    if (inboxFrac >= mindFrac && inboxFrac >= overheadFrac) {
      inboxFrac += boost
    } else if (mindFrac >= overheadFrac) {
      mindFrac += boost
    } else {
      overheadFrac += boost
    }
  }

  const mindLen = mindFrac * circumference
  const inboxLen = inboxFrac * circumference
  const overheadLen = overheadFrac * circumference
  const tone = pressure ? pressureTone(pressure.level) : 'normal'
  const label = pressure
    ? `活跃上下文 ${formatTokens(pressure.estimatedTokens)} / ${formatTokens(hard)} tokens (${pressureLabel(pressure.level)}): Mind ${formatTokens(pressure.mindTokens)}, Inbox ${formatTokens(pressure.inboxTokens)}, 协议开销 ${formatTokens(pressure.overheadTokens)}`
    : '上下文状态加载中'

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="mz-ring"
      data-tone={tone}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={hard}
      aria-valuenow={pressure ? Math.min(hard, Math.max(0, pressure.estimatedTokens)) : 0}
    >
      <circle
        className="mz-ring-track"
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        strokeWidth={strokeWidth}
      />
      <g transform={`rotate(-90 ${center} ${center})`}>
        {mindLen > 0 && (
          <circle
            className="mz-ring-seg mz-ring-seg--mind"
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            strokeWidth={strokeWidth}
            strokeLinecap="butt"
            strokeDasharray={`${mindLen.toFixed(2)} ${circumference.toFixed(2)}`}
            strokeDashoffset={0}
          />
        )}
        {inboxLen > 0 && (
          <circle
            className="mz-ring-seg mz-ring-seg--inbox"
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            strokeWidth={strokeWidth}
            strokeLinecap="butt"
            strokeDasharray={`${inboxLen.toFixed(2)} ${circumference.toFixed(2)}`}
            strokeDashoffset={(-mindLen).toFixed(2)}
          />
        )}
        {overheadLen > 0 && (
          <circle
            className="mz-ring-seg mz-ring-seg--overhead"
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            strokeWidth={strokeWidth}
            strokeLinecap="butt"
            strokeDasharray={`${overheadLen.toFixed(2)} ${circumference.toFixed(2)}`}
            strokeDashoffset={(-(mindLen + inboxLen)).toFixed(2)}
          />
        )}
      </g>
      {pressure?.level === 'critical' && (
        <circle className="mz-ring-center-alert" cx={center} cy={center} r={1.8} />
      )}
    </svg>
  )
}

export interface MemoryBarProps {
  pressure: ContextPressureDto
  variant?: 'compact' | 'detailed'
}

function clampPct(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(100, Math.max(0, value))
}

export function MemoryBar({ pressure, variant = 'detailed' }: MemoryBarProps) {
  const hard = Math.max(1, pressure.hardLimit)
  const overflowTokens = Math.max(
    0,
    pressure.estimatedTokens - pressure.mindTokens - pressure.inboxTokens - pressure.overheadTokens,
  )
  const mindPct = clampPct((pressure.mindTokens / hard) * 100)
  const inboxPct = clampPct((pressure.inboxTokens / hard) * 100)
  const overflowPct = clampPct((overflowTokens / hard) * 100)
  const overheadPct = clampPct((pressure.overheadTokens / hard) * 100)
  const softMarkerPct = clampPct((pressure.softLimit / hard) * 100)
  const criticalMarkerPct = clampPct((pressure.criticalLimit / hard) * 100)
  const tone = pressureTone(pressure.level)

  const label = `活跃上下文 ${formatTokens(pressure.estimatedTokens)} / ${formatTokens(hard)} tokens (${pressureLabel(pressure.level)}): Mind ${formatTokens(pressure.mindTokens)}, Inbox ${formatTokens(pressure.inboxTokens)}, 协议开销 ${formatTokens(pressure.overheadTokens)}`

  return (
    <div
      className={`mz-bar mz-bar--${variant}`}
      data-tone={tone}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={hard}
      aria-valuenow={Math.min(hard, Math.max(0, pressure.estimatedTokens))}
      title={label}
    >
      <div className="mz-bar-track">
        {mindPct > 0 && (
          <span
            className="mz-bar-seg mz-bar-seg--mind"
            style={{ width: `${mindPct.toFixed(2)}%` }}
          />
        )}
        {inboxPct > 0 && (
          <span
            className="mz-bar-seg mz-bar-seg--inbox"
            style={{ width: `${inboxPct.toFixed(2)}%` }}
          />
        )}
        {overflowPct > 0 && (
          <span
            className="mz-bar-seg mz-bar-seg--overflow"
            style={{ width: `${overflowPct.toFixed(2)}%` }}
            title={`未驻留活跃观察约 ${formatTokens(overflowTokens)} tokens`}
          />
        )}
        {overheadPct > 0 && (
          <span
            className="mz-bar-seg mz-bar-seg--overhead"
            style={{ width: `${overheadPct.toFixed(2)}%` }}
          />
        )}
      </div>

      {variant === 'detailed' && (
        <>
          {softMarkerPct > 2 && softMarkerPct < 98 && (
            <span
              className="mz-bar-marker mz-bar-marker--soft"
              style={{ left: `${softMarkerPct.toFixed(2)}%` }}
              title={`软阈值 ${formatTokens(pressure.softLimit)} tokens`}
              aria-hidden="true"
            />
          )}
          {criticalMarkerPct > 2 && criticalMarkerPct < 99 && (
            <span
              className="mz-bar-marker mz-bar-marker--critical"
              style={{ left: `${criticalMarkerPct.toFixed(2)}%` }}
              title={`临界触发线 ${formatTokens(pressure.criticalLimit)} tokens`}
              aria-hidden="true"
            />
          )}
        </>
      )}
    </div>
  )
}
