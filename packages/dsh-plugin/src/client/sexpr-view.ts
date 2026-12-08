export type SexprNode =
  | { kind: 'list'; items: SexprNode[] }
  | { kind: 'string'; value: string }
  | { kind: 'atom'; value: string }

interface Token {
  kind: 'lparen' | 'rparen' | 'string' | 'atom'
  value: string
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  const len = input.length

  while (i < len) {
    const ch = input[i]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1
      continue
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(' })
      i += 1
      continue
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')' })
      i += 1
      continue
    }
    if (ch === '"') {
      let buf = ''
      i += 1
      while (i < len) {
        const cur = input[i]!
        if (cur === '\\' && i + 1 < len) {
          const next = input[i + 1]!
          if (next === 'n') buf += '\n'
          else if (next === 't') buf += '\t'
          else buf += next
          i += 2
          continue
        }
        if (cur === '"') {
          i += 1
          break
        }
        buf += cur
        i += 1
      }
      tokens.push({ kind: 'string', value: buf })
      continue
    }
    let start = i
    while (i < len) {
      const cur = input[i]!
      if (cur === ' ' || cur === '\t' || cur === '\n' || cur === '\r' || cur === '(' || cur === ')' || cur === '"') {
        break
      }
      i += 1
    }
    tokens.push({ kind: 'atom', value: input.slice(start, i) })
  }
  return tokens
}

/**
 * Iterative S-expression parser bounded safely against deep nesting.
 */
export function parseSexpr(input: string): SexprNode[] {
  const tokens = tokenize(input)
  const root: SexprNode[] = []
  const stack: SexprNode[][] = [root]

  for (const token of tokens) {
    if (token.kind === 'lparen') {
      const items: SexprNode[] = []
      stack[stack.length - 1]!.push({ kind: 'list', items })
      stack.push(items)
    } else if (token.kind === 'rparen') {
      if (stack.length > 1) {
        stack.pop()
      }
    } else if (token.kind === 'string') {
      stack[stack.length - 1]!.push({ kind: 'string', value: token.value })
    } else {
      stack[stack.length - 1]!.push({ kind: 'atom', value: token.value })
    }
  }
  return root
}

function formatNodeValue(node: SexprNode): string {
  if (node.kind === 'string' || node.kind === 'atom') {
    return node.value
  }
  if (node.items.length === 0) return '()'
  const parts = node.items.map(formatNodeValue)
  if (node.items.length === 2 && node.items[0]!.kind === 'atom') {
    return `${formatNodeValue(node.items[0]!)}: ${formatNodeValue(node.items[1]!)}`
  }
  return parts.join(' · ')
}

export interface HumanizedFrameField {
  key: string
  value: string
}

export interface HumanizedFrameBody {
  tag: string | null
  summary: string | null
  fields: HumanizedFrameField[]
  raw: string
}

const KNOWN_TAGS = new Set([
  'fact',
  'decision',
  'goal',
  'plan',
  'constraint',
  'finding',
  'state',
  'task',
  'note',
  'pointer',
  'frame',
  'hypothesis',
  'rule',
  'context',
  'ledger',
  'summary',
])

export function humanizeFrameBody(body: string): HumanizedFrameBody {
  const raw = body.trim()
  if (raw.startsWith('"')) {
    const parsed = parseSexpr(raw)
    const first = parsed[0]
    if (parsed.length === 1 && first?.kind === 'string') {
      return {
        tag: null,
        summary: first.value,
        fields: [],
        raw,
      }
    }
  }
  if (!raw.startsWith('(')) {
    return {
      tag: null,
      summary: raw,
      fields: [],
      raw,
    }
  }

  const parsed = parseSexpr(raw)
  const first = parsed[0]
  if (!first || first.kind !== 'list' || first.items.length === 0) {
    return {
      tag: null,
      summary: raw,
      fields: [],
      raw,
    }
  }

  const head = first.items[0]
  let tag: string | null = null
  let rest = first.items

  if (head?.kind === 'atom' && !head.value.startsWith(':') && /^[a-zA-Z_-][a-zA-Z0-9_:-]*$/.test(head.value)) {
    if (KNOWN_TAGS.has(head.value.toLowerCase()) || first.items.length > 1) {
      tag = head.value
      rest = first.items.slice(1)
    }
  }

  const summaryParts: string[] = []
  const fields: HumanizedFrameField[] = []

  for (let i = 0; i < rest.length; i += 1) {
    const item = rest[i]!
    if (item.kind === 'atom' && item.value.startsWith(':') && i + 1 < rest.length) {
      fields.push({
        key: item.value.slice(1),
        value: formatNodeValue(rest[i + 1]!),
      })
      i += 1
      continue
    }
    if (item.kind === 'list' && item.items.length >= 2 && item.items[0]!.kind === 'atom') {
      const key = item.items[0]!.value.replace(/^:/, '')
      const val = item.items.slice(1).map(formatNodeValue).join(' ')
      fields.push({ key, value: val })
      continue
    }
    summaryParts.push(formatNodeValue(item))
  }

  const summary =
    summaryParts.length > 0
      ? summaryParts.join(' — ')
      : fields.length === 0
        ? raw
        : null

  return {
    tag,
    summary,
    fields,
    raw,
  }
}

