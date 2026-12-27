import type { ChatSnapshot, ToolChatData, ToolResultNode } from '@deepseek-ai/dsh-client-ui-chat/client'

/** Settled tools with their owning turns, plus seq boundaries for older logs. */
export interface NormalizedConversationSnapshot {
  readonly nodes: readonly unknown[]
  readonly placements?: ReadonlyMap<number, { turn: number; live: boolean }>
  readonly turnEnds: ReadonlyMap<number, number>
  readonly partial: { readonly turn?: number } | null
  readonly runningCalls: readonly { readonly turn?: number }[]
}

/** Structural view-source guard: a store with a callable `get`. */
function viewStore(value: unknown): { get(name: string): unknown } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const store = value as { get?: unknown }
  return typeof store.get === 'function' ? (store as { get(name: string): unknown }) : undefined
}

/** Structural guard for the 0.1.2 ChatSnapshot.legacy slice. */
function legacySlice(value: unknown): NormalizedConversationSnapshot | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (!Array.isArray(record.nodes)
    || !(record.turnEnds instanceof Map)
    || !(record.partial === null || typeof record.partial === 'object')
    || !Array.isArray(record.runningCalls)) return undefined
  return {
    nodes: record.nodes,
    turnEnds: record.turnEnds,
    partial: record.partial as NormalizedConversationSnapshot['partial'],
    runningCalls: record.runningCalls as NormalizedConversationSnapshot['runningCalls'],
  }
}

/**
 * 0.4 publishes Chat rows through a keyed store. Its values include hidden
 * rows and are unordered. A root owns its nested dispatches, so only collect
 * the settled roots here and let session-changes recurse once per root.
 */
function chatSlice(chat: ChatSnapshot): NormalizedConversationSnapshot | undefined {
  if (typeof chat.nodes?.values !== 'function' || !chat.timeline?.turns) return undefined
  const nodes: ToolResultNode[] = []
  const placements = new Map<number, { turn: number; live: boolean }>()
  const turnEnds = new Map<number, number>()
  let partial: NormalizedConversationSnapshot['partial'] = null
  for (const [turn, location] of chat.timeline.turns) {
    if (location.end) turnEnds.set(turn, location.end.seq)
    if (location.status === 'open') partial = { turn }
  }
  for (const row of chat.nodes.values()) {
    if (row.kind !== 'tool-call') continue
    const root = (row.data as ToolChatData).root
    if (!('kind' in root) || root.kind !== 'tool-result') continue
    nodes.push(root)
    if (row.location.kind === 'step' || row.location.kind === 'turn') {
      const { turn, status } = row.location.turn
      if (status !== 'unknown') placements.set(root.seq, { turn, live: status === 'open' })
    }
  }
  nodes.sort((a, b) => a.seq - b.seq)
  return { nodes, placements, turnEnds, partial, runningCalls: [] }
}

// DSH publishes a fresh outer snapshot with stable live view readers. Keying
// this cache by the reader itself would keep the first window forever.
const normalized = new WeakMap<object, NormalizedConversationSnapshot>()

/** Read the current Chat projection or an older snapshot's compatibility slice. */
export function normalizeSnapshot(snapshot: unknown): NormalizedConversationSnapshot | undefined {
  if (typeof snapshot !== 'object' || snapshot === null) return undefined
  const hit = normalized.get(snapshot)
  if (hit) return hit
  const direct = legacySlice(snapshot)
  if (direct !== undefined) return direct
  const store = viewStore((snapshot as Record<string, unknown>).views)
  const chat = store?.get('chat') as (ChatSnapshot & { legacy?: unknown }) | undefined
  if (typeof chat !== 'object' || chat === null) return undefined
  const slice = chatSlice(chat) ?? legacySlice(chat.legacy)
  if (slice) normalized.set(snapshot, slice)
  return slice
}
