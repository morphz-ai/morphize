import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
} from 'd3-force'
import type { Simulation, SimulationLinkDatum, SimulationNodeDatum } from 'd3-force'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { MemorySessionStore } from './api'
import { CloseIcon, FitViewIcon, GraphNetworkIcon, LockIcon, ZoomInIcon, ZoomOutIcon } from './icons'
import { humanizeFrameBody } from './sexpr-view'
import type {
  ActiveObservationSummaryDto,
  FrameSummaryDto,
  RecallHitDto,
  RelationSummaryDto,
} from './types'
import { formatSourceRef } from './types'

export interface MindGraphProps {
  frames: FrameSummaryDto[]
  relations: RelationSummaryDto[]
  activeObservations: ActiveObservationSummaryDto[]
  store: MemorySessionStore | null
  onLocateFrameInList: (frameId: string) => void
}

type EvidenceStatus = 'resident' | 'active' | 'archived'

interface FrameNodeDatum extends SimulationNodeDatum {
  key: string
  kind: 'frame'
  id: string
  frame: FrameSummaryDto
  tag: string | null
  caption: string
  summary: string
  degree: number
  r: number
  highlightT: number
  dimT: number
}

interface EvidenceNodeDatum extends SimulationNodeDatum {
  key: string
  kind: 'evidence'
  id: string
  rawSource: string
  refSeq: number
  turn: number | null
  status: EvidenceStatus
  preview: string | null
  connectedFrameIds: string[]
  r: number
  highlightT: number
  dimT: number
}

type GraphNodeDatum = FrameNodeDatum | EvidenceNodeDatum

interface GraphLinkDatum extends SimulationLinkDatum<GraphNodeDatum> {
  key: string
  kind: 'provenance' | 'relation'
  fromKey: string
  toKey: string
  relationLabel?: string
  status?: EvidenceStatus
  multiHost?: boolean
  bend: number
  highlightT: number
  dimT: number
}

type SelectedGraphNode =
  | { kind: 'frame'; id: string }
  | { kind: 'evidence'; id: string }

interface EvidenceDrawerState {
  id: string
  loading: boolean
  error: string | null
  hit: RecallHitDto | null
}

interface Palette {
  isDark: boolean
  bg: string
  ambientGlow: string
  mindFill: string
  mindFocus: string
  mindHalo: string
  retiringFill: string
  retiringFocus: string
  retiringHalo: string
  protectedRing: string
  residentFill: string
  residentFocus: string
  residentHalo: string
  activeFill: string
  activeFocus: string
  activeHalo: string
  archivedFill: string
  archivedFocus: string
  archivedHalo: string
  linkProv: string
  linkProvActive: string
  linkRel: string
  linkRelActive: string
  pulseProv: string
  pulseRel: string
  textPrimary: string
  textMuted: string
  textTag: string
  textStroke: string
  pillBg: string
  pillBorder: string
  pillText: string
}

const DARK_PALETTE: Palette = {
  isDark: true,
  bg: '#111318',
  ambientGlow: 'rgba(125, 143, 255, 0.055)',
  mindFill: '#8d9eff',
  mindFocus: '#c7d2fe',
  mindHalo: 'rgba(147, 165, 255, 0.24)',
  retiringFill: '#d4a359',
  retiringFocus: '#f3cd8a',
  retiringHalo: 'rgba(212, 163, 89, 0.24)',
  protectedRing: 'rgba(52, 211, 153, 0.85)',
  residentFill: '#5a9cb8',
  residentFocus: '#7bd3f0',
  residentHalo: 'rgba(90, 156, 184, 0.24)',
  activeFill: '#52998e',
  activeFocus: '#6ee7d4',
  activeHalo: 'rgba(82, 153, 142, 0.22)',
  archivedFill: '#525b6e',
  archivedFocus: '#94a3b8',
  archivedHalo: 'rgba(148, 163, 184, 0.2)',
  linkProv: 'rgba(148, 163, 184, 0.18)',
  linkProvActive: 'rgba(147, 165, 255, 0.76)',
  linkRel: 'rgba(165, 180, 252, 0.26)',
  linkRelActive: 'rgba(199, 210, 254, 0.88)',
  pulseProv: 'rgba(186, 230, 253, 0.92)',
  pulseRel: 'rgba(224, 231, 255, 0.95)',
  textPrimary: 'rgba(235, 239, 247, 0.9)',
  textMuted: 'rgba(156, 163, 175, 0.78)',
  textTag: 'rgba(165, 180, 252, 0.88)',
  textStroke: '#111318',
  pillBg: 'rgba(17, 19, 24, 0.86)',
  pillBorder: 'rgba(165, 180, 252, 0.34)',
  pillText: 'rgba(224, 231, 255, 0.92)',
}

const LIGHT_PALETTE: Palette = {
  isDark: false,
  bg: '#f7f8fb',
  ambientGlow: 'rgba(80, 88, 216, 0.045)',
  mindFill: '#5058d8',
  mindFocus: '#3b42c4',
  mindHalo: 'rgba(80, 88, 216, 0.16)',
  retiringFill: '#b87d28',
  retiringFocus: '#9a6318',
  retiringHalo: 'rgba(184, 125, 40, 0.18)',
  protectedRing: 'rgba(5, 150, 105, 0.78)',
  residentFill: '#2f7ea1',
  residentFocus: '#1e6788',
  residentHalo: 'rgba(47, 126, 161, 0.18)',
  activeFill: '#2d8676',
  activeFocus: '#1f6c5f',
  activeHalo: 'rgba(45, 134, 118, 0.16)',
  archivedFill: '#94a3b8',
  archivedFocus: '#64748b',
  archivedHalo: 'rgba(100, 116, 139, 0.18)',
  linkProv: 'rgba(100, 116, 139, 0.2)',
  linkProvActive: 'rgba(80, 88, 216, 0.68)',
  linkRel: 'rgba(80, 88, 216, 0.24)',
  linkRelActive: 'rgba(67, 56, 202, 0.84)',
  pulseProv: 'rgba(47, 126, 161, 0.88)',
  pulseRel: 'rgba(80, 88, 216, 0.92)',
  textPrimary: 'rgba(15, 23, 42, 0.88)',
  textMuted: 'rgba(71, 85, 105, 0.78)',
  textTag: 'rgba(67, 56, 202, 0.84)',
  textStroke: '#f7f8fb',
  pillBg: 'rgba(247, 248, 251, 0.92)',
  pillBorder: 'rgba(80, 88, 216, 0.28)',
  pillText: 'rgba(55, 48, 163, 0.92)',
}

const SANS_FONT = `-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", sans-serif`
const MONO_FONT = `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`

function charDisplayWidth(code: number): number {
  if (
    code >= 0x2e80 ||
    (code >= 0x1100 && code <= 0x11ff) ||
    (code >= 0x3000 && code <= 0x303f)
  ) {
    return 2
  }
  return 1
}

function truncateDisplayWidth(text: string, maxUnits: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  let used = 0
  let out = ''
  for (const ch of normalized) {
    const w = charDisplayWidth(ch.codePointAt(0) ?? 32)
    if (used + w > maxUnits) {
      return `${out.trimEnd()}…`
    }
    used += w
    out += ch
  }
  return out
}

function hashSeed(input: string): number {
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0) / 4294967296
}