function escapeSexprString(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')}"`
}

export function renderSexprInline(node: SexprNode): string {
  if (node.kind === 'atom') return node.value
  if (node.kind === 'string') return escapeSexprString(node.value)
  return `(${node.items.map(renderSexprInline).join(' ')})`
}

function containsList(nodes: SexprNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === 'list') return true
  }
  return false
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

function formatSexprNode(node: SexprNode, indent: number): string {
  if (node.kind === 'atom') return node.value
  if (node.kind === 'string') return escapeSexprString(node.value)
  if (node.items.length === 0) return '()'

  const head = node.items[0]?.kind === 'atom' ? node.items[0].value : ''
  const forceBreak = STRUCTURAL_HEADS.has(head)
  const hasNestedList = containsList(node.items.slice(1))

  if (!forceBreak && !hasNestedList) {
    const inline = renderSexprInline(node)
    if (inline.length <= 88) {
      return inline
    }
  }

  const pad = ' '.repeat(indent + 2)
  if (head) {
    const rest = node.items.slice(1)
    if (rest.length === 0) return `(${head})`
    const lines = rest.map((child) => `${pad}${formatSexprNode(child, indent + 2)}`)
    return `(${head}\n${lines.join('\n')})`
  }
  const lines = node.items.map((child) => `${pad}${formatSexprNode(child, indent + 2)}`)
  return `(\n${lines.join('\n')})`
}

export function summarizeSexprList(node: Extract<SexprNode, { kind: 'list' }>): string {
  if (node.items.length === 0) return ''
  const head = node.items[0]?.kind === 'atom' ? node.items[0].value : ''
  const rest = head ? node.items.slice(1) : node.items

  let idToken = ''
  let kindToken = ''
  for (const child of rest) {
    if (child.kind !== 'list' || child.items.length < 2 || child.items[0]?.kind !== 'atom') {
      continue
    }
    const key = child.items[0].value
    const valNode = child.items[1]!
    const valText = valNode.kind === 'atom' || valNode.kind === 'string' ? valNode.value : ''
    if (!idToken && (key === 'id' || key === 'ref' || key === 'subject')) {
      idToken = valText
    } else if (!kindToken && (key === 'kind' || key === 'relation' || key === 'tag')) {
      kindToken = valText
    }
  }

  const parts: string[] = []
  if (idToken) parts.push(idToken)
  if (kindToken) parts.push(kindToken)
  parts.push(`${rest.length} 项`)
  return parts.join(' · ')
}

export function prettyPrintSexpr(input: string): string {
  const parsed = parseSexpr(input)
  if (parsed.length === 0) return input
  return parsed.map((node) => formatSexprNode(node, 0)).join('\n')
}

export interface HighlightToken {
  kind: 'paren' | 'head' | 'ref' | 'num' | 'str' | 'plain'
  text: string
}

