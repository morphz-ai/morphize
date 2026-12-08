import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MemorySessionStore } from './api'
import { CheckIcon, ChevronIcon, CopyIcon, FileCodeIcon, LockIcon, RefreshIcon } from './icons'
import { SexprReader } from './SexprReader'
import {
  humanizeFrameBody,
  parseProjectedContext,
  prettyPrintSexpr,
} from './sexpr-view'
import type { ContextPreviewResponse } from './types'
import { formatTokens, observationKindLabel } from './types'

type ContextViewMode = 'structured' | 'pretty' | 'raw'
type SectionId = 'meta' | 'maintenance' | 'inbox' | 'mind' | 'recallHint'

export interface ContextViewProps {
  sessionId: string
  store: MemorySessionStore | null
  active: boolean
  stateFingerprint: string
}

export function ContextView({
  sessionId,
  store,
  active,
  stateFingerprint,
}: ContextViewProps) {
  const [mode, setMode] = useState<ContextViewMode>('structured')
  const [preview, setPreview] = useState<ContextPreviewResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [expandedEvents, setExpandedEvents] = useState<Record<string, boolean>>({})
  const [openSections, setOpenSections] = useState<Record<SectionId, boolean>>({
    meta: true,
    maintenance: true,
    inbox: true,
    mind: true,
    recallHint: true,
  })

  const copyTimerRef = useRef<number | null>(null)
  const requestSeqRef = useRef(0)

  useEffect(() => {
    setPreview(null)
    setError(null)
    setExpandedEvents({})
  }, [sessionId])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  const loadPreview = useCallback(async () => {
    if (!store) return
    const reqId = ++requestSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const next = await store.fetchContextPreview()
      if (reqId !== requestSeqRef.current) return
      setPreview(next)
    } catch (err) {
      if (reqId !== requestSeqRef.current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (reqId === requestSeqRef.current) {
        setLoading(false)
      }
    }
  }, [store])

  useEffect(() => {
    if (!active || !store) return
    void loadPreview()
  }, [active, store, stateFingerprint, loadPreview])

  const parsed = useMemo(
    () => (preview ? parseProjectedContext(preview.renderedSexpr) : null),
    [preview],
  )

  const handleCopy = async () => {
    if (!preview) return
    const payload = mode === 'pretty' ? prettyPrintSexpr(preview.renderedSexpr) : preview.renderedSexpr
    try {
      await navigator.clipboard.writeText(payload)
      setCopied(true)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard may be unavailable in restricted contexts; fail quietly.
    }
  }

  const allExpanded =
    openSections.meta &&
    openSections.inbox &&
    openSections.mind &&
    openSections.maintenance &&
    openSections.recallHint

  const toggleAllSections = () => {
    const target = !allExpanded
    setOpenSections({
      meta: target,
      maintenance: target,
      inbox: target,
      mind: target,
      recallHint: target,
    })
  }

  const toggleSection = (key: SectionId) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  if (loading && !preview) {
    return (
      <section className="mz-pane" role="tabpanel" aria-label="原始投影上下文阅读器">
        <div className="mz-empty-state">
          <FileCodeIcon size={22} className="mz-empty-icon" />
          <p className="mz-empty-title">正在读取当前投影上下文…</p>
        </div>
      </section>
    )
  }

  if (error && !preview) {
    return (
      <section className="mz-pane" role="tabpanel" aria-label="原始投影上下文阅读器">
        <div className="mz-error-inline" role="alert">
          <span>读取上下文失败：{error}</span>
          <button type="button" className="mz-text-btn" onClick={() => void loadPreview()}>
            重试
          </button>
        </div>
      </section>
    )
  }

  if (!preview || !parsed) {
    return (
      <section className="mz-pane" role="tabpanel" aria-label="原始投影上下文阅读器">
        <div className="mz-empty-state">
          <FileCodeIcon size={24} className="mz-empty-icon" />
          <p className="mz-empty-title">尚无投影上下文</p>
          <p className="mz-empty-desc">
            发送首条消息后，可在此阅读每轮实际注入模型的完整结构化上下文快照。
          </p>
        </div>
      </section>
    )
  }

  return (
    <section className="mz-pane" role="tabpanel" aria-label="原始投影上下文阅读器">
      <div className="mz-context-toolbar">
        <div className="mz-filter-group" role="group" aria-label="上下文展示格式">
          {(
            [
              ['structured', '结构化'],
              ['pretty', 'S-Expr 阅读'],
              ['raw', '原始'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="mz-pill-btn"
              data-active={mode === key ? 'true' : 'false'}
              onClick={() => setMode(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="mz-context-actions mz-tabular">
          <span className="mz-mono-meta">
            {formatTokens(preview.estimatedTokens)} tokens ·{' '}
            {preview.renderedSexpr.length.toLocaleString('en-US')} 字符
          </span>
          {mode === 'structured' && (
            <button type="button" className="mz-pill-btn" onClick={toggleAllSections}>
              {allExpanded ? '全部折叠' : '全部展开'}
            </button>
          )}
          <button
            type="button"
            className="mz-pill-btn"
            onClick={() => void handleCopy()}
            title="复制上下文文本"
          >
            {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
          <button
            type="button"
            className="mz-icon-btn"
            onClick={() => void loadPreview()}
            disabled={loading}
            title="重新读取上下文快照"
            aria-label="重新读取上下文快照"
          >
            <RefreshIcon size={13} className={loading ? 'mz-spin' : undefined} />
          </button>
        </div>
      </div>

      {error && (
        <div className="mz-error-inline" role="alert">
          <span>刷新异常：{error}</span>
          <button type="button" className="mz-text-btn" onClick={() => void loadPreview()}>
            重试
          </button>
        </div>
      )}

      {mode === 'structured' && (
        <div className="mz-context-sections">
          {parsed.meta.length > 0 && (
            <div className="mz-context-section">
              <button
                type="button"
                className="mz-context-sec-head"
                aria-expanded={openSections.meta}
                onClick={() => toggleSection('meta')}
              >
                <ChevronIcon size={13} direction={openSections.meta ? 'down' : 'right'} />
                <span className="mz-context-sec-title">meta · 上下文元信息</span>
                <span className="mz-tab-count mz-tabular">{parsed.meta.length}</span>
              </button>
              {openSections.meta && (
                <dl className="mz-context-meta-grid mz-tabular">
                  {parsed.meta.map((kv) => (
                    <div key={kv.key} className="mz-context-kv">
                      <dt>{kv.key}</dt>
                      <dd>{kv.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          )}

          {parsed.maintenance && parsed.maintenance.length > 0 && (
            <div className="mz-context-section mz-context-section--warn">
              <button
                type="button"
                className="mz-context-sec-head"
                aria-expanded={openSections.maintenance}
                onClick={() => toggleSection('maintenance')}
              >
                <ChevronIcon size={13} direction={openSections.maintenance ? 'down' : 'right'} />
                <span className="mz-context-sec-title">maintenance · 门控指令</span>
              </button>
              {openSections.maintenance && (
                <dl className="mz-context-meta-grid mz-tabular">
                  {parsed.maintenance.map((kv) => (
                    <div key={kv.key} className="mz-context-kv">
                      <dt>{kv.key}</dt>
                      <dd>{kv.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          )}

          <div className="mz-context-section">
            <button
              type="button"
              className="mz-context-sec-head"
              aria-expanded={openSections.inbox}
              onClick={() => toggleSection('inbox')}
            >
              <ChevronIcon size={13} direction={openSections.inbox ? 'down' : 'right'} />
              <span className="mz-context-sec-title">inbox · 驻留观测队列</span>
              <span className="mz-tab-count mz-tabular">{parsed.inbox.length} 条</span>
            </button>
            {openSections.inbox && (
              <div className="mz-context-sec-body">
                {parsed.inbox.length === 0 ? (
                  <p className="mz-context-empty">当前 Inbox 无驻留观测事件。</p>
                ) : (
                  parsed.inbox.map((ev, idx) => {
                    const evKey = `${ev.ref || idx}`
                    const body = ev.body ?? ''
                    const isLong = body.length > 420 || body.split('\n').length > 6
                    const expanded = Boolean(expandedEvents[evKey])
                    return (
                      <div key={evKey} className="mz-context-event">
                        <div className="mz-context-event-head">
                          <span className="mz-ref-tag mz-tabular">{ev.ref || `event-${idx + 1}`}</span>
                          {ev.turn && <span className="mz-turn-tag mz-tabular">T{ev.turn}</span>}
                          {ev.kind && (
                            <span className="mz-kind-label">{observationKindLabel(ev.kind)}</span>
                          )}
                          {ev.status && (
                            <span className="mz-status-pill">{ev.status}</span>
                          )}
                        </div>
                        {ev.extra.length > 0 && (
                          <div className="mz-context-inline-kvs mz-tabular">
                            {ev.extra.map((kv) => (
                              <span key={kv.key} className="mz-frame-tag">
                                {kv.key}: {kv.value}
                              </span>
                            ))}
                          </div>
                        )}
                        {body.length > 0 && (
                          <div className="mz-context-event-body-wrap">
                            <pre
                              className={
                                !isLong || expanded
                                  ? 'mz-context-event-body'
                                  : 'mz-context-event-body mz-context-event-body--clamped'
                              }
                            >
                              {body}
                            </pre>
                            {isLong && (
                              <button
                                type="button"
                                className="mz-text-btn"
                                onClick={() =>
                                  setExpandedEvents((prev) => ({
                                    ...prev,
                                    [evKey]: !prev[evKey],
                                  }))
                                }
                              >
                                {expanded ? '收起内容' : `展开全文 (${body.length} 字符)`}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
            )}
          </div>

          <div className="mz-context-section">
            <button
              type="button"
              className="mz-context-sec-head"
              aria-expanded={openSections.mind}
              onClick={() => toggleSection('mind')}
            >
              <ChevronIcon size={13} direction={openSections.mind ? 'down' : 'right'} />
              <span className="mz-context-sec-title">mind · 长期认知图谱</span>
              <span className="mz-tab-count mz-tabular">{parsed.mind.frames.length} 帧</span>
            </button>
            {openSections.mind && (
              <div className="mz-context-sec-body">
                {parsed.mind.frames.length === 0 ? (
                  <p className="mz-context-empty">当前 Mind 暂无常驻认知帧。</p>
                ) : (
                  parsed.mind.frames.map((frame) => {
                    const humanized = humanizeFrameBody(frame.body)
                    return (
                      <div key={frame.id} className="mz-context-event">
                        <div className="mz-context-event-head">
                          <span className="mz-frame-id mz-tabular">{frame.id}</span>
                          {frame.rev && <span className="mz-frame-rev mz-tabular">v{frame.rev}</span>}
                          {humanized.tag && <span className="mz-frame-tag">{humanized.tag}</span>}
                          {frame.protected && (
                            <span
                              className="mz-frame-flag"
                              data-flag="protected"
                              title="受保护帧：不可直接退役，需由模型先解除保护"
                            >
                              <LockIcon size={10} />
                              <span>受保护</span>
                            </span>
                          )}
                          {frame.retiring && (
                            <span className="mz-frame-flag" data-flag="retiring">
                              退役中
                            </span>
                          )}
                        </div>
                        {humanized.summary && (
                          <p className="mz-frame-summary">{humanized.summary}</p>
                        )}
                        {humanized.fields.length > 0 && (
                          <dl className="mz-frame-fields">
                            {humanized.fields.map((field, i) => (
                              <div key={`${field.key}-${i}`} className="mz-frame-field-row">
                                <dt className="mz-frame-field-key">{field.key}</dt>
                                <dd className="mz-frame-field-val">{field.value}</dd>
                              </div>
                            ))}
                          </dl>
                        )}
                        {frame.sources.length > 0 && (
                          <div className="mz-chip-row">
                            {frame.sources.map((src) => (
                              <span key={src} className="mz-chip mz-chip--static mz-tabular">
                                {src}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })
                )}

                {parsed.mind.relations.length > 0 && (
                  <div className="mz-context-sublist">
                    <span className="mz-section-label">relations ({parsed.mind.relations.length})</span>
                    <div className="mz-chip-row">
                      {parsed.mind.relations.map((rel, i) => (
                        <span key={i} className="mz-chip mz-chip--static mz-tabular">
                          {rel.subject} {rel.relation} → {rel.object}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {parsed.mind.checkpoints.length > 0 && (
                  <div className="mz-context-sublist">
                    <span className="mz-section-label">
                      checkpoints ({parsed.mind.checkpoints.length})
                    </span>
                    <div className="mz-chip-row">
                      {parsed.mind.checkpoints.map((cp) => (
                        <span key={cp.id} className="mz-chip mz-chip--static mz-tabular">
                          <strong>{cp.id}</strong>
                          {cp.version && <span className="mz-chip-muted">rev {cp.version}</span>}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {parsed.recallHint && parsed.recallHint.length > 0 && (
            <div className="mz-context-section">
              <button
                type="button"
                className="mz-context-sec-head"
                aria-expanded={openSections.recallHint}
                onClick={() => toggleSection('recallHint')}
              >
                <ChevronIcon size={13} direction={openSections.recallHint ? 'down' : 'right'} />
                <span className="mz-context-sec-title">recall-hint · 归档唤醒提示</span>
              </button>
              {openSections.recallHint && (
                <dl className="mz-context-meta-grid mz-tabular">
                  {parsed.recallHint.map((kv) => (
                    <div key={kv.key} className="mz-context-kv">
                      <dt>{kv.key}</dt>
                      <dd>{kv.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          )}

          {parsed.extras.map((extra, idx) => (
            <div key={`${extra.name}-${idx}`} className="mz-context-section">
              <div className="mz-context-sec-head mz-context-sec-head--static">
                <span className="mz-context-sec-title">{extra.name}</span>
              </div>
              <pre className="mz-sexpr-raw">{extra.raw}</pre>
            </div>
          ))}
        </div>
      )}

      {mode === 'pretty' && (
        <SexprReader source={preview.renderedSexpr} showControls defaultExpandDepth={3} />
      )}

      {mode === 'raw' && <pre className="mz-context-raw">{preview.renderedSexpr}</pre>}
    </section>
  )
}
