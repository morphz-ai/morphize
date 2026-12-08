import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { useMorphizeSession } from './api'
import { ContextView } from './ContextView'
import {
  ArchiveSearchIcon,
  CheckpointFlagIcon,
  CloseIcon,
  CodeBracesIcon,
  FileCodeIcon,
  GraphNetworkIcon,
  InboxTrayIcon,
  ListRowsIcon,
  LockIcon,
  MemoryChipIcon,
  MindLayersIcon,
  RefreshIcon,
  RelationArrowIcon,
} from './icons'
import { MemoryBar } from './MemoryBar'
import { MindGraph } from './MindGraph'
import { SexprReader } from './SexprReader'
import { humanizeFrameBody } from './sexpr-view'
import type {
  ActiveObservationSummaryDto,
  FrameSummaryDto,
  RecallHitDto,
  RecallPageDto,
  RelationSummaryDto,
} from './types'
import {
  formatCompactTokens,
  formatSourceRef,
  formatTokens,
  HARD_LIMIT_PRESETS,
  observationKindLabel,
  pressureLabel,
  pressureTone,
} from './types'

type InspectorTab = 'mind' | 'inbox' | 'archive' | 'context'
type MindFilter = 'all' | 'active' | 'protected' | 'retiring'
type MindViewMode = 'list' | 'graph'
type ArchiveMode = 'search' | 'retired_frames'

interface InlineLookupState {
  id: string
  loading: boolean
  error: string | null
  hit: RecallHitDto | null
  renderedSexpr?: string
}

export function MemoryTabTitle({ sessionId, useTabInfo }: PropsRuntime<'sidebar.right.pane.tab.title'>) {
  const { tab } = useTabInfo()
  const { snapshot } = useMorphizeSession(sessionId, tab.visible || tab.active)
  const pressure = snapshot.state?.pressure
  const tone = pressure ? pressureTone(pressure.level) : 'normal'

  return (
    <span className="mz-tab-title">
      <MemoryChipIcon size={14} className="mz-tab-title-icon" />
      <span>{tab.title || 'Context'}</span>
      {tone !== 'normal' && <span className="mz-dot" data-tone={tone} aria-hidden="true" />}
    </span>
  )
}