export function tokenizeSexprForHighlight(text: string): HighlightToken[] {
  const tokens: HighlightToken[] = []
  let i = 0
  const len = text.length
  let afterOpenParen = false

  while (i < len) {
    const ch = text[i]!
    if (ch === '(' || ch === ')') {
      tokens.push({ kind: 'paren', text: ch })
      afterOpenParen = ch === '('
      i += 1
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      let start = i
      while (i < len && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) {
        i += 1
      }
      tokens.push({ kind: 'plain', text: text.slice(start, i) })
      continue
    }
    if (ch === '"') {
      let start = i
      i += 1
      while (i < len) {
        if (text[i] === '\\' && i + 1 < len) {
          i += 2
          continue
        }
        if (text[i] === '"') {
          i += 1
          break
        }
        i += 1
      }
      afterOpenParen = false
      tokens.push({ kind: 'str', text: text.slice(start, i) })
      continue
    }
    let start = i
    while (
      i < len &&
      text[i] !== '(' &&
      text[i] !== ')' &&
      text[i] !== '"' &&
      text[i] !== ' ' &&
      text[i] !== '\t' &&
      text[i] !== '\n' &&
      text[i] !== '\r'
    ) {
      i += 1
    }
    const word = text.slice(start, i)
    let kind: HighlightToken['kind'] = 'plain'
    if (afterOpenParen) {
      kind = 'head'
    } else if (/^@[eE]\d+$/.test(word) || /^f-\d+$/.test(word) || /^obs-\d+$/.test(word)) {
      kind = 'ref'
    } else if (/^-?\d+(\.\d+)?$/.test(word)) {
      kind = 'num'
    }
    afterOpenParen = false
    tokens.push({ kind, text: word })
  }
  return tokens
}

export interface ParsedContextKV {
  key: string
  value: string
}

export interface ParsedInboxEvent {
  ref: string
  turn: string | null
  kind: string | null
  status: string | null
  body: string | null
  extra: ParsedContextKV[]
}

export interface ParsedMindFrame {
  id: string
  rev: string | null
  protected: boolean
  retiring: boolean
  sources: string[]
  body: string
}

export interface ParsedMindRelation {
  subject: string
  relation: string
  object: string
}

export interface ParsedCheckpoint {
  id: string
  version: string | null
}

export interface ParsedProjectedContext {
  meta: ParsedContextKV[]
  maintenance: ParsedContextKV[] | null
  inbox: ParsedInboxEvent[]
  mind: {
    frames: ParsedMindFrame[]
    relations: ParsedMindRelation[]
    checkpoints: ParsedCheckpoint[]
  }
  recallHint: ParsedContextKV[] | null
  extras: Array<{ name: string; raw: string }>
}

function readKVFields(nodes: SexprNode[]): ParsedContextKV[] {
  const out: ParsedContextKV[] = []
  for (const node of nodes) {
    if (node.kind === 'list' && node.items.length >= 2 && node.items[0]!.kind === 'atom') {
      const key = node.items[0]!.value
      const val = node.items.slice(1).map(formatNodeValue).join(' ')
      out.push({ key, value: val })
    } else if (node.kind === 'atom') {
      out.push({ key: node.value, value: 'true' })
    }
  }
  return out
}