function parseSourceRef(raw: string): { refSeq: number; displayId: string } {
  const formatted = formatSourceRef(raw)
  const digits = formatted.match(/\d+/)?.[0]
  return {
    refSeq: digits ? Number.parseInt(digits, 10) : 0,
    displayId: formatted,
  }
}

function detectDarkHost(el: HTMLElement | null): boolean {
  let curr: HTMLElement | null = el
  while (curr) {
    const bg = window.getComputedStyle(curr).backgroundColor
    const match = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/)
    if (match) {
      const alpha = match[4] !== undefined ? Number.parseFloat(match[4]) : 1
      if (alpha > 0.12) {
        const r = Number.parseInt(match[1]!, 10)
        const g = Number.parseInt(match[2]!, 10)
        const b = Number.parseInt(match[3]!, 10)
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
        return lum < 140
      }
    }
    curr = curr.parentElement
  }
  const root = document.documentElement
  const attrTheme = `${root.dataset.theme ?? ''} ${root.className}`.toLowerCase()
  if (attrTheme.includes('dark')) return true
  if (attrTheme.includes('light')) return false
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? true
}

function computeCurvePoints(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  rA: number,
  rB: number,
  bendFactor: number,
): {
  x1: number
  y1: number
  cx: number
  cy: number
  x2: number
  y2: number
  midX: number
  midY: number
  endAngle: number
} {
  const dx = bx - ax
  const dy = by - ay
  const dist = Math.hypot(dx, dy) || 1
  const ux = dx / dist
  const uy = dy / dist
  const nx = -uy
  const ny = ux

  const x1 = ax + ux * (rA + 2)
  const y1 = ay + uy * (rA + 2)
  const x2 = bx - ux * (rB + 3)
  const y2 = by - uy * (rB + 3)

  const bend = Math.max(-36, Math.min(36, dist * bendFactor))
  const cx = (x1 + x2) / 2 + nx * bend
  const cy = (y1 + y2) / 2 + ny * bend
  const midX = 0.25 * x1 + 0.5 * cx + 0.25 * x2
  const midY = 0.25 * y1 + 0.5 * cy + 0.25 * y2
  const endAngle = Math.atan2(y2 - cy, x2 - cx)

  return { x1, y1, cx, cy, x2, y2, midX, midY, endAngle }
}

function buildGraphModel(
  frames: FrameSummaryDto[],
  relations: RelationSummaryDto[],
  activeObservations: ActiveObservationSummaryDto[],
  prevPositions?: Map<string, { x: number; y: number }>,
): {
  nodes: GraphNodeDatum[]
  links: GraphLinkDatum[]
  frameNodes: FrameNodeDatum[]
  evidenceNodes: EvidenceNodeDatum[]
  nodeByKey: Map<string, GraphNodeDatum>
  frameById: Map<string, FrameNodeDatum>
  evidenceById: Map<string, EvidenceNodeDatum>
  adjacency: Map<string, { nodes: Set<string>; edges: Set<string> }>
} {
  const obsBySeq = new Map<number, ActiveObservationSummaryDto>()
  const obsById = new Map<string, ActiveObservationSummaryDto>()
  for (const obs of activeObservations) {
    obsBySeq.set(obs.seq, obs)
    obsById.set(obs.id, obs)
    if (obs.refAlias) obsById.set(obs.refAlias, obs)
  }

  const relDeg = new Map<string, number>()
  const frameIdSet = new Set(frames.map((f) => f.id))
  for (const frame of frames) {
    relDeg.set(frame.id, 0)
  }
  for (const rel of relations) {
    if (frameIdSet.has(rel.subject) && frameIdSet.has(rel.object)) {
      relDeg.set(rel.subject, (relDeg.get(rel.subject) ?? 0) + 1)
      relDeg.set(rel.object, (relDeg.get(rel.object) ?? 0) + 1)
    }
  }

  // Compact organic seed near center so the force simulation blooms smoothly on mount
  const frameNodes: FrameNodeDatum[] = frames.map((frame, index) => {
    const humanized = humanizeFrameBody(frame.body)
    const rawCaption = humanized.summary || humanized.tag || frame.id
    const degree = (relDeg.get(frame.id) ?? 0) + Math.min(5, frame.sources.length)
    const r = Math.min(13, Math.max(7.5, 7.5 + degree * 0.72))
    const key = `frame:${frame.id}`
    const prev = prevPositions?.get(key)
    const angle = index * 2.399963 + hashSeed(frame.id) * 0.5
    const seedR = 14 + Math.sqrt(index + 1) * 16

    return {
      key,
      kind: 'frame',
      id: frame.id,
      frame,
      tag: humanized.tag,
      caption: truncateDisplayWidth(rawCaption, 18),
      summary: humanized.summary || humanized.raw,
      degree,
      r,
      x: prev ? prev.x : Math.cos(angle) * seedR,
      y: prev ? prev.y : Math.sin(angle) * seedR,
      vx: 0,
      vy: 0,
      highlightT: 0,
      dimT: 0,
    }
  })

  const frameById = new Map(frameNodes.map((n) => [n.id, n]))
  const evidenceMap = new Map<string, EvidenceNodeDatum>()

  for (const frame of frames) {
    for (const rawSource of frame.sources) {
      const parsed = parseSourceRef(rawSource)
      const id = parsed.displayId
      const existing = evidenceMap.get(id)
      if (existing) {
        if (!existing.connectedFrameIds.includes(frame.id)) {
          existing.connectedFrameIds.push(frame.id)
        }
        continue
      }
      const obs =
        (parsed.refSeq > 0 ? obsBySeq.get(parsed.refSeq) : undefined) ??
        obsById.get(rawSource) ??
        obsById.get(id)
      const status: EvidenceStatus = obs ? (obs.resident ? 'resident' : 'active') : 'archived'
      const key = `evidence:${id}`
      const prev = prevPositions?.get(key)
      const hostFrame = frameById.get(frame.id)
      const angle = hashSeed(id) * Math.PI * 2
      const offsetR = 24 + hashSeed(`${id}:r`) * 18

      evidenceMap.set(id, {
        key,
        kind: 'evidence',
        id,
        rawSource,
        refSeq: parsed.refSeq,
        turn: obs?.turn ?? null,
        status,
        preview: obs?.preview ?? null,
        connectedFrameIds: [frame.id],
        r: status === 'resident' ? 4.8 : 3.8,
        x: prev ? prev.x : (hostFrame?.x ?? 0) + Math.cos(angle) * offsetR,
        y: prev ? prev.y : (hostFrame?.y ?? 0) + Math.sin(angle) * offsetR,
        vx: 0,
        vy: 0,
        highlightT: 0,
        dimT: 0,
      })
    }
  }

  const evidenceNodes = [...evidenceMap.values()].sort(
    (a, b) => a.refSeq - b.refSeq || a.id.localeCompare(b.id),
  )
  const evidenceById = new Map(evidenceNodes.map((n) => [n.id, n]))

  const links: GraphLinkDatum[] = []
  for (const ev of evidenceNodes) {
    ev.connectedFrameIds.forEach((fId, idx) => {
      const targetKey = `frame:${fId}`
      if (!frameById.has(fId)) return
      links.push({
        key: `prov:${ev.id}->${fId}`,
        kind: 'provenance',
        source: ev.key,
        target: targetKey,
        fromKey: ev.key,
        toKey: targetKey,
        status: ev.status,
        multiHost: ev.connectedFrameIds.length > 1,
        bend: idx % 2 === 0 ? 0.1 : -0.1,
        highlightT: 0,
        dimT: 0,
      })
    })
  }

  relations.forEach((rel, idx) => {
    if (!frameById.has(rel.subject) || !frameById.has(rel.object)) return
    const fromKey = `frame:${rel.subject}`
    const toKey = `frame:${rel.object}`
    links.push({
      key: `rel:${rel.subject}:${rel.relation}:${rel.object}:${idx}`,
      kind: 'relation',
      source: fromKey,
      target: toKey,
      fromKey,
      toKey,
      relationLabel: truncateDisplayWidth(rel.relation, 14),
      bend: rel.subject === rel.object ? 0.24 : idx % 2 === 0 ? 0.14 : -0.14,
      highlightT: 0,
      dimT: 0,
    })
  })

  const nodes: GraphNodeDatum[] = [...frameNodes, ...evidenceNodes]
  const nodeByKey = new Map(nodes.map((n) => [n.key, n]))
  const adjacency = new Map<string, { nodes: Set<string>; edges: Set<string> }>()
  for (const n of nodes) {
    adjacency.set(n.key, { nodes: new Set([n.key]), edges: new Set() })
  }
  for (const link of links) {
    adjacency.get(link.fromKey)?.nodes.add(link.toKey)
    adjacency.get(link.fromKey)?.edges.add(link.key)
    adjacency.get(link.toKey)?.nodes.add(link.fromKey)
    adjacency.get(link.toKey)?.edges.add(link.key)
  }

  return {
    nodes,
    links,
    frameNodes,
    evidenceNodes,
    nodeByKey,
    frameById,
    evidenceById,
    adjacency,
  }
}

