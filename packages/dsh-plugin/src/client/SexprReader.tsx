import { Fragment, useEffect, useMemo, useState } from 'react'
import { ChevronIcon } from './icons'
import type { SexprNode } from './sexpr-view'
import { parseSexpr, renderSexprInline, summarizeSexprList } from './sexpr-view'

export interface SexprReaderProps {
  source: string
  compact?: boolean
  defaultExpandDepth?: number
  showControls?: boolean
}

const STRUCTURAL_HEADS = new Set([
  'context',
  'meta',
  'maintenance',
  'inbox',
  'event',
  'mind',
  'frames',
  'frame',
  'relations',
  'checkpoints',
  'recall-hint',
])

const MAX_INLINE_LEN = 88
const LONG_STR_CHARS = 96
const COLLAPSE_STR_CHARS = 600
const COLLAPSE_STR_LINES = 10

function isLongOrMultilineString(value: string): boolean {
  return value.length > LONG_STR_CHARS || value.includes('\n') || value.includes('\r')
}

function classifyAtom(value: string, isHead: boolean): 'head' | 'ref' | 'num' | 'plain' {
  if (isHead) return 'head'
  if (/^(@e\d+|f-\d+|c-\d+)$/.test(value)) return 'ref'
  if (/^-?\d+(\.\d+)?$/.test(value)) return 'num'
  return 'plain'
}

function canRenderInlineList(node: Extract<SexprNode, { kind: 'list' }>, depth: number): boolean {
  if (node.items.length === 0) return true
  const head = node.items[0]?.kind === 'atom' ? node.items[0].value : ''
  if (depth <= 1 && STRUCTURAL_HEADS.has(head) && node.items.length > 1) {
    return false
  }
  for (const child of node.items) {
    if (child.kind === 'list') return false
    if (child.kind === 'string' && isLongOrMultilineString(child.value)) return false
  }
  return renderSexprInline(node).length <= MAX_INLINE_LEN
}

function InlineAtom({ value, isHead = false }: { value: string; isHead?: boolean }) {
  const kind = classifyAtom(value, isHead)
  if (kind === 'plain') {
    return <span>{value}</span>
  }
  return <span className={`mz-sx-${kind}`}>{value}</span>
}

function InlineSexprList({
  node,
  trailingParens,
}: {
  node: Extract<SexprNode, { kind: 'list' }>
  trailingParens: string
}) {
  return (
    <div className="mz-sx-line">
      <span className="mz-sx-paren">(</span>
      {node.items.map((item, idx) => (
        <Fragment key={idx}>
          {idx > 0 && ' '}
          {item.kind === 'atom' ? (
            <InlineAtom value={item.value} isHead={idx === 0} />
          ) : item.kind === 'string' ? (
            <span className="mz-sx-str">{renderSexprInline(item)}</span>
          ) : (
            <InlineSexprList node={item} trailingParens="" />
          )}
        </Fragment>
      ))}
      <span className="mz-sx-paren">){trailingParens}</span>
    </div>
  )
}

function ReadableStringBlock({
  value,
  trailingParens,
}: {
  value: string
  trailingParens: string
}) {
  const lines = useMemo(() => value.split(/\r?\n/), [value])
  const shouldClamp = lines.length > COLLAPSE_STR_LINES || value.length > COLLAPSE_STR_CHARS
  const [expanded, setExpanded] = useState(false)

  const displayText = useMemo(() => {
    if (!shouldClamp || expanded) return value
    if (lines.length > COLLAPSE_STR_LINES) {
      return `${lines.slice(0, COLLAPSE_STR_LINES).join('\n')}\n…`
    }
    return `${value.slice(0, 520).trimEnd()}…`
  }, [expanded, lines, shouldClamp, value])

  return (
    <div className="mz-sx-str-block">
      <pre className="mz-sx-str-text">
        <span className="mz-sx-paren">"</span>
        {displayText}
        <span className="mz-sx-paren">"{trailingParens}</span>
      </pre>
      {shouldClamp && (
        <button
          type="button"
          className="mz-sx-str-toggle"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? '收起文本' : `展开全文 (${value.length} 字)`}
        </button>
      )}
    </div>
  )
}

interface TreeNodeProps {
  node: SexprNode
  depth: number
  isHead?: boolean
  trailingParens: string
  expandEpoch: number
  targetExpandDepth: number
}