export function parseProjectedContext(renderedSexpr: string): ParsedProjectedContext {
  const result: ParsedProjectedContext = {
    meta: [],
    maintenance: null,
    inbox: [],
    mind: { frames: [], relations: [], checkpoints: [] },
    recallHint: null,
    extras: [],
  }

  const parsed = parseSexpr(renderedSexpr)
  const root = parsed[0]
  if (!root || root.kind !== 'list' || root.items[0]?.kind !== 'atom' || root.items[0].value !== 'context') {
    if (renderedSexpr.trim().length > 0) {
      result.extras.push({ name: 'context', raw: renderedSexpr })
    }
    return result
  }

  for (const section of root.items.slice(1)) {
    if (section.kind !== 'list' || section.items.length === 0 || section.items[0]!.kind !== 'atom') {
      continue
    }
    const name = section.items[0]!.value
    const tail = section.items.slice(1)

    if (name === 'meta') {
      result.meta = readKVFields(tail)
      continue
    }

    if (name === 'maintenance') {
      result.maintenance = readKVFields(tail)
      continue
    }

    if (name === 'recall-hint') {
      result.recallHint = readKVFields(tail)
      continue
    }

    if (name === 'inbox') {
      for (const item of tail) {
        if (item.kind !== 'list' || item.items[0]?.kind !== 'atom' || item.items[0].value !== 'event') {
          continue
        }
        const ev: ParsedInboxEvent = {
          ref: '',
          turn: null,
          kind: null,
          status: null,
          body: null,
          extra: [],
        }
        for (const field of item.items.slice(1)) {
          if (field.kind !== 'list' || field.items.length < 2 || field.items[0]!.kind !== 'atom') {
            continue
          }
          const k = field.items[0]!.value
          const v = field.items.slice(1).map(formatNodeValue).join(' ')
          if (k === 'ref') ev.ref = v
          else if (k === 'turn') ev.turn = v
          else if (k === 'kind') ev.kind = v
          else if (k === 'status') ev.status = v
          else if (k === 'body') ev.body = v
          else ev.extra.push({ key: k, value: v })
        }
        result.inbox.push(ev)
      }
      continue
    }

    if (name === 'mind') {
      const protectedIds = new Set<string>()
      for (const sub of tail) {
        if (sub.kind !== 'list' || sub.items[0]?.kind !== 'atom') continue
        const subName = sub.items[0]!.value
        if (subName === 'protected') {
          for (const item of sub.items.slice(1)) {
            const id = formatNodeValue(item)
            if (id) protectedIds.add(id)
          }
          continue
        }
        if (subName === 'frames') {
          for (const frameNode of sub.items.slice(1)) {
            if (frameNode.kind !== 'list' || frameNode.items[0]?.kind !== 'atom' || frameNode.items[0].value !== 'frame') {
              continue
            }
            const frame: ParsedMindFrame = {
              id: '',
              rev: null,
              protected: false,
              retiring: false,
              sources: [],
              body: '',
            }
            for (const f of frameNode.items.slice(1)) {
              if (f.kind === 'atom') {
                if (f.value === 'protected') frame.protected = true
                else if (f.value === 'retiring') frame.retiring = true
                continue
              }
              if (f.kind !== 'list' || f.items.length < 1 || f.items[0]!.kind !== 'atom') continue
              const fk = f.items[0]!.value
              if (fk === 'id') frame.id = f.items.slice(1).map(formatNodeValue).join(' ')
              else if (fk === 'rev') frame.rev = f.items.slice(1).map(formatNodeValue).join(' ')
              else if (fk === 'protected') frame.protected = f.items[1]?.kind === 'atom' ? f.items[1].value !== 'false' : true
              else if (fk === 'retiring') frame.retiring = f.items[1]?.kind === 'atom' ? f.items[1].value !== 'false' : true
              else if (fk === 'sources') {
                frame.sources = f.items.slice(1).map(formatNodeValue).filter((s) => s.length > 0)
              } else if (fk === 'body') {
                frame.body =
                  f.items.length === 2
                    ? renderSexprInline(f.items[1]!)
                    : f.items.slice(1).map(renderSexprInline).join(' ')
              }
            }
            result.mind.frames.push(frame)
          }
        } else if (subName === 'relations') {
          for (const relNode of sub.items.slice(1)) {
            if (relNode.kind === 'list' && relNode.items.length >= 4 && relNode.items[0]?.kind === 'atom' && relNode.items[0].value === 'relation') {
              result.mind.relations.push({
                subject: formatNodeValue(relNode.items[1]!),
                relation: formatNodeValue(relNode.items[2]!),
                object: formatNodeValue(relNode.items[3]!),
              })
            }
          }
        } else if (subName === 'checkpoints') {
          for (const cpNode of sub.items.slice(1)) {
            if (cpNode.kind === 'list' && cpNode.items[0]?.kind === 'atom' && cpNode.items[0].value === 'checkpoint') {
              let id = ''
              let version: string | null = null
              for (const cf of cpNode.items.slice(1)) {
                if (cf.kind === 'list' && cf.items.length >= 2 && cf.items[0]?.kind === 'atom') {
                  if (cf.items[0].value === 'id') id = formatNodeValue(cf.items[1]!)
                  else if (cf.items[0].value === 'created-version' || cf.items[0].value === 'version') {
                    version = formatNodeValue(cf.items[1]!)
                  }
                }
              }
              if (id) result.mind.checkpoints.push({ id, version })
            }
          }
        }
      }
      for (const frame of result.mind.frames) {
        if (protectedIds.has(frame.id)) {
          frame.protected = true
        }
      }
      continue
    }

    result.extras.push({ name, raw: formatSexprNode(section, 0) })
  }

  return result
}
