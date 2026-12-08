import { useEffect, useState, useSyncExternalStore } from 'react'
import type {
  ActiveObservationPageDto,
  ActiveObservationSummaryDto,
  ContextPreviewResponse,
  MemoryStateResponse,
  RecallPageDto,
  RecallQueryParams,
} from './types'

export interface MemorySessionSnapshot {
  sessionId: string
  state: MemoryStateResponse | null
  loading: boolean
  savingLimit: boolean
  error: string | null
  observations: ActiveObservationSummaryDto[]
  hasMoreObservations: boolean
  nextBeforeSeq: number | null
  loadingMoreObservations: boolean
  sseState: 'idle' | 'connected' | 'reconnecting'
}

function mergeObservationsDesc(
  existing: ActiveObservationSummaryDto[],
  incoming: ActiveObservationSummaryDto[],
): ActiveObservationSummaryDto[] {
  const bySeq = new Map<number, ActiveObservationSummaryDto>()
  for (const item of existing) {
    bySeq.set(item.seq, item)
  }
  for (const item of incoming) {
    bySeq.set(item.seq, item)
  }
  return Array.from(bySeq.values()).sort((a, b) => b.seq - a.seq)
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  if (!response.ok) {
    const errMsg =
      typeof parsed === 'object' &&
      parsed !== null &&
      'error' in parsed &&
      typeof (parsed as { error?: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : `HTTP ${response.status}`
    throw new Error(errMsg)
  }
  return parsed as T
}

export class MemorySessionStore {
  private readonly sessionId: string
  private readonly listeners = new Set<() => void>()
  private snapshot: MemorySessionSnapshot
  private eventSource: EventSource | null = null
  private inFlightFetch: Promise<void> | null = null
  private queuedRefresh = false
  private epoch = 0
  private lastMutationEpoch = 0
  private sawSseOpen = false

  constructor(sessionId: string) {
    this.sessionId = sessionId
    this.snapshot = {
      sessionId,
      state: null,
      loading: false,
      savingLimit: false,
      error: null,
      observations: [],
      hasMoreObservations: false,
      nextBeforeSeq: null,
      loadingMoreObservations: false,
      sseState: 'idle',
    }
  }

  getSnapshot = (): MemorySessionSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    const wasEmpty = this.listeners.size === 0
    this.listeners.add(listener)
    if (wasEmpty) {
      this.openEventSource()
      void this.refresh()
    }
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) {
        this.closeEventSource()
      }
    }
  }

  private update(patch: Partial<MemorySessionSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) {
      listener()
    }
  }

  private applyStatePayload(payload: MemoryStateResponse, preserveOlderObs: boolean): void {
    const firstPage = payload.activeObservations
    const existingExtra = preserveOlderObs ? this.snapshot.observations : []
    const observations = mergeObservationsDesc(existingExtra, firstPage.items)
    const oldestSeq =
      observations.length > 0 ? observations[observations.length - 1]!.seq : null

    this.update({
      state: payload,
      loading: false,
      error: null,
      observations: preserveOlderObs
        ? observations
        : firstPage.items,
      hasMoreObservations: preserveOlderObs
        ? this.snapshot.hasMoreObservations || firstPage.hasMore
        : firstPage.hasMore,
      nextBeforeSeq: preserveOlderObs
        ? oldestSeq ?? firstPage.nextBeforeSeq ?? null
        : firstPage.nextBeforeSeq ?? null,
    })
  }

  private openEventSource(): void {
    if (this.eventSource || typeof EventSource === 'undefined') {
      return
    }
    const url = `/api/morphize/events?sessionId=${encodeURIComponent(this.sessionId)}`
    const es = new EventSource(url, { withCredentials: true })
    this.eventSource = es

    es.onopen = () => {
      const isReconnect = this.sawSseOpen
      this.sawSseOpen = true
      this.update({ sseState: 'connected' })
      if (isReconnect) {
        void this.refresh()
      }
    }

    es.addEventListener('morphize-change', () => {
      void this.refresh()
    })

    es.onerror = () => {
      if (this.eventSource === es) {
        this.update({ sseState: 'reconnecting' })
      }
    }
  }

  private closeEventSource(): void {
    if (this.eventSource) {
      this.eventSource.close()
      this.eventSource = null
    }
    this.sawSseOpen = false
    if (this.snapshot.sseState !== 'idle') {
      this.snapshot = { ...this.snapshot, sseState: 'idle' }
    }
  }

  refresh = async (): Promise<void> => {
    if (this.inFlightFetch) {
      this.queuedRefresh = true
      return this.inFlightFetch
    }

    const requestEpoch = ++this.epoch
    if (!this.snapshot.state) {
      this.update({ loading: true, error: null })
    }

    const run = async () => {
      try {
        const payload = await fetchJson<MemoryStateResponse>(
          `/api/morphize/state?sessionId=${encodeURIComponent(this.sessionId)}`,
        )
        // Do not let a pre-mutation read overwrite a newer confirmed mutation receipt.
        if (requestEpoch < this.lastMutationEpoch) {
          return
        }
        const preserveExtra =
          this.snapshot.observations.length > payload.activeObservations.items.length
        this.applyStatePayload(payload, preserveExtra)
      } catch (err) {
        if (requestEpoch >= this.lastMutationEpoch) {
          this.update({
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      } finally {
        this.inFlightFetch = null
        if (this.queuedRefresh && this.listeners.size > 0) {
          this.queuedRefresh = false
          void this.refresh()
        } else {
          this.queuedRefresh = false
        }
      }
    }

    this.inFlightFetch = run()
    return this.inFlightFetch
  }

  setHardLimit = async (hardTokenLimit: number | null): Promise<boolean> => {
    this.update({ savingLimit: true, error: null })
    const mutationEpoch = ++this.epoch
    this.lastMutationEpoch = mutationEpoch
    try {
      const payload = await fetchJson<MemoryStateResponse>('/api/morphize/limit', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: this.sessionId,
          hardTokenLimit,
        }),
      })
      const preserveExtra =
        this.snapshot.observations.length > payload.activeObservations.items.length
      this.update({ savingLimit: false })
      this.applyStatePayload(payload, preserveExtra)
      return true
    } catch (err) {
      this.update({
        savingLimit: false,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  }

  loadOlderObservations = async (): Promise<void> => {
    const { loadingMoreObservations, hasMoreObservations, nextBeforeSeq } = this.snapshot
    if (loadingMoreObservations || !hasMoreObservations || nextBeforeSeq === null) {
      return
    }
    this.update({ loadingMoreObservations: true, error: null })
    try {
      const page = await fetchJson<ActiveObservationPageDto>(
        `/api/morphize/observations?sessionId=${encodeURIComponent(this.sessionId)}&beforeSeq=${nextBeforeSeq}&limit=30`,
      )
      const merged = mergeObservationsDesc(this.snapshot.observations, page.items)
      this.update({
        observations: merged,
        hasMoreObservations: page.hasMore,
        nextBeforeSeq: page.nextBeforeSeq ?? null,
        loadingMoreObservations: false,
      })
    } catch (err) {
      this.update({
        loadingMoreObservations: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  recall = async (params: RecallQueryParams): Promise<RecallPageDto> => {
    const search = new URLSearchParams({
      sessionId: this.sessionId,
      mode: params.mode,
    })
    if (params.query !== undefined && params.query.length > 0) {
      search.set('query', params.query)
    }
    if (params.ids && params.ids.length > 0) {
      search.set('ids', params.ids.join(','))
    }
    if (params.fromSeq !== undefined) {
      search.set('fromSeq', String(params.fromSeq))
    }
    if (params.toSeq !== undefined) {
      search.set('toSeq', String(params.toSeq))
    }
    if (params.limit !== undefined) {
      search.set('limit', String(params.limit))
    }
    if (params.cursor) {
      search.set('cursor', params.cursor)
    }
    if (params.includeResident) {
      search.set('includeResident', 'true')
    }
    return fetchJson<RecallPageDto>(`/api/morphize/recall?${search.toString()}`)
  }

  fetchContextPreview = async (): Promise<ContextPreviewResponse> => {
    return fetchJson<ContextPreviewResponse>(
      `/api/morphize/context?sessionId=${encodeURIComponent(this.sessionId)}`,
    )
  }
}

const storesBySession = new Map<string, MemorySessionStore>()

export function getMemorySessionStore(sessionId: string): MemorySessionStore {
  let store = storesBySession.get(sessionId)
  if (!store) {
    store = new MemorySessionStore(sessionId)
    storesBySession.set(sessionId, store)
  }
  return store
}

const EMPTY_SNAPSHOT: MemorySessionSnapshot = {
  sessionId: '',
  state: null,
  loading: false,
  savingLimit: false,
  error: null,
  observations: [],
  hasMoreObservations: false,
  nextBeforeSeq: null,
  loadingMoreObservations: false,
  sseState: 'idle',
}

export function useMorphizeSession(
  sessionId: string | undefined,
  active = true,
): {
  snapshot: MemorySessionSnapshot
  store: MemorySessionStore | null
} {
  const [store, setStore] = useState<MemorySessionStore | null>(() =>
    sessionId && active ? getMemorySessionStore(sessionId) : null,
  )

  useEffect(() => {
    setStore(sessionId && active ? getMemorySessionStore(sessionId) : null)
  }, [sessionId, active])

  const snapshot = useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getSnapshot : getEmptySnapshot,
  )

  return { snapshot, store }
}

function noopSubscribe(): () => void {
  return () => {}
}

function getEmptySnapshot(): MemorySessionSnapshot {
  return EMPTY_SNAPSHOT
}