function SexprNodeView({
  node,
  depth,
  isHead = false,
  trailingParens,
  expandEpoch,
  targetExpandDepth,
}: TreeNodeProps) {
  if (node.kind === 'atom') {
    return (
      <div className="mz-sx-line">
        <InlineAtom value={node.value} isHead={isHead} />
        {trailingParens && <span className="mz-sx-paren">{trailingParens}</span>}
      </div>
    )
  }

  if (node.kind === 'string') {
    if (!isLongOrMultilineString(node.value)) {
      return (
        <div className="mz-sx-line">
          <span className="mz-sx-str">{renderSexprInline(node)}</span>
          {trailingParens && <span className="mz-sx-paren">{trailingParens}</span>}
        </div>
      )
    }
    return <ReadableStringBlock value={node.value} trailingParens={trailingParens} />
  }

  if (canRenderInlineList(node, depth)) {
    return <InlineSexprList node={node} trailingParens={trailingParens} />
  }

  return (
    <SexprCollapsibleList
      node={node}
      depth={depth}
      trailingParens={trailingParens}
      expandEpoch={expandEpoch}
      targetExpandDepth={targetExpandDepth}
    />
  )
}

function SexprCollapsibleList({
  node,
  depth,
  trailingParens,
  expandEpoch,
  targetExpandDepth,
}: {
  node: Extract<SexprNode, { kind: 'list' }>
  depth: number
  trailingParens: string
  expandEpoch: number
  targetExpandDepth: number
}) {
  const [open, setOpen] = useState(() => depth < targetExpandDepth)

  useEffect(() => {
    setOpen(depth < targetExpandDepth)
  }, [depth, expandEpoch, targetExpandDepth])

  const hasHeadAtom = node.items[0]?.kind === 'atom'
  const headText = hasHeadAtom ? (node.items[0] as { kind: 'atom'; value: string }).value : ''
  const children = hasHeadAtom ? node.items.slice(1) : node.items
  const summary = useMemo(() => summarizeSexprList(node), [node])

  return (
    <div className="mz-sx-node" data-open={open ? 'true' : 'false'}>
      <div className="mz-sx-head-row">
        <button
          type="button"
          className="mz-sx-toggle"
          aria-expanded={open}
          aria-label={open ? `折叠 ${headText || '列表'}` : `展开 ${headText || '列表'}`}
          onClick={() => setOpen((prev) => !prev)}
        >
          <ChevronIcon
            size={11}
            direction="right"
            className="mz-sx-chevron"
          />
          <span className="mz-sx-paren">(</span>
          {headText && <span className="mz-sx-head">{headText}</span>}
        </button>

        {!open && (
          <button
            type="button"
            className="mz-sx-summary"
            onClick={() => setOpen(true)}
            title="点击展开"
          >
            <span>{summary}</span>
            <span className="mz-sx-paren">){trailingParens}</span>
          </button>
        )}
      </div>

      {open && (
        <div className="mz-sx-children">
          {children.map((child, idx) => {
            const isLast = idx === children.length - 1
            return (
              <SexprNodeView
                key={idx}
                node={child}
                depth={depth + 1}
                trailingParens={isLast ? `${trailingParens})` : ''}
                expandEpoch={expandEpoch}
                targetExpandDepth={targetExpandDepth}
              />
            )
          })}
          {children.length === 0 && (
            <div className="mz-sx-line">
              <span className="mz-sx-paren">){trailingParens}</span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function SexprReader({
  source,
  compact = false,
  defaultExpandDepth = 3,
  showControls = false,
}: SexprReaderProps) {
  const parsed = useMemo(() => parseSexpr(source), [source])
  const [expandState, setExpandState] = useState(() => ({
    epoch: 0,
    targetDepth: defaultExpandDepth,
  }))

  if (parsed.length === 0) {
    return <pre className="mz-sexpr-raw">{source}</pre>
  }

  return (
    <div className="mz-sx-reader" data-compact={compact ? 'true' : 'false'}>
      {showControls && (
        <div className="mz-sx-controls">
          <button
            type="button"
            className="mz-sx-ctrl-btn"
            onClick={() =>
              setExpandState((prev) => ({
                epoch: prev.epoch + 1,
                targetDepth: 999,
              }))
            }
          >
            全部展开
          </button>
          <button
            type="button"
            className="mz-sx-ctrl-btn"
            onClick={() =>
              setExpandState((prev) => ({
                epoch: prev.epoch + 1,
                targetDepth: 1,
              }))
            }
          >
            仅看大纲
          </button>
        </div>
      )}

      <div className="mz-sx-tree">
        {parsed.map((node, idx) => (
          <SexprNodeView
            key={idx}
            node={node}
            depth={0}
            trailingParens=""
            expandEpoch={expandState.epoch}
            targetExpandDepth={expandState.targetDepth}
          />
        ))}
      </div>
    </div>
  )
}