export function MindGraph({
  frames,
  relations,
  activeObservations,
  store,
  onLocateFrameInList,
}: MindGraphProps) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const simRef = useRef<Simulation<GraphNodeDatum, GraphLinkDatum> | null>(null)
  const modelRef = useRef<ReturnType<typeof buildGraphModel> | null>(null)
  const rafRef = useRef<number | null>(null)

  const cameraRef = useRef({
    x: 300,
    y: 215,
    zoom: 1,
    targetX: 300,
    targetY: 215,
    targetZoom: 1,
    autoFit: true,
    hasFittedOnce: false,
  })
  const viewportSizeRef = useRef({ width: 600, height: 430, dpr: 1 })
  const paletteRef = useRef<Palette>(DARK_PALETTE)
  const reducedMotionRef = useRef(false)
  const hoveredKeyRef = useRef<string | null>(null)
  const selectedRef = useRef<SelectedGraphNode | null>(null)
  const gestureLastScaleRef = useRef(1)

  const dragRef = useRef<{
    mode: 'pan' | 'node'
    node: GraphNodeDatum | null
    startClientX: number
    startClientY: number
    originX: number
    originY: number
    moved: boolean
  } | null>(null)

  const [zoomPercent, setZoomPercent] = useState(100)
  const [hoverNodeUi, setHoverNodeUi] = useState(false)
  const [isDraggingUi, setIsDraggingUi] = useState(false)
  const [selected, setSelected] = useState<SelectedGraphNode | null>(null)
  const [evidenceDrawer, setEvidenceDrawer] = useState<EvidenceDrawerState | null>(null)

  selectedRef.current = selected

  const syncZoomReadout = useCallback((zoom: number) => {
    const next = Math.round(zoom * 100)
    setZoomPercent((prev) => (prev === next ? prev : next))
  }, [])

  const inspectEvidence = useCallback(
    async (ev: EvidenceNodeDatum) => {
      setSelected({ kind: 'evidence', id: ev.id })
      if (!store) {
        setEvidenceDrawer({
          id: ev.id,
          loading: false,
          error: '暂无可用上下文存储连接，无法拉取原文。',
          hit: null,
        })
        return
      }
      setEvidenceDrawer({ id: ev.id, loading: true, error: null, hit: null })
      try {
        const res = await store.recall({
          mode: 'by_id',
          ids: [ev.id],
          limit: 1,
          includeResident: true,
        })
        setEvidenceDrawer({
          id: ev.id,
          loading: false,
          error: res.hits.length === 0 ? `未在归档上下文中检索到 ${ev.id}` : null,
          hit: res.hits[0] ?? null,
        })
      } catch (err) {
        setEvidenceDrawer({
          id: ev.id,
          loading: false,
          error: err instanceof Error ? err.message : '检索来源证据失败',
          hit: null,
        })
      }
    },
    [store],
  )

  const computeBoundsTarget = useCallback((): { x: number; y: number; zoom: number } | null => {
    const model = modelRef.current
    const { width, height } = viewportSizeRef.current
    if (!model || model.nodes.length === 0 || width <= 0 || height <= 0) return null

    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const node of model.nodes) {
      const nx = node.x ?? 0
      const ny = node.y ?? 0
      const padX = node.kind === 'frame' ? 76 : 32
      const padTop = node.r + 18
      const padBottom = node.kind === 'frame' ? node.r + 42 : node.r + 22
      minX = Math.min(minX, nx - padX)
      maxX = Math.max(maxX, nx + padX)
      minY = Math.min(minY, ny - padTop)
      maxY = Math.max(maxY, ny + padBottom)
    }

    const spanW = Math.max(240, maxX - minX)
    const spanH = Math.max(200, maxY - minY)
    const nextZoom = Math.max(
      0.34,
      Math.min(1.38, Math.min((width - 48) / spanW, (height - 70) / spanH)),
    )
    const centerX = (minX + maxX) / 2
    const centerY = (minY + maxY) / 2
    return {
      zoom: nextZoom,
      x: width / 2 - centerX * nextZoom,
      y: height / 2 - centerY * nextZoom,
    }
  }, [])

  const drawFrame = useCallback((now: number) => {
    const canvas = canvasRef.current
    const model = modelRef.current
    const sim = simRef.current
    if (!canvas || !model) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const { width, height, dpr } = viewportSizeRef.current
    if (width <= 0 || height <= 0) return

    const expectedW = Math.round(width * dpr)
    const expectedH = Math.round(height * dpr)
    if (canvas.width !== expectedW || canvas.height !== expectedH) {
      canvas.width = expectedW
      canvas.height = expectedH
    }

    const pal = paletteRef.current
    const cam = cameraRef.current
    let needsMoreFrames = false

    // 1. Advance d3-force simulation inside rAF when active
    if (sim && sim.alpha() > sim.alphaMin()) {
      sim.tick()
      needsMoreFrames = true
    }

    // 2. Smooth auto-fit camera during initial bloom or reset
    if (cam.autoFit) {
      const target = computeBoundsTarget()
      if (target) {
        cam.targetX = target.x
        cam.targetY = target.y
        cam.targetZoom = target.zoom
        if (!cam.hasFittedOnce) {
          cam.x = target.x
          cam.y = target.y
          cam.zoom = target.zoom
          cam.hasFittedOnce = true
        }
      }
    }

    const dxCam = cam.targetX - cam.x
    const dyCam = cam.targetY - cam.y
    const dZoom = cam.targetZoom - cam.zoom
    if (Math.abs(dxCam) > 0.25 || Math.abs(dyCam) > 0.25 || Math.abs(dZoom) > 0.001) {
      const ease = 0.22
      cam.x += dxCam * ease
      cam.y += dyCam * ease
      cam.zoom += dZoom * ease
      needsMoreFrames = true
    } else {
      cam.x = cam.targetX
      cam.y = cam.targetY
      cam.zoom = cam.targetZoom
    }
    syncZoomReadout(cam.zoom)

    // 3. Lerp 1-hop highlight & dimming factors
    const selectedKey = selectedRef.current ? `${selectedRef.current.kind}:${selectedRef.current.id}` : null
    const focusKey = hoveredKeyRef.current ?? selectedKey
    const adj = focusKey ? model.adjacency.get(focusKey) : null

    for (const node of model.nodes) {
      const isFocused = Boolean(focusKey && adj?.nodes.has(node.key))
      const targetHighlight = node.key === focusKey || node.key === selectedKey ? 1 : isFocused ? 0.72 : 0
      const targetDim = focusKey && !isFocused ? 1 : 0
      const hDiff = targetHighlight - node.highlightT
      const dDiff = targetDim - node.dimT
      if (Math.abs(hDiff) > 0.015 || Math.abs(dDiff) > 0.015) {
        node.highlightT += hDiff * 0.2
        node.dimT += dDiff * 0.2
        needsMoreFrames = true
      } else {
        node.highlightT = targetHighlight
        node.dimT = targetDim
      }
    }

    let hasActivePulseEdge = false
    for (const link of model.links) {
      const isFocused = Boolean(focusKey && adj?.edges.has(link.key))
      if (isFocused) hasActivePulseEdge = true
      const targetHighlight = isFocused ? 1 : 0
      const targetDim = focusKey && !isFocused ? 1 : 0
      const hDiff = targetHighlight - link.highlightT
      const dDiff = targetDim - link.dimT
      if (Math.abs(hDiff) > 0.015 || Math.abs(dDiff) > 0.015) {
        link.highlightT += hDiff * 0.2
        link.dimT += dDiff * 0.2
        needsMoreFrames = true
      } else {
        link.highlightT = targetHighlight
        link.dimT = targetDim
      }
    }

    const animatePulses = hasActivePulseEdge && !reducedMotionRef.current
    if (animatePulses) {
      needsMoreFrames = true
    }

    // 4. Paint Canvas background & subtle central ambient bloom
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = pal.bg
    ctx.fillRect(0, 0, width, height)

    const bgGrad = ctx.createRadialGradient(
      width * 0.5,
      height * 0.45,
      10,
      width * 0.5,
      height * 0.45,
      Math.max(width, height) * 0.65,
    )
    bgGrad.addColorStop(0, pal.ambientGlow)
    bgGrad.addColorStop(1, 'rgba(0, 0, 0, 0)')
    ctx.fillStyle = bgGrad
    ctx.fillRect(0, 0, width, height)

    ctx.save()
    ctx.translate(cam.x, cam.y)
    ctx.scale(cam.zoom, cam.zoom)

    // 5. Paint curved links
    const invZoom = 1 / Math.max(0.35, cam.zoom)
    const labelPills: Array<{ x: number; y: number; text: string; alpha: number; active: boolean }> = []

    model.links.forEach((link, idx) => {
      const src = typeof link.source === 'object' ? link.source : model.nodeByKey.get(link.fromKey)
      const dst = typeof link.target === 'object' ? link.target : model.nodeByKey.get(link.toKey)
      if (!src || !dst) return
      const sx = src.x ?? 0
      const sy = src.y ?? 0
      const tx = dst.x ?? 0
      const ty = dst.y ?? 0

      const curve = computeCurvePoints(sx, sy, tx, ty, src.r, dst.r, link.bend)
      const baseAlpha = 1 - link.dimT * 0.85

      ctx.save()
      ctx.globalAlpha = baseAlpha
      ctx.beginPath()
      ctx.moveTo(curve.x1, curve.y1)
      ctx.quadraticCurveTo(curve.cx, curve.cy, curve.x2, curve.y2)

      if (link.kind === 'relation') {
        ctx.strokeStyle = link.highlightT > 0.3 ? pal.linkRelActive : pal.linkRel
        ctx.lineWidth = (1.15 + link.highlightT * 0.65) * invZoom
        if (link.highlightT < 0.25) {
          ctx.setLineDash([4 * invZoom, 3.5 * invZoom])
        }
        ctx.stroke()
        ctx.setLineDash([])

        // Subtle directional chevron at destination
        const arrowLen = (5.5 + link.highlightT * 1.5) * invZoom
        ctx.beginPath()
        ctx.moveTo(curve.x2, curve.y2)
        ctx.lineTo(
          curve.x2 - arrowLen * Math.cos(curve.endAngle - 0.45),
          curve.y2 - arrowLen * Math.sin(curve.endAngle - 0.45),
        )
        ctx.moveTo(curve.x2, curve.y2)
        ctx.lineTo(
          curve.x2 - arrowLen * Math.cos(curve.endAngle + 0.45),
          curve.y2 - arrowLen * Math.sin(curve.endAngle + 0.45),
        )
        ctx.stroke()

        if (link.relationLabel) {
          labelPills.push({
            x: curve.midX,
            y: curve.midY,
            text: link.relationLabel,
            alpha: baseAlpha,
            active: link.highlightT > 0.35,
          })
        }
      } else {
        ctx.strokeStyle = link.highlightT > 0.3 ? pal.linkProvActive : pal.linkProv
        ctx.lineWidth = (0.95 + link.highlightT * 0.75) * invZoom
        ctx.stroke()
      }

      // Soft traveling pulse particle along highlighted links
      if (animatePulses && link.highlightT > 0.35) {
        const t = ((now * 0.00055 + idx * 0.19) % 1 + 1) % 1
        const omt = 1 - t
        const px = omt * omt * curve.x1 + 2 * omt * t * curve.cx + t * t * curve.x2
        const py = omt * omt * curve.y1 + 2 * omt * t * curve.cy + t * t * curve.y2
        const pulseR = 2.1 * invZoom
        ctx.beginPath()
        ctx.arc(px, py, pulseR, 0, Math.PI * 2)
        ctx.fillStyle = link.kind === 'relation' ? pal.pulseRel : pal.pulseProv
        ctx.fill()
      }

      ctx.restore()
    })

    // 6. Paint semantic relation pills above edges
    if (labelPills.length > 0) {
      ctx.save()
      ctx.font = `500 ${10 * invZoom}px ${SANS_FONT}`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      for (const pill of labelPills) {
        ctx.globalAlpha = pill.alpha
        const textW = ctx.measureText(pill.text).width
        const padX = 7 * invZoom
        const pillW = textW + padX * 2
        const pillH = 17 * invZoom
        const rx = pillH / 2
        const left = pill.x - pillW / 2
        const top = pill.y - pillH / 2

        ctx.beginPath()
        ctx.roundRect(left, top, pillW, pillH, rx)
        ctx.fillStyle = pal.pillBg
        ctx.fill()
        ctx.lineWidth = 1 * invZoom
        ctx.strokeStyle = pill.active ? pal.linkRelActive : pal.pillBorder
        ctx.stroke()

        ctx.fillStyle = pill.active ? pal.textPrimary : pal.pillText
        ctx.fillText(pill.text, pill.x, pill.y + 0.5 * invZoom)
      }
      ctx.restore()
    }

    // 7. Paint Evidence satellite nodes (@eN)
    const evLabelZoomOpacity = Math.max(0, Math.min(1, (cam.zoom - 0.68) / 0.35))
    for (const ev of model.evidenceNodes) {
      const nx = ev.x ?? 0
      const ny = ev.y ?? 0
      const dimAlpha = 1 - ev.dimT * 0.87
      const focused = ev.highlightT > 0.25

      const fill =
        ev.status === 'resident'
          ? focused
            ? pal.residentFocus
            : pal.residentFill
          : ev.status === 'active'
            ? focused
              ? pal.activeFocus
              : pal.activeFill
            : focused
              ? pal.archivedFocus
              : pal.archivedFill

      const halo =
        ev.status === 'resident'
          ? pal.residentHalo
          : ev.status === 'active'
            ? pal.activeHalo
            : pal.archivedHalo

      ctx.save()
      ctx.globalAlpha = dimAlpha

      if (ev.highlightT > 0.02) {
        ctx.beginPath()
        ctx.arc(nx, ny, ev.r + (4.5 + ev.highlightT * 2.5) * invZoom, 0, Math.PI * 2)
        ctx.fillStyle = halo
        ctx.globalAlpha = dimAlpha * ev.highlightT
        ctx.fill()
        ctx.globalAlpha = dimAlpha
      }

      ctx.beginPath()
      ctx.arc(nx, ny, ev.r + ev.highlightT * 1.1, 0, Math.PI * 2)
      ctx.fillStyle = fill
      ctx.fill()

      const labelAlpha = Math.max(evLabelZoomOpacity * 0.82, ev.highlightT)
      if (labelAlpha > 0.06 && (!focusKey || !ev.dimT)) {
        ctx.globalAlpha = dimAlpha * labelAlpha
        ctx.font = `500 ${9.5 * invZoom}px ${MONO_FONT}`
        ctx.textAlign = 'center'
        ctx.textBaseline = 'top'
        ctx.lineJoin = 'round'
        ctx.lineWidth = 3 * invZoom
        ctx.strokeStyle = pal.textStroke
        const ly = ny + ev.r + 4 * invZoom
        ctx.strokeText(ev.id, nx, ly)
        ctx.fillStyle = focused ? pal.textPrimary : pal.textMuted
        ctx.fillText(ev.id, nx, ly)
      }

      ctx.restore()
    }

    // 8. Paint Mind Frame nodes (Obsidian-style crisp circles + typography underneath)
    for (const fn of model.frameNodes) {
      const nx = fn.x ?? 0
      const ny = fn.y ?? 0
      const dimAlpha = 1 - fn.dimT * 0.87
      const focused = fn.highlightT > 0.25
      const drawR = fn.r + fn.highlightT * 1.8

      const fill = fn.frame.retiring
        ? focused
          ? pal.retiringFocus
          : pal.retiringFill
        : focused
          ? pal.mindFocus
          : pal.mindFill
      const halo = fn.frame.retiring ? pal.retiringHalo : pal.mindHalo

      ctx.save()
      ctx.globalAlpha = dimAlpha

      if (fn.highlightT > 0.02) {
        ctx.beginPath()
        ctx.arc(nx, ny, drawR + (6 + fn.highlightT * 3) * invZoom, 0, Math.PI * 2)
        ctx.fillStyle = halo
        ctx.globalAlpha = dimAlpha * fn.highlightT
        ctx.fill()
        ctx.globalAlpha = dimAlpha
      }

      if (fn.frame.protected) {
        ctx.beginPath()
        ctx.arc(nx, ny, drawR + 3.4 * invZoom, 0, Math.PI * 2)
        ctx.strokeStyle = pal.protectedRing
        ctx.lineWidth = 1.35 * invZoom
        ctx.stroke()

        // Miniature padlock badge in top-right quadrant for protected frames
        const lx = nx + (drawR + 3.6 * invZoom) * 0.72
        const ly = ny - (drawR + 3.6 * invZoom) * 0.72
        const badgeR = 4.6 * invZoom
        ctx.beginPath()
        ctx.arc(lx, ly, badgeR, 0, Math.PI * 2)
        ctx.fillStyle = pal.bg
        ctx.fill()
        ctx.strokeStyle = pal.protectedRing
        ctx.lineWidth = 1.05 * invZoom
        ctx.stroke()

        ctx.beginPath()
        ctx.arc(lx, ly - 0.7 * invZoom, 1.45 * invZoom, Math.PI, 0)
        ctx.stroke()
        ctx.beginPath()
        ctx.roundRect(lx - 2 * invZoom, ly - 0.3 * invZoom, 4 * invZoom, 2.8 * invZoom, 0.7 * invZoom)
        ctx.fillStyle = pal.protectedRing
        ctx.fill()
      }

      ctx.beginPath()
      ctx.arc(nx, ny, drawR, 0, Math.PI * 2)
      ctx.fillStyle = fill
      ctx.fill()

      // Micro ID + clean title centered underneath
      ctx.textAlign = 'center'
      ctx.textBaseline = 'top'
      ctx.lineJoin = 'round'
      ctx.strokeStyle = pal.textStroke

      const idY = ny + drawR + 5 * invZoom
      ctx.font = `600 ${9.5 * invZoom}px ${MONO_FONT}`
      ctx.lineWidth = 3.2 * invZoom
      ctx.strokeText(fn.id, nx, idY)
      ctx.fillStyle = focused ? pal.mindFocus : pal.textTag
      ctx.fillText(fn.id, nx, idY)

      if (fn.caption && fn.caption !== fn.id) {
        const capY = idY + 11.5 * invZoom
        ctx.font = `500 ${11 * invZoom}px ${SANS_FONT}`
        ctx.lineWidth = 3.6 * invZoom
        ctx.strokeText(fn.caption, nx, capY)
        ctx.fillStyle = pal.textPrimary
        ctx.fillText(fn.caption, nx, capY)
      }

      ctx.restore()
    }

    ctx.restore()

    if (needsMoreFrames) {
      rafRef.current = window.requestAnimationFrame(drawFrame)
    } else {
      rafRef.current = null
    }
  }, [computeBoundsTarget, syncZoomReadout])

  const ensureLoop = useCallback(() => {
    if (rafRef.current === null) {
      rafRef.current = window.requestAnimationFrame(drawFrame)
    }
  }, [drawFrame])

  useEffect(() => {
    ensureLoop()
  }, [selected, ensureLoop])

  // Track reduced-motion & host light/dark theme dynamically
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    const syncPrefs = () => {
      reducedMotionRef.current = mq?.matches ?? false
      paletteRef.current = detectDarkHost(stageRef.current) ? DARK_PALETTE : LIGHT_PALETTE
      ensureLoop()
    }
    syncPrefs()
    mq?.addEventListener?.('change', syncPrefs)

    const observer = new MutationObserver(syncPrefs)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'style'],
    })

    return () => {
      mq?.removeEventListener?.('change', syncPrefs)
      observer.disconnect()
    }
  }, [ensureLoop])

  // Track stage dimensions at Retina DPI
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return

    const updateSize = () => {
      const rect = stage.getBoundingClientRect()
      const dpr = Math.min(2.5, window.devicePixelRatio || 1)
      viewportSizeRef.current = {
        width: Math.max(300, rect.width || 600),
        height: Math.max(280, rect.height || 430),
        dpr,
      }
      paletteRef.current = detectDarkHost(stage) ? DARK_PALETTE : LIGHT_PALETTE
      ensureLoop()
    }

    updateSize()
    const ro = new ResizeObserver(updateSize)
    ro.observe(stage)
    return () => ro.disconnect()
  }, [ensureLoop])

  const structureKey = useMemo(
    () =>
      `${frames.map((f) => `${f.id}:${f.revision}:${f.retiring}:${f.protected}`).join(',')}::${relations.map((r) => `${r.subject}-${r.relation}-${r.object}`).join(',')}`,
    [frames, relations],
  )

  // Rebuild & ignite real d3-force simulation whenever graph structure updates
  useEffect(() => {
    const prevPositions = new Map<string, { x: number; y: number }>()
    if (modelRef.current) {
      for (const n of modelRef.current.nodes) {
        if (n.x !== undefined && n.y !== undefined) {
          prevPositions.set(n.key, { x: n.x, y: n.y })
        }
      }
    }

    simRef.current?.stop()
    const model = buildGraphModel(frames, relations, activeObservations, prevPositions)
    modelRef.current = model

    if (model.nodes.length === 0) {
      simRef.current = null
      ensureLoop()
      return
    }

    const sim = forceSimulation<GraphNodeDatum>(model.nodes)
      .stop()
      .force(
        'link',
        forceLink<GraphNodeDatum, GraphLinkDatum>(model.links)
          .id((d) => d.key)
          .distance((l) => (l.kind === 'relation' ? 142 : l.multiHost ? 105 : 74))
          .strength((l) => (l.kind === 'relation' ? 0.28 : 0.46)),
      )
      .force(
        'charge',
        forceManyBody<GraphNodeDatum>()
          .strength((d) => (d.kind === 'frame' ? -360 : -125))
          .distanceMax(420),
      )
      .force(
        'collide',
        forceCollide<GraphNodeDatum>()
          .radius((d) => (d.kind === 'frame' ? d.r + 36 : d.r + 16))
          .strength(0.85),
      )
      .force('x', forceX<GraphNodeDatum>(0).strength(0.045))
      .force('y', forceY<GraphNodeDatum>(0).strength(0.045))
      .alpha(1)
      .alphaDecay(0.016)
      .velocityDecay(0.28)

    simRef.current = sim
    if (!cameraRef.current.hasFittedOnce) {
      cameraRef.current.autoFit = true
    }
    ensureLoop()

    return () => {
      sim.stop()
    }
  }, [structureKey, ensureLoop])

  // Cleanup animation loop on unmount
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      simRef.current?.stop()
    }
  }, [])

  const zoomAtPoint = useCallback(
    (factor: number, clientX?: number, clientY?: number) => {
      const stage = stageRef.current
      const rect = stage?.getBoundingClientRect()
      const cam = cameraRef.current
      cam.autoFit = false

      const nextZoom = Math.max(0.26, Math.min(3.2, cam.targetZoom * factor))
      if (Math.abs(nextZoom - cam.targetZoom) < 0.0004) return

      const anchorX =
        clientX !== undefined && rect ? clientX - rect.left : viewportSizeRef.current.width / 2
      const anchorY =
        clientY !== undefined && rect ? clientY - rect.top : viewportSizeRef.current.height / 2

      const worldX = (anchorX - cam.targetX) / cam.targetZoom
      const worldY = (anchorY - cam.targetY) / cam.targetZoom

      cam.targetX = anchorX - worldX * nextZoom
      cam.targetY = anchorY - worldY * nextZoom
      cam.targetZoom = nextZoom
      cam.x = cam.targetX
      cam.y = cam.targetY
      cam.zoom = nextZoom
      syncZoomReadout(nextZoom)
      ensureLoop()
    },
    [ensureLoop, syncZoomReadout],
  )

  const handleResetView = useCallback(() => {
    const sim = simRef.current
    if (sim) {
      for (const n of sim.nodes()) {
        n.fx = null
        n.fy = null
      }
      sim.alpha(0.55).alphaTarget(0)
    }
    cameraRef.current.autoFit = true
    const target = computeBoundsTarget()
    if (target) {
      cameraRef.current.targetX = target.x
      cameraRef.current.targetY = target.y
      cameraRef.current.targetZoom = target.zoom
    }
    ensureLoop()
  }, [computeBoundsTarget, ensureLoop])

  // Native non-passive wheel & macOS WebView gesture handlers prevent whole-page zoom
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return

    const handleNativeWheel = (event: WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const sensitivity = event.ctrlKey ? 0.01 : 0.0022
      const clampedDelta = Math.max(-140, Math.min(140, event.deltaY))
      const factor = Math.exp(-clampedDelta * sensitivity)
      zoomAtPoint(factor, event.clientX, event.clientY)
    }

    const handleGestureStart = (event: Event) => {
      event.preventDefault()
      event.stopPropagation()
      const gesture = event as Event & { scale?: number }
      gestureLastScaleRef.current = gesture.scale && gesture.scale > 0 ? gesture.scale : 1
    }

    const handleGestureChange = (event: Event) => {
      event.preventDefault()
      event.stopPropagation()
      const gesture = event as Event & { scale?: number; clientX?: number; clientY?: number }
      const scale = gesture.scale && gesture.scale > 0 ? gesture.scale : 1
      const deltaFactor = scale / (gestureLastScaleRef.current || 1)
      gestureLastScaleRef.current = scale
      if (Math.abs(deltaFactor - 1) > 0.002) {
        zoomAtPoint(deltaFactor, gesture.clientX, gesture.clientY)
      }
    }

    stage.addEventListener('wheel', handleNativeWheel, { passive: false })
    stage.addEventListener('gesturestart', handleGestureStart, { passive: false })
    stage.addEventListener('gesturechange', handleGestureChange, { passive: false })
    return () => {
      stage.removeEventListener('wheel', handleNativeWheel)
      stage.removeEventListener('gesturestart', handleGestureStart)
      stage.removeEventListener('gesturechange', handleGestureChange)
    }
  }, [zoomAtPoint])

  const screenToWorld = useCallback((clientX: number, clientY: number) => {
    const rect = stageRef.current?.getBoundingClientRect()
    const cam = cameraRef.current
    const sx = rect ? clientX - rect.left : 0
    const sy = rect ? clientY - rect.top : 0
    return {
      wx: (sx - cam.x) / cam.zoom,
      wy: (sy - cam.y) / cam.zoom,
    }
  }, [])

  const findNodeAt = useCallback((wx: number, wy: number): GraphNodeDatum | null => {
    const model = modelRef.current
    if (!model) return null
    const invZoom = 1 / Math.max(0.35, cameraRef.current.zoom)
    const minHit = 15 * invZoom

    // Mind nodes first (higher priority)
    for (let i = model.frameNodes.length - 1; i >= 0; i -= 1) {
      const fn = model.frameNodes[i]!
      const hitR = Math.max(fn.r + 6 * invZoom, minHit)
      if (Math.hypot(wx - (fn.x ?? 0), wy - (fn.y ?? 0)) <= hitR) {
        return fn
      }
    }
    for (let i = model.evidenceNodes.length - 1; i >= 0; i -= 1) {
      const ev = model.evidenceNodes[i]!
      const hitR = Math.max(ev.r + 7 * invZoom, minHit)
      if (Math.hypot(wx - (ev.x ?? 0), wy - (ev.y ?? 0)) <= hitR) {
        return ev
      }
    }
    return null
  }, [])

  const handleStagePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      const target = event.target as HTMLElement | null
      if (target?.closest('.mz-graph-toolbar, .mz-graph-legend, .mz-graph-detail')) return

      const { wx, wy } = screenToWorld(event.clientX, event.clientY)
      const hitNode = findNodeAt(wx, wy)

      cameraRef.current.autoFit = false
      setIsDraggingUi(true)
      event.currentTarget.setPointerCapture(event.pointerId)

      if (hitNode) {
        hitNode.fx = hitNode.x ?? wx
        hitNode.fy = hitNode.y ?? wy
        simRef.current?.alphaTarget(0.32).restart()
        simRef.current?.stop()
        dragRef.current = {
          mode: 'node',
          node: hitNode,
          startClientX: event.clientX,
          startClientY: event.clientY,
          originX: hitNode.fx,
          originY: hitNode.fy,
          moved: false,
        }
      } else {
        dragRef.current = {
          mode: 'pan',
          node: null,
          startClientX: event.clientX,
          startClientY: event.clientY,
          originX: cameraRef.current.x,
          originY: cameraRef.current.y,
          moved: false,
        }
      }
      ensureLoop()
    },
    [ensureLoop, findNodeAt, screenToWorld],
  )

  const handleStagePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (drag) {
        const dx = event.clientX - drag.startClientX
        const dy = event.clientY - drag.startClientY
        if (!drag.moved && Math.hypot(dx, dy) > 4) {
          drag.moved = true
        }
        if (drag.moved) {
          if (drag.mode === 'pan') {
            const cam = cameraRef.current
            cam.x = drag.originX + dx
            cam.y = drag.originY + dy
            cam.targetX = cam.x
            cam.targetY = cam.y
          } else if (drag.node) {
            const { wx, wy } = screenToWorld(event.clientX, event.clientY)
            drag.node.fx = wx
            drag.node.fy = wy
            drag.node.x = wx
            drag.node.y = wy
            simRef.current?.alphaTarget(0.32)
          }
          ensureLoop()
        }
        return
      }

      const target = event.target as HTMLElement | null
      if (target?.closest('.mz-graph-toolbar, .mz-graph-legend, .mz-graph-detail')) {
        if (hoveredKeyRef.current !== null) {
          hoveredKeyRef.current = null
          setHoverNodeUi(false)
          ensureLoop()
        }
        return
      }

      const { wx, wy } = screenToWorld(event.clientX, event.clientY)
      const hitNode = findNodeAt(wx, wy)
      const nextKey = hitNode?.key ?? null
      if (hoveredKeyRef.current !== nextKey) {
        hoveredKeyRef.current = nextKey
        setHoverNodeUi(nextKey !== null)
        ensureLoop()
      }
    },
    [ensureLoop, findNodeAt, screenToWorld],
  )

  const finishDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!drag) return
      dragRef.current = null
      setIsDraggingUi(false)

      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }

      if (drag.mode === 'node' && drag.node) {
        drag.node.fx = null
        drag.node.fy = null
        simRef.current?.alphaTarget(0)
        if (!drag.moved) {
          if (drag.node.kind === 'frame') {
            setSelected({ kind: 'frame', id: drag.node.id })
          } else {
            void inspectEvidence(drag.node)
          }
        }
      } else if (drag.mode === 'pan' && !drag.moved) {
        setSelected(null)
      }
      ensureLoop()
    },
    [ensureLoop, inspectEvidence],
  )

  const handleStagePointerLeave = useCallback(() => {
    if (dragRef.current) return
    if (hoveredKeyRef.current !== null) {
      hoveredKeyRef.current = null
      setHoverNodeUi(false)
      ensureLoop()
    }
  }, [ensureLoop])

  // Derive legend counts & detail card data from frames/relations/observations cleanly
  const summaryStats = useMemo(() => {
    const obsBySeq = new Map<number, ActiveObservationSummaryDto>()
    const obsById = new Map<string, ActiveObservationSummaryDto>()
    for (const obs of activeObservations) {
      obsBySeq.set(obs.seq, obs)
      obsById.set(obs.id, obs)
      if (obs.refAlias) obsById.set(obs.refAlias, obs)
    }

    const frameIds = new Set(frames.map((f) => f.id))
    const evidenceSeen = new Map<string, EvidenceStatus>()
    for (const f of frames) {
      for (const raw of f.sources) {
        const parsed = parseSourceRef(raw)
        if (evidenceSeen.has(parsed.displayId)) continue
        const obs =
          (parsed.refSeq > 0 ? obsBySeq.get(parsed.refSeq) : undefined) ??
          obsById.get(raw) ??
          obsById.get(parsed.displayId)
        evidenceSeen.set(parsed.displayId, obs ? (obs.resident ? 'resident' : 'active') : 'archived')
      }
    }

    let activeCount = 0
    let archivedCount = 0
    for (const st of evidenceSeen.values()) {
      if (st === 'archived') archivedCount += 1
      else activeCount += 1
    }
    const relCount = relations.filter((r) => frameIds.has(r.subject) && frameIds.has(r.object)).length
    const protectedCount = frames.filter((f) => f.protected).length
    return {
      frameCount: frames.length,
      protectedCount,
      activeCount,
      archivedCount,
      relCount,
    }
  }, [frames, relations, activeObservations])

  const selectedFrameInfo = useMemo(() => {
    if (selected?.kind !== 'frame') return null
    const frame = frames.find((f) => f.id === selected.id)
    if (!frame) return null
    const humanized = humanizeFrameBody(frame.body)
    const rels = relations.filter((r) => r.subject === frame.id || r.object === frame.id)
    return {
      frame,
      tag: humanized.tag,
      summary: humanized.summary || humanized.raw,
      rels,
    }
  }, [frames, relations, selected])

  const selectedEvidenceInfo = useMemo(() => {
    if (selected?.kind !== 'evidence') return null
    const ev = modelRef.current?.evidenceById.get(selected.id) ?? null
    if (!ev) return null
    return {
      id: ev.id,
      status: ev.status,
      turn: ev.turn,
      preview: ev.preview,
      connectedFrameIds: ev.connectedFrameIds,
    }
  }, [selected])

  if (frames.length === 0) {
    return (
      <div className="mz-empty">
        <GraphNetworkIcon size={24} className="mz-empty-icon" />
        <p className="mz-empty-title">暂无 Mind 关系图谱</p>
        <p className="mz-empty-desc">
          当模型将对话观察沉淀为 Mind Frame 并关联来源观察后，可在此交互式星图查看知识与证据关联。
        </p>
      </div>
    )
  }

  return (
    <div className="mz-graph-shell">
      <div
        ref={stageRef}
        className="mz-graph-stage"
        data-dragging={isDraggingUi ? 'true' : 'false'}
        data-hover-node={hoverNodeUi ? 'true' : 'false'}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onPointerLeave={handleStagePointerLeave}
      >
        <div className="mz-graph-legend" aria-label="图谱图例">
          <span className="mz-legend-item">
            <span className="mz-legend-dot" data-kind="frame" />
            <span className="mz-tabular">Mind · {summaryStats.frameCount}</span>
          </span>
          {summaryStats.protectedCount > 0 && (
            <span className="mz-legend-item mz-legend-lock">
              <LockIcon size={10} />
              <span className="mz-tabular">受保护 · {summaryStats.protectedCount}</span>
            </span>
          )}
          {summaryStats.activeCount > 0 && (
            <span className="mz-legend-item">
              <span className="mz-legend-dot" data-kind="resident" />
              <span className="mz-tabular">活跃 · {summaryStats.activeCount}</span>
            </span>
          )}
          {summaryStats.archivedCount > 0 && (
            <span className="mz-legend-item">
              <span className="mz-legend-dot" data-kind="archived" />
              <span className="mz-tabular">归档 · {summaryStats.archivedCount}</span>
            </span>
          )}
          {summaryStats.relCount > 0 && (
            <span className="mz-legend-item">
              <span className="mz-legend-dot" data-kind="relation" />
              <span className="mz-tabular">关联 · {summaryStats.relCount}</span>
            </span>
          )}
        </div>

        <div className="mz-graph-toolbar" role="toolbar" aria-label="图谱缩放控制">
          <button
            type="button"
            className="mz-graph-tool-btn"
            title="放大"
            aria-label="放大"
            onClick={() => zoomAtPoint(1.22)}
          >
            <ZoomInIcon size={14} />
          </button>
          <span className="mz-graph-zoom-readout mz-tabular">{zoomPercent}%</span>
          <button
            type="button"
            className="mz-graph-tool-btn"
            title="缩小"
            aria-label="缩小"
            onClick={() => zoomAtPoint(0.82)}
          >
            <ZoomOutIcon size={14} />
          </button>
          <button
            type="button"
            className="mz-graph-tool-btn"
            title="重新散开并适配视野"
            aria-label="重置视图"
            onClick={handleResetView}
          >
            <FitViewIcon size={14} />
          </button>
        </div>

        <canvas
          ref={canvasRef}
          className="mz-graph-canvas"
          role="img"
          aria-label="Mind 与证据来源物理力导向星图"
        />

        <div className="mz-graph-hint">拖拽节点牵引 · 滚轮缩放</div>
      </div>

      {selectedFrameInfo && (
        <div className="mz-graph-detail">
          <div className="mz-graph-detail-head">
            <div className="mz-frame-id-group">
              <span className="mz-frame-id mz-tabular">{selectedFrameInfo.frame.id}</span>
              <span className="mz-frame-rev mz-tabular">v{selectedFrameInfo.frame.revision}</span>
              {selectedFrameInfo.tag && <span className="mz-frame-tag">{selectedFrameInfo.tag}</span>}
              {selectedFrameInfo.frame.protected && (
                <span
                  className="mz-frame-flag"
                  data-flag="protected"
                  title="受保护帧：不可直接退役，需由模型先解除保护"
                >
                  <LockIcon size={11} />
                  <span>受保护</span>
                </span>
              )}
              {selectedFrameInfo.frame.retiring && (
                <span className="mz-frame-flag" data-flag="retiring">
                  退役中
                </span>
              )}
            </div>
            <div className="mz-graph-detail-actions">
              <button
                type="button"
                className="mz-pill-btn"
                onClick={() => onLocateFrameInList(selectedFrameInfo.frame.id)}
              >
                在列表中定位
              </button>
              <button
                type="button"
                className="mz-drawer-close"
                aria-label="关闭节点详情"
                onClick={() => setSelected(null)}
              >
                <CloseIcon size={13} />
              </button>
            </div>
          </div>

          <p className="mz-graph-detail-body">{selectedFrameInfo.summary}</p>

          {(selectedFrameInfo.frame.sources.length > 0 || selectedFrameInfo.rels.length > 0) && (
            <div className="mz-chip-row">
              {selectedFrameInfo.frame.sources.map((src) => {
                const evId = formatSourceRef(src)
                const ev = modelRef.current?.evidenceById.get(evId)
                return (
                  <button
                    key={src}
                    type="button"
                    className="mz-chip mz-chip--source mz-tabular"
                    onClick={() => {
                      if (ev) void inspectEvidence(ev)
                    }}
                  >
                    {evId}
                  </button>
                )
              })}
              {selectedFrameInfo.rels.map((rel, idx) => {
                const targetId =
                  rel.subject === selectedFrameInfo.frame.id ? rel.object : rel.subject
                const arrow = rel.subject === selectedFrameInfo.frame.id ? '->' : '<-'
                return (
                  <button
                    key={`${rel.subject}-${rel.relation}-${rel.object}-${idx}`}
                    type="button"
                    className="mz-chip mz-chip--relation"
                    onClick={() => setSelected({ kind: 'frame', id: targetId })}
                  >
                    <span>{rel.relation}</span>
                    <span className="mz-tabular">
                      {arrow} {targetId}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      {selectedEvidenceInfo && (
        <div className="mz-graph-detail">
          <div className="mz-graph-detail-head">
            <div className="mz-frame-id-group">
              <span className="mz-obs-ref mz-tabular">{selectedEvidenceInfo.id}</span>
              <span className="mz-graph-status-badge" data-status={selectedEvidenceInfo.status}>
                {selectedEvidenceInfo.status === 'resident'
                  ? '活跃观察（Inbox 常驻）'
                  : selectedEvidenceInfo.status === 'active'
                    ? '活跃观察'
                    : '已归档（可按需 Recall）'}
              </span>
              {selectedEvidenceInfo.turn !== null && (
                <span className="mz-obs-meta mz-tabular">Turn {selectedEvidenceInfo.turn}</span>
              )}
            </div>
            <button
              type="button"
              className="mz-drawer-close"
              aria-label="关闭证据详情"
              onClick={() => setSelected(null)}
            >
              <CloseIcon size={13} />
            </button>
          </div>

          {evidenceDrawer && evidenceDrawer.id === selectedEvidenceInfo.id && evidenceDrawer.loading ? (
            <p className="mz-drawer-muted">正在按需检索 {selectedEvidenceInfo.id}…</p>
          ) : evidenceDrawer && evidenceDrawer.id === selectedEvidenceInfo.id && evidenceDrawer.hit ? (
            <pre className="mz-drawer-pre">{evidenceDrawer.hit.preview}</pre>
          ) : evidenceDrawer && evidenceDrawer.id === selectedEvidenceInfo.id && evidenceDrawer.error ? (
            <p className="mz-drawer-error">{evidenceDrawer.error}</p>
          ) : selectedEvidenceInfo.preview ? (
            <pre className="mz-drawer-pre">{selectedEvidenceInfo.preview}</pre>
          ) : null}

          {selectedEvidenceInfo.connectedFrameIds.length > 0 && (
            <div className="mz-chip-row">
              {selectedEvidenceInfo.connectedFrameIds.map((fId) => (
                <button
                  key={fId}
                  type="button"
                  className="mz-chip mz-chip--relation mz-tabular"
                  onClick={() => setSelected({ kind: 'frame', id: fId })}
                >
                  支撑 {fId}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
