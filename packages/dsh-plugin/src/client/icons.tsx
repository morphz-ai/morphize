import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives/client'

function baseSvgProps(size = 16, className?: string) {
  return {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className,
    'aria-hidden': true as const,
  }
}

export function MemoryChipIcon({ size = 16, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <rect x="3.5" y="3.5" width="9" height="9" rx="1.75" />
      <rect x="6" y="6" width="4" height="4" rx="0.75" />
      <path d="M6 1.75V3.5M10 1.75V3.5M6 12.5V14.25M10 12.5V14.25M1.75 6H3.5M1.75 10H3.5M12.5 6H14.25M12.5 10H14.25" />
    </svg>
  )
}

export function MindLayersIcon({ size = 16, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <path d="M8 2.25L2.5 5.25L8 8.25L13.5 5.25L8 2.25Z" />
      <path d="M2.5 8.15L8 11.15L13.5 8.15" />
      <path d="M2.5 11.05L8 14.05L13.5 11.05" />
    </svg>
  )
}

export function InboxTrayIcon({ size = 16, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <path d="M3 3.25H13L14 9.5V12.5C14 13.05 13.55 13.5 13 13.5H3C2.45 13.5 2 13.05 2 12.5V9.5L3 3.25Z" />
      <path d="M2.25 9.5H5.5L6.5 11H9.5L10.5 9.5H13.75" />
    </svg>
  )
}

export function ArchiveSearchIcon({ size = 16, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <circle cx="7" cy="7" r="4.25" />
      <path d="M10.2 10.2L13.75 13.75" />
    </svg>
  )
}

export function RefreshIcon({ size = 16, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <path d="M13.25 4.75V2.25M13.25 4.75H10.75M13.25 4.75L11.65 3.35A5.25 5.25 0 1 0 13 9.25" />
    </svg>
  )
}

export function ChevronIcon({
  size = 16,
  className,
  direction = 'down',
}: IconProps & { direction?: 'up' | 'down' | 'right' }) {
  const path =
    direction === 'up'
      ? 'M4.25 9.75L8 6L11.75 9.75'
      : direction === 'right'
        ? 'M6 4.25L9.75 8L6 11.75'
        : 'M4.25 6.25L8 10L11.75 6.25'
  return (
    <svg {...baseSvgProps(size, className)}>
      <path d={path} />
    </svg>
  )
}

export function LockIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <rect x="3.25" y="7" width="9.5" height="6.5" rx="1.5" />
      <path d="M5.25 7V5.25A2.75 2.75 0 0 1 10.75 5.25V7" />
    </svg>
  )
}

export function ExternalPanelIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.75" />
      <path d="M9.75 2.75V13.25" />
    </svg>
  )
}

export function CodeBracesIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <path d="M5.5 3.25C4.25 3.25 4 4.1 4 5V6.6C4 7.35 3.3 7.85 2.5 8C3.3 8.15 4 8.65 4 9.4V11C4 11.9 4.25 12.75 5.5 12.75" />
      <path d="M10.5 3.25C11.75 3.25 12 4.1 12 5V6.6C12 7.35 12.7 7.85 13.5 8C12.7 8.15 12 8.65 12 9.4V11C12 11.9 11.75 12.75 10.5 12.75" />
    </svg>
  )
}

export function CloseIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <path d="M4.25 4.25L11.75 11.75M11.75 4.25L4.25 11.75" />
    </svg>
  )
}

export function RelationArrowIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <path d="M3 8H12.5M9.5 4.75L12.75 8L9.5 11.25" />
    </svg>
  )
}

export function CheckpointFlagIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <path d="M3.5 2.5V13.75" />
      <path d="M3.5 3.25H11.75L10.1 6L11.75 8.75H3.5" />
    </svg>
  )
}

export function DatabaseIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <ellipse cx="8" cy="4.25" rx="4.75" ry="1.75" />
      <path d="M3.25 4.25V11.75C3.25 12.72 5.38 13.5 8 13.5C10.62 13.5 12.75 12.72 12.75 11.75V4.25" />
      <path d="M3.25 8C3.25 8.97 5.38 9.75 8 9.75C10.62 9.75 12.75 8.97 12.75 8" />
    </svg>
  )
}

export function GraphNetworkIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <circle cx="3.5" cy="4.25" r="1.65" />
      <circle cx="3.5" cy="11.75" r="1.65" />
      <circle cx="12.25" cy="8" r="1.85" />
      <path d="M5.1 4.9L10.5 7.3M5.1 11.1L10.5 8.7" />
    </svg>
  )
}

export function ListRowsIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <path d="M3 4.25H13M3 8H13M3 11.75H10" />
    </svg>
  )
}

export function FileCodeIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <path d="M4.25 2.25H9.5L12.5 5.25V13.25C12.5 13.53 12.28 13.75 12 13.75H4.25C3.7 13.75 3.25 13.3 3.25 12.75V3.25C3.25 2.7 3.7 2.25 4.25 2.25Z" />
      <path d="M9.25 2.25V5.5H12.5" />
      <path d="M6.25 8.5L5 9.75L6.25 11M9.75 8.5L11 9.75L9.75 11" />
    </svg>
  )
}

export function CopyIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <rect x="5.5" y="5.5" width="7.75" height="7.75" rx="1.4" />
      <path d="M10.5 5.5V3.75C10.5 3.06 9.94 2.5 9.25 2.5H3.75C3.06 2.5 2.5 3.06 2.5 3.75V9.25C2.5 9.94 3.06 10.5 3.75 10.5H5.5" />
    </svg>
  )
}

export function CheckIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <path d="M3.25 8.5L6.5 11.75L12.75 4.5" />
    </svg>
  )
}

export function ZoomInIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.35 10.35L13.5 13.5M7 5.25V8.75M5.25 7H8.75" />
    </svg>
  )
}

export function ZoomOutIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.35 10.35L13.5 13.5M5.25 7H8.75" />
    </svg>
  )
}

export function FitViewIcon({ size = 14, className }: IconProps) {
  return (
    <svg {...baseSvgProps(size, className)}>
      <path d="M2.5 5.5V2.5H5.5M10.5 2.5H13.5V5.5M13.5 10.5V13.5H10.5M5.5 13.5H2.5V10.5" />
      <circle cx="8" cy="8" r="1.25" />
    </svg>
  )
}