export function MemoryInspector({ sessionId, useTabInfo }: PropsRuntime<'sidebar.right.pane.tab'>) {
  const { tab } = useTabInfo()
  const { snapshot, store } = useMorphizeSession(sessionId, tab.visible)

  const [activeTab, setActiveTab] = useState<InspectorTab>('mind')
  const [mindFilter, setMindFilter] = useState<MindFilter>('all')
  const [mindViewMode, setMindViewMode] = useState<MindViewMode>('list')
  const [rawSexprMode, setRawSexprMode] = useState(false)
  const [highlightedFrameId, setHighlightedFrameId] = useState<string | null>(null)

  // Demand-driven lookups cached by key for current session
  const [frameSourceDrawer, setFrameSourceDrawer] = useState<
    Record<string, InlineLookupState | null>
  >({})
  const [expandedObs, setExpandedObs] = useState<Record<string, InlineLookupState>>({})

  // Archive (Recall) tab state — strictly demand-driven
  const [archiveMode, setArchiveMode] = useState<ArchiveMode>('search')
  const [archiveQuery, setArchiveQuery] = useState('')
  const [includeResidentInRecall, setIncludeResidentInRecall] = useState(false)
  const [archivePage, setArchivePage] = useState<RecallPageDto | null>(null)
  const [archiveLoading, setArchiveLoading] = useState(false)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const [archiveSearchedOnce, setArchiveSearchedOnce] = useState(false)
  const [expandedHitKeys, setExpandedHitKeys] = useState<Record<string, boolean>>({})

  const frameElementsRef = useRef<Map<string, HTMLElement>>(new Map())
  const highlightTimerRef = useRef<number | null>(null)

  // Reset local expansion caches when switching sessions
  useEffect(() => {
    setFrameSourceDrawer({})
    setExpandedObs({})
    setArchivePage(null)
    setArchiveError(null)
    setArchiveSearchedOnce(false)
    setExpandedHitKeys({})
    setHighlightedFrameId(null)
  }, [sessionId])

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current)
      }
    }
  }, [])

  // Bind host Right-Sidebar refresh command
  useEffect(() => {
    return tab.actions.bindCommands({
      refresh: () => {
        if (store) {
          void store.refresh()
        }
      },
    })
  }, [tab.actions, store])

  const state = snapshot.state
  const inspection = state?.inspection
  const pressure = state?.pressure
  const budget = state?.budget
  const tone = pressure ? pressureTone(pressure.level) : 'normal'

  const filteredFrames = useMemo(() => {
    const all = inspection?.frames ?? []
    if (mindFilter === 'active') {
      return all.filter((f) => !f.retired && !f.retiring)
    }
    if (mindFilter === 'protected') {
      return all.filter((f) => !f.retired && f.protected)
    }
    if (mindFilter === 'retiring') {
      return all.filter((f) => f.retiring && !f.retired)
    }
    return all.filter((f) => !f.retired)
  }, [inspection?.frames, mindFilter])

  const relationsByFrame = useMemo(() => {
    const map = new Map<string, Array<{ label: string; targetId: string; incoming: boolean }>>()
    for (const rel of inspection?.relations ?? []) {
      const outList = map.get(rel.subject) ?? []
      outList.push({ label: `${rel.relation} → ${rel.object}`, targetId: rel.object, incoming: false })
      map.set(rel.subject, outList)

      if (rel.object !== rel.subject) {
        const inList = map.get(rel.object) ?? []
        inList.push({ label: `${rel.subject} ${rel.relation} →`, targetId: rel.subject, incoming: true })
        map.set(rel.object, inList)
      }
    }
    return map
  }, [inspection?.relations])

  const maxObsTokens = useMemo(() => {
    let max = 1
    for (const obs of snapshot.observations) {
      if (obs.bodyTokens > max) max = obs.bodyTokens
    }
    return max
  }, [snapshot.observations])

  const residentCount = useMemo(
    () => snapshot.observations.filter((o) => o.resident).length,
    [snapshot.observations],
  )
  const nonResidentCount = Math.max(0, snapshot.observations.length - residentCount)

  const handleJumpToFrame = useCallback((targetId: string) => {
    setMindFilter('all')
    setHighlightedFrameId(targetId)
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current)
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedFrameId((curr) => (curr === targetId ? null : curr))
    }, 1800)

    window.requestAnimationFrame(() => {
      const el = frameElementsRef.current.get(targetId)
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      }
    })
  }, [])

  const handleInspectSource = async (frameId: string, sourceId: string) => {
    if (!store) return
    const current = frameSourceDrawer[frameId]
    if (current && current.id === sourceId && !current.loading) {
      setFrameSourceDrawer((prev) => ({ ...prev, [frameId]: null }))
      return
    }
    setFrameSourceDrawer((prev) => ({
      ...prev,
      [frameId]: { id: sourceId, loading: true, error: null, hit: null },
    }))
    try {
      const page = await store.recall({
        mode: 'by_id',
        ids: [sourceId],
        limit: 1,
        includeResident: true,
      })
      setFrameSourceDrawer((prev) => ({
        ...prev,
        [frameId]: {
          id: sourceId,
          loading: false,
          error: null,
          hit: page.hits[0] ?? null,
          renderedSexpr: page.renderedSexpr,
        },
      }))
    } catch (err) {
      setFrameSourceDrawer((prev) => ({
        ...prev,
        [frameId]: {
          id: sourceId,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
          hit: null,
        },
      }))
    }
  }

  const handleToggleObservation = async (obs: ActiveObservationSummaryDto) => {
    const existing = expandedObs[obs.id]
    if (existing) {
      setExpandedObs((prev) => {
        const next = { ...prev }
        delete next[obs.id]
        return next
      })
      return
    }
    if (!store) return
    setExpandedObs((prev) => ({
      ...prev,
      [obs.id]: { id: obs.id, loading: true, error: null, hit: null },
    }))
    try {
      const page = await store.recall({
        mode: 'by_id',
        ids: [obs.id],
        limit: 1,
        includeResident: true,
      })
      setExpandedObs((prev) => ({
        ...prev,
        [obs.id]: {
          id: obs.id,
          loading: false,
          error: null,
          hit: page.hits[0] ?? null,
          renderedSexpr: page.renderedSexpr,
        },
      }))
    } catch (err) {
      setExpandedObs((prev) => ({
        ...prev,
        [obs.id]: {
          id: obs.id,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
          hit: null,
        },
      }))
    }
  }

  const runRecall = useCallback(
    async (mode: ArchiveMode, queryText: string, includeRes: boolean, cursor?: string) => {
      if (!store) return
      if (mode === 'search' && queryText.trim().length === 0) {
        setArchivePage(null)
        setArchiveError(null)
        setArchiveSearchedOnce(false)
        return
      }
      setArchiveLoading(true)
      setArchiveError(null)
      setArchiveSearchedOnce(true)
      try {
        const page = await store.recall({
          mode,
          query: mode === 'search' ? queryText.trim() : undefined,
          limit: 20,
          cursor,
          includeResident: mode === 'retired_frames' ? true : includeRes,
        })
        setArchivePage((prev) =>
          cursor && prev
            ? {
                ...page,
                hits: [...prev.hits, ...page.hits],
              }
            : page,
        )
      } catch (err) {
        setArchiveError(err instanceof Error ? err.message : String(err))
      } finally {
        setArchiveLoading(false)
      }
    },
    [store],
  )

  const handleArchiveModeChange = (mode: ArchiveMode) => {
    setArchiveMode(mode)
    setArchiveError(null)
    if (mode === 'retired_frames') {
      void runRecall('retired_frames', '', true)
    } else if (archiveQuery.trim().length > 0) {
      void runRecall('search', archiveQuery, includeResidentInRecall)
    } else {
      setArchivePage(null)
      setArchiveSearchedOnce(false)
    }
  }

  const handleSearchSubmit = (event: FormEvent) => {
    event.preventDefault()
    void runRecall('search', archiveQuery, includeResidentInRecall)
  }

  const handleQuickLimitChange = async (rawValue: string) => {
    if (!store || snapshot.savingLimit) return
    if (rawValue === 'auto') {
      await store.setHardLimit(null)
      return
    }
    const parsed = Number.parseInt(rawValue, 10)
    if (Number.isInteger(parsed)) {
      await store.setHardLimit(parsed)
    }
  }

  const limitSelectValue = useMemo(() => {
    if (!budget || budget.sessionHardTokenLimit === null) return 'auto'
    const isPreset = HARD_LIMIT_PRESETS.some((p) => p.value === budget.sessionHardTokenLimit)
    return isPreset ? String(budget.sessionHardTokenLimit) : '__custom__'
  }, [budget])

  const freeTokens = pressure ? Math.max(0, pressure.hardLimit - pressure.estimatedTokens) : 0
  const stateFingerprint = `${inspection?.mindVersion ?? 0}:${inspection?.stateHash ?? ''}:${inspection?.lastHostSeq ?? 0}:${budget?.effectiveHardLimit ?? 0}`

  return (
    <div className="mz-inspector">
      <header className="mz-telemetry">
        <div className="mz-telemetry-top">
          <div className="mz-telemetry-heading">
            <MemoryChipIcon size={16} className="mz-telemetry-icon" />
            <h2 className="mz-telemetry-title">活跃上下文</h2>
          </div>

          <div className="mz-telemetry-actions">
            {inspection && (
              <span className="mz-mono-meta mz-tabular" title={`Context Hash: ${inspection.stateHash}`}>
                rev {inspection.mindVersion} · #{inspection.stateHash.slice(0, 7)}
              </span>
            )}
            {pressure && (
              <span className="mz-badge" data-tone={tone}>
                {pressureLabel(pressure.level)}
              </span>
            )}
            <button
              type="button"
              className="mz-icon-btn"
              onClick={() => store && void store.refresh()}
              disabled={!store || snapshot.loading}
              title="刷新上下文快照"
              aria-label="刷新上下文快照"
            >
              <RefreshIcon size={14} className={snapshot.loading ? 'mz-spin' : undefined} />
            </button>
          </div>
        </div>

        {pressure && budget ? (
          <>
            <div className="mz-telemetry-bar-row">
              <div className="mz-telemetry-bar-wrap">
                <MemoryBar pressure={pressure} variant="detailed" />
              </div>
              <label className="mz-limit-select-wrap" title="当前会话 Hard Limit 内存配额">
                <select
                  className="mz-limit-select mz-tabular"
                  value={limitSelectValue}
                  disabled={snapshot.savingLimit || !store}
                  onChange={(e) => void handleQuickLimitChange(e.target.value)}
                  aria-label="切换活跃上下文上限"
                >
                  {HARD_LIMIT_PRESETS.map((preset) => (
                    <option key={preset.label} value={preset.value === null ? 'auto' : String(preset.value)}>
                      {preset.value === null ? 'Auto' : preset.label}
                    </option>
                  ))}
                  {limitSelectValue === '__custom__' && budget.sessionHardTokenLimit !== null && (
                    <option value="__custom__">
                      {formatCompactTokens(budget.sessionHardTokenLimit)}
                    </option>
                  )}
                </select>
              </label>
            </div>

            <div className="mz-telemetry-usage-line mz-tabular">
              <span>
                活跃 <strong>{formatTokens(pressure.estimatedTokens)}</strong> /{' '}
                {formatTokens(budget.effectiveHardLimit)} tokens
              </span>
              <span>空闲 {formatCompactTokens(freeTokens)}</span>
            </div>

            <div className="mz-metrics-strip mz-tabular">
              <div className="mz-metric-cell">
                <span className="mz-kv-dot" data-series="mind">Mind</span>
                <strong>{formatCompactTokens(pressure.mindTokens)}</strong>
                <span className="mz-metric-sub">
                  {inspection?.activeFrames ?? 0} 帧
                  {(inspection?.protectedCount ?? 0) > 0
                    ? ` · ${inspection?.protectedCount ?? 0} 受保护`
                    : ''}
                </span>
              </div>
              <div className="mz-metric-cell">
                <span className="mz-kv-dot" data-series="inbox">Inbox</span>
                <strong>{formatCompactTokens(pressure.inboxTokens)}</strong>
                <span className="mz-metric-sub">{pressure.activeObservations} 活跃</span>
              </div>
              <div className="mz-metric-cell">
                <span className="mz-kv-dot" data-series="free">历史归档</span>
                <strong>{inspection?.totalObservations ?? 0} 条</strong>
                <span className="mz-metric-sub">
                  归档 {inspection?.retiredObservations ?? 0}
                </span>
              </div>
            </div>

            {pressure.level === 'critical' && (
              <div className="mz-critical-banner" role="status">
                <span>
                  活跃上下文达到临界整理线（{formatTokens(pressure.criticalLimit)} tokens）：工具执行已切入整理门控。
                  {pressure.nonResidentObservations > 0
                    ? ` 当前视图已做有界滑窗（${pressure.nonResidentObservations} 条活跃观测暂不驻留，可随时 via Recall 检索）。`
                    : ' Agent 正在通过 context_tx 提炼或退役帧以释放空间。'}
                </span>
              </div>
            )}
          </>
        ) : (
          <div className="mz-telemetry-placeholder">
            {snapshot.error ? `状态读取失败: ${snapshot.error}` : '正在读取当前会话上下文投影…'}
          </div>
        )}

        <nav className="mz-tab-bar" role="tablist" aria-label="上下文视图">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'mind'}
            className="mz-tab-btn"
            data-active={activeTab === 'mind' ? 'true' : 'false'}
            onClick={() => setActiveTab('mind')}
          >
            <MindLayersIcon size={14} />
            <span>Mind</span>
            <span className="mz-tab-count mz-tabular">{inspection?.activeFrames ?? 0}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'inbox'}
            className="mz-tab-btn"
            data-active={activeTab === 'inbox' ? 'true' : 'false'}
            onClick={() => setActiveTab('inbox')}
          >
            <InboxTrayIcon size={14} />
            <span>Inbox</span>
            <span className="mz-tab-count mz-tabular">{pressure?.activeObservations ?? 0}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'archive'}
            className="mz-tab-btn"
            data-active={activeTab === 'archive' ? 'true' : 'false'}
            onClick={() => setActiveTab('archive')}
          >
            <ArchiveSearchIcon size={14} />
            <span>Archive</span>
            <span className="mz-tab-count mz-tabular">{inspection?.retiredObservations ?? 0}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'context'}
            className="mz-tab-btn"
            data-active={activeTab === 'context' ? 'true' : 'false'}
            onClick={() => setActiveTab('context')}
          >
            <FileCodeIcon size={14} />
            <span>Context</span>
          </button>
        </nav>
      </header>

      <div className="mz-scroll-body">
        {snapshot.error && state && (
          <div className="mz-error-inline" role="alert">
            <span>同步异常：{snapshot.error}</span>
            <button type="button" className="mz-text-btn" onClick={() => store && void store.refresh()}>
              重试
            </button>
          </div>
        )}

        {activeTab === 'mind' && (
          <section className="mz-pane" role="tabpanel" aria-label="Mind 认知帧">
            <div className="mz-pane-toolbar">
              <div className="mz-filter-group" role="group" aria-label="帧状态过滤">
                {(
                  [
                    ['all', `全部 (${inspection?.activeFrames ?? 0})`],
                    ['active', '活跃'],
                    ['protected', `受保护 (${inspection?.protectedCount ?? 0})`],
                    ['retiring', `退役中 (${inspection?.retiringFrames ?? 0})`],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="mz-pill-btn mz-tabular"
                    data-active={mindFilter === key ? 'true' : 'false'}
                    onClick={() => setMindFilter(key)}
                  >
                    {key === 'protected' && <LockIcon size={11} />}
                    <span>{label}</span>
                  </button>
                ))}
              </div>

              <div className="mz-mind-toolbar-right">
                <div className="mz-segmented-sm" role="group" aria-label="Mind 展示方式">
                  <button
                    type="button"
                    className="mz-seg-btn"
                    data-active={mindViewMode === 'list' ? 'true' : 'false'}
                    onClick={() => setMindViewMode('list')}
                    title="列表视图"
                  >
                    <ListRowsIcon size={12} />
                    <span>列表</span>
                  </button>
                  <button
                    type="button"
                    className="mz-seg-btn"
                    data-active={mindViewMode === 'graph' ? 'true' : 'false'}
                    onClick={() => setMindViewMode('graph')}
                    title="关系图谱视图"
                  >
                    <GraphNetworkIcon size={12} />
                    <span>图谱</span>
                  </button>
                </div>

                {mindViewMode === 'list' && (
                  <button
                    type="button"
                    className="mz-pill-btn"
                    data-active={rawSexprMode ? 'true' : 'false'}
                    onClick={() => setRawSexprMode((v) => !v)}
                    title="切换结构化与 S-Expr 阅读模式"
                  >
                    <CodeBracesIcon size={13} />
                    <span>{rawSexprMode ? 'S-Expr 阅读' : '结构化'}</span>
                  </button>
                )}
              </div>
            </div>

            {mindViewMode === 'graph' ? (
              <MindGraph
                frames={filteredFrames}
                relations={inspection?.relations ?? []}
                activeObservations={snapshot.observations}
                store={store}
                onLocateFrameInList={(frameId) => {
                  setMindViewMode('list')
                  handleJumpToFrame(frameId)
                }}
              />
            ) : filteredFrames.length === 0 ? (
              <div className="mz-empty-state">
                <MindLayersIcon size={24} className="mz-empty-icon" />
                <p className="mz-empty-title">
                  {mindFilter === 'retiring'
                    ? '当前没有正在退役的帧'
                    : mindFilter === 'protected'
                      ? '当前没有受保护的认知帧'
                      : 'Mind 尚无常驻认知帧'}
                </p>
                <p className="mz-empty-desc">
                  Mind 用于承载模型提炼后的长期事实、决策与约束。随着对话推进，Agent 会调用{' '}
                  <code>context_tx</code> 将 Inbox 中的观测吸收为结构化认知帧。
                </p>
              </div>
            ) : (
              <div className="mz-frame-list">
                {filteredFrames.map((frame) => (
                  <FrameRow
                    key={frame.id}
                    frame={frame}
                    rawMode={rawSexprMode}
                    highlighted={highlightedFrameId === frame.id}
                    relations={relationsByFrame.get(frame.id) ?? []}
                    sourceDrawer={frameSourceDrawer[frame.id] ?? null}
                    onBindElement={(el) => {
                      if (el) frameElementsRef.current.set(frame.id, el)
                      else frameElementsRef.current.delete(frame.id)
                    }}
                    onInspectSource={(src) => void handleInspectSource(frame.id, src)}
                    onCloseSourceDrawer={() =>
                      setFrameSourceDrawer((prev) => ({ ...prev, [frame.id]: null }))
                    }
                    onJumpFrame={handleJumpToFrame}
                  />
                ))}
              </div>
            )}

            {inspection && inspection.checkpoints.length > 0 && (
              <div className="mz-checkpoints-section">
                <div className="mz-section-label">
                  <CheckpointFlagIcon size={13} />
                  <span>MVCC Checkpoints</span>
                </div>
                <div className="mz-chip-row">
                  {inspection.checkpoints.map((cp) => (
                    <span key={cp.id} className="mz-chip mz-chip--static mz-tabular">
                      <strong>{cp.id}</strong>
                      <span className="mz-chip-muted">rev {cp.createdVersion}</span>
                    </span>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        {activeTab === 'inbox' && (
          <section className="mz-pane" role="tabpanel" aria-label="Inbox 观测流">
            <div className="mz-pane-summary mz-tabular">
              <span>
                常驻滑窗 <strong>{residentCount}</strong> 条 · 未常驻/可 Recall{' '}
                <strong>{nonResidentCount}</strong> 条
              </span>
              <span className="mz-summary-hint">点击展开完整片段</span>
            </div>

            {snapshot.observations.length === 0 ? (
              <div className="mz-empty-state">
                <InboxTrayIcon size={24} className="mz-empty-icon" />
                <p className="mz-empty-title">Inbox 暂无待整理观测</p>
                <p className="mz-empty-desc">
                  每一轮用户消息、助手输出和工具返回都会进入有序 Inbox 并被分配{' '}
                  <code>@eN</code> 指针，已吸收的条目会被模型从活跃上下文退役至历史归档。
                </p>
              </div>
            ) : (
              <>
                <div className="mz-obs-list">
                  {snapshot.observations.map((obs) => {
                    const expanded = expandedObs[obs.id]
                    const weightPct = Math.max(
                      4,
                      Math.min(100, Math.round((obs.bodyTokens / maxObsTokens) * 100)),
                    )
                    return (
                      <div key={obs.id} className="mz-obs-item" data-resident={obs.resident ? 'true' : 'false'}>
                        <button
                          type="button"
                          className="mz-obs-trigger"
                          aria-expanded={Boolean(expanded)}
                          onClick={() => void handleToggleObservation(obs)}
                        >
                          <div className="mz-obs-head">
                            <div className="mz-obs-identity">
                              <span className="mz-ref-tag mz-tabular">{obs.refAlias}</span>
                              <span className="mz-turn-tag mz-tabular">T{obs.turn}</span>
                              <span className="mz-kind-label">
                                {observationKindLabel(obs.kind, obs.toolName)}
                              </span>
                            </div>
                            <div className="mz-obs-right">
                              <span
                                className="mz-status-pill"
                                data-resident={obs.resident ? 'true' : 'false'}
                              >
                                {obs.resident ? '常驻' : '可 Recall'}
                              </span>
                              <span className="mz-obs-tokens mz-tabular">
                                {formatCompactTokens(obs.bodyTokens)}t
                              </span>
                            </div>
                          </div>

                          <div className="mz-obs-weight-track" aria-hidden="true">
                            <span
                              className="mz-obs-weight-fill"
                              style={{ width: `${weightPct}%` }}
                            />
                          </div>

                          <p className="mz-obs-preview">{obs.preview}</p>
                        </button>

                        {expanded && (
                          <div className="mz-inline-drawer">
                            {expanded.loading ? (
                              <span className="mz-drawer-muted">正在按需读取 {obs.refAlias}…</span>
                            ) : expanded.error ? (
                              <span className="mz-drawer-error">读取失败：{expanded.error}</span>
                            ) : (
                              <pre className="mz-drawer-pre">
                                {expanded.hit?.preview || obs.preview}
                              </pre>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>

                {snapshot.hasMoreObservations && (
                  <div className="mz-load-more-wrap">
                    <button
                      type="button"
                      className="mz-load-more-btn"
                      disabled={snapshot.loadingMoreObservations || !store}
                      onClick={() => store && void store.loadOlderObservations()}
                    >
                      {snapshot.loadingMoreObservations ? '正在加载…' : '加载更早的活跃观测'}
                    </button>
                  </div>
                )}
              </>
            )}
          </section>
        )}

        {activeTab === 'archive' && (
          <section className="mz-pane" role="tabpanel" aria-label="Archive 无损归档与 Recall 检索">
            <div className="mz-pane-toolbar">
              <div className="mz-filter-group" role="group" aria-label="归档检索模式">
                <button
                  type="button"
                  className="mz-pill-btn"
                  data-active={archiveMode === 'search' ? 'true' : 'false'}
                  onClick={() => handleArchiveModeChange('search')}
                >
                  全文检索 (FTS5)
                </button>
                <button
                  type="button"
                  className="mz-pill-btn mz-tabular"
                  data-active={archiveMode === 'retired_frames' ? 'true' : 'false'}
                  onClick={() => handleArchiveModeChange('retired_frames')}
                >
                  已退役 Mind 帧 ({inspection?.retiredFrames ?? 0})
                </button>
              </div>
            </div>

            {archiveMode === 'search' && (
              <form className="mz-archive-form" onSubmit={handleSearchSubmit}>
                <div className="mz-search-row">
                  <input
                    type="search"
                    className="mz-search-input"
                    value={archiveQuery}
                    onChange={(e) => setArchiveQuery(e.target.value)}
                    placeholder="按关键词检索全部历史（支持中英文分词）…"
                    aria-label="归档上下文全文检索关键词"
                  />
                  <button
                    type="submit"
                    className="mz-search-submit"
                    disabled={archiveLoading || archiveQuery.trim().length === 0 || !store}
                  >
                    检索
                  </button>
                </div>
                <label className="mz-checkbox-row">
                  <input
                    type="checkbox"
                    checked={includeResidentInRecall}
                    onChange={(e) => setIncludeResidentInRecall(e.target.checked)}
                  />
                  <span>同时包含当前仍在活跃上下文中的条目</span>
                </label>
              </form>
            )}

            {archiveError && (
              <div className="mz-error-inline" role="alert">
                <span>检索失败：{archiveError}</span>
              </div>
            )}

            {archiveLoading && !archivePage ? (
              <div className="mz-empty-state">
                <ArchiveSearchIcon size={22} className="mz-empty-icon" />
                <p className="mz-empty-title">正在检索归档…</p>
              </div>
            ) : !archiveSearchedOnce ? (
              <div className="mz-empty-state">
                <ArchiveSearchIcon size={24} className="mz-empty-icon" />
                <p className="mz-empty-title">无损归档 · 按需唤醒</p>
                <p className="mz-empty-desc">
                  退役（retire）不等于删除（delete）。所有移出活跃窗口的历史观测与 Mind
                  帧均永久保存在 ContextDB 归档中，支持中英文全文检索与游标翻页。
                </p>
              </div>
            ) : archivePage && archivePage.hits.length === 0 ? (
              <div className="mz-empty-state">
                <ArchiveSearchIcon size={22} className="mz-empty-icon" />
                <p className="mz-empty-title">未找到匹配条目</p>
                <p className="mz-empty-desc">
                  {archiveMode === 'search'
                    ? '可尝试更换关键词，或勾选“同时包含当前仍在活跃上下文中的条目”。'
                    : '当前会话尚未有完全退役的 Mind 帧。'}
                </p>
              </div>
            ) : (
              archivePage && (
                <>
                  <div className="mz-pane-summary mz-tabular">
                    <span>命中 {archivePage.hits.length} 条{archivePage.hasMore ? '+' : ''}</span>
                    <span className="mz-summary-hint">分词器: {archivePage.segmenter}</span>
                  </div>
                  <div className="mz-hit-list">
                    {archivePage.hits.map((hit) => {
                      const hitKey = `${hit.docKind}:${hit.itemId}:${hit.seq}`
                      const isExpanded = Boolean(expandedHitKeys[hitKey])
                      return (
                        <div key={hitKey} className="mz-hit-item">
                          <button
                            type="button"
                            className="mz-hit-trigger"
                            aria-expanded={isExpanded}
                            onClick={() =>
                              setExpandedHitKeys((prev) => ({
                                ...prev,
                                [hitKey]: !prev[hitKey],
                              }))
                            }
                          >
                            <div className="mz-hit-head">
                              <div className="mz-obs-identity">
                                <span className="mz-ref-tag mz-tabular">
                                  {hit.refAlias || hit.itemId}
                                </span>
                                <span className="mz-turn-tag mz-tabular">
                                  {hit.docKind === 'frame' ? `v${hit.seq}` : `T${hit.turn}`}
                                </span>
                                <span className="mz-kind-label">
                                  {hit.docKind === 'frame' ? 'Mind 帧' : '观测'}
                                </span>
                              </div>
                              <span
                                className="mz-status-pill"
                                data-retired={hit.retired ? 'true' : 'false'}
                              >
                                {hit.retired ? '已归档' : hit.resident ? '常驻' : '滑出'}
                              </span>
                            </div>
                            <p className={isExpanded ? 'mz-hit-body mz-hit-body--expanded' : 'mz-hit-body'}>
                              {hit.preview}
                            </p>
                          </button>
                        </div>
                      )
                    })}
                  </div>

                  {archivePage.hasMore && archivePage.nextCursor && (
                    <div className="mz-load-more-wrap">
                      <button
                        type="button"
                        className="mz-load-more-btn"
                        disabled={archiveLoading}
                        onClick={() =>
                          void runRecall(
                            archiveMode,
                            archiveQuery,
                            includeResidentInRecall,
                            archivePage.nextCursor ?? undefined,
                          )
                        }
                      >
                        {archiveLoading ? '正在加载…' : '加载更多归档结果'}
                      </button>
                    </div>
                  )}
                </>
              )
            )}
          </section>
        )}

        {activeTab === 'context' && (
          <ContextView
            sessionId={sessionId}
            store={store}
            active={tab.visible && activeTab === 'context'}
            stateFingerprint={stateFingerprint}
          />
        )}
      </div>
    </div>
  )
}

interface FrameRowProps {
  frame: FrameSummaryDto
  rawMode: boolean
  highlighted: boolean
  relations: Array<{ label: string; targetId: string; incoming: boolean }>
  sourceDrawer: InlineLookupState | null
  onBindElement: (el: HTMLElement | null) => void
  onInspectSource: (sourceId: string) => void
  onCloseSourceDrawer: () => void
  onJumpFrame: (targetId: string) => void
}

function FrameRow({
  frame,
  rawMode,
  highlighted,
  relations,
  sourceDrawer,
  onBindElement,
  onInspectSource,
  onCloseSourceDrawer,
  onJumpFrame,
}: FrameRowProps) {
  const humanized = useMemo(() => humanizeFrameBody(frame.body), [frame.body])

  return (
    <article
      ref={onBindElement}
      className="mz-frame-item"
      data-highlighted={highlighted ? 'true' : 'false'}
      data-protected={frame.protected ? 'true' : 'false'}
      data-retiring={frame.retiring ? 'true' : 'false'}
    >
      <div className="mz-frame-head">
        <div className="mz-frame-id-group">
          <span className="mz-frame-id mz-tabular">{frame.id}</span>
          <span className="mz-frame-rev mz-tabular">v{frame.revision}</span>
          {humanized.tag && <span className="mz-frame-tag">{humanized.tag}</span>}
          {frame.protected && (
            <span
              className="mz-frame-flag"
              data-flag="protected"
              title="受保护帧：不可直接退役，需由模型先解除保护"
            >
              <LockIcon size={11} />
              <span>受保护</span>
            </span>
          )}
          {frame.retiring && (
            <span className="mz-frame-flag" data-flag="retiring">
              退役中
            </span>
          )}
        </div>
      </div>

      {rawMode ? (
        <SexprReader source={humanized.raw} compact />
      ) : (
        <div className="mz-frame-body">
          {humanized.summary && <p className="mz-frame-summary">{humanized.summary}</p>}
          {humanized.fields.length > 0 && (
            <dl className="mz-frame-fields">
              {humanized.fields.map((field, idx) => (
                <div key={`${field.key}-${idx}`} className="mz-frame-field-row">
                  <dt className="mz-frame-field-key">{field.key}</dt>
                  <dd className="mz-frame-field-val">{field.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      )}

      {(frame.sources.length > 0 || relations.length > 0) && (
        <div className="mz-chip-row">
          {frame.sources.map((src) => {
            const active = sourceDrawer?.id === src
            return (
              <button
                key={src}
                type="button"
                className="mz-chip mz-chip--source mz-tabular"
                data-active={active ? 'true' : 'false'}
                onClick={() => onInspectSource(src)}
                title={`按需回溯溯源观测 ${formatSourceRef(src)}`}
              >
                {formatSourceRef(src)}
              </button>
            )
          })}

          {relations.map((rel, idx) => (
            <button
              key={`${rel.targetId}-${idx}`}
              type="button"
              className="mz-chip mz-chip--relation mz-tabular"
              onClick={() => onJumpFrame(rel.targetId)}
              title={`跳转到关联帧 ${rel.targetId}`}
            >
              <RelationArrowIcon size={12} />
              <span>{rel.label}</span>
            </button>
          ))}
        </div>
      )}

      {sourceDrawer && (
        <div className="mz-inline-drawer mz-source-drawer">
          <div className="mz-drawer-head">
            <span className="mz-ref-tag mz-tabular">
              溯源 {formatSourceRef(sourceDrawer.id)}
            </span>
            {sourceDrawer.hit && (
              <span className="mz-chip-muted mz-tabular">
                T{sourceDrawer.hit.turn} · {sourceDrawer.hit.retired ? '已归档' : sourceDrawer.hit.resident ? '常驻' : '滑出'}
              </span>
            )}
            <button
              type="button"
              className="mz-drawer-close"
              onClick={onCloseSourceDrawer}
              aria-label="关闭溯源详情"
            >
              <CloseIcon size={12} />
            </button>
          </div>

          {sourceDrawer.loading ? (
            <span className="mz-drawer-muted">正在通过 Recall 查询原文…</span>
          ) : sourceDrawer.error ? (
            <span className="mz-drawer-error">回溯失败：{sourceDrawer.error}</span>
          ) : sourceDrawer.hit ? (
            <pre className="mz-drawer-pre">{sourceDrawer.hit.preview}</pre>
          ) : (
            <span className="mz-drawer-muted">未在 Archive 中找到该溯源条目（可能仅存在外部引用）。</span>
          )}
        </div>
      )}
    </article>
  )
}
