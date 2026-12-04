/**
 * Line pairing and hunk building shared by every comparison this plugin draws.
 *
 * The sidebar review tab and the chat hover preview both render dsh's own native
 * FileDiff markup, so pairing, numbering, hunk trimming and counting live here
 * once. Counts come from the same pairing the viewer draws with, which is what
 * keeps a "+N" badge from ever disagreeing with the lines on screen.
 *
 * Recorded changes arrive as full before/after snapshots, while dsh's own diff
 * service delivers pre-trimmed hunks. {@link toNativeHunks} bridges the two by
 * trimming context the same way, so a one-line edit in a long file renders as one
 * small hunk instead of the whole file.
 */

import { diffArrays } from 'diff'
import type { HunkAnchor, ProducedFileDiff } from '../change-types.ts'
import { diffContentLines } from './diff-text.ts'

/** How one drawn line relates to the two sides of the comparison. */
export type DiffLineKind = 'context' | 'del' | 'add'

/** One line of a comparison, already numbered against both sides. */
export interface DiffLine {
  readonly kind: DiffLineKind
  readonly oldNumber: number | null
  readonly newNumber: number | null
  readonly text: string
}

/** Added and removed line totals. */
export interface DiffStats {
  readonly added: number
  readonly removed: number
}

/** Optional native note shown above a comparison. */
export type DiffNote = 'created' | 'deleted' | 'unchanged' | undefined

/**
 * One comparison in the shape dsh's own FileDiff renders: a header coordinate
 * pair plus `+`/`-`/` ` prefixed lines.
 */
export interface NativeDiffHunk {
  readonly oldStart: number
  readonly oldLines: number
  readonly newStart: number
  readonly newLines: number
  readonly lines: readonly string[]
}

/** Whether a comparison touches only one side, which forces the unified view. */
export function isOneSided(hunks: readonly NativeDiffHunk[]): boolean {
  const adds = hunks.some(hunk => hunk.lines.some(line => line.startsWith('+')))
  const dels = hunks.some(hunk => hunk.lines.some(line => line.startsWith('-')))
  return adds !== dels
}

/** One run of lines `diffArrays` reported as added, removed or unchanged. */
interface LineChange {
  readonly value: readonly string[]
  readonly added?: boolean | undefined
  readonly removed?: boolean | undefined
}

/**
 * The line pairing of one hunk, computed once per hunk object.
 *
 * `diffArrays` is a full Myers diff over both sides, and every surface asks for
 * the same pairing several times per render (counts, numbering, hunk building),
 * so the result is memoized on the hunk itself. Hunks are immutable value
 * objects — every producer spreads into a fresh one — which is what makes the
 * object identity a safe key; a caller that mutated a hunk in place would read a
 * stale pairing.
 */
const pairingCache = new WeakMap<ProducedFileDiff, readonly LineChange[]>()

/** The pairing of one hunk, from the cache when it was already computed. */
function pairingOf(diff: ProducedFileDiff): readonly LineChange[] {
  const hit = pairingCache.get(diff)
  if (hit !== undefined) return hit
  const oldLines = diff.oldText === null ? [] : diffContentLines(diff.oldText)
  const newLines = diffContentLines(diff.newText)
  const computed = diffArrays(oldLines, newLines) as readonly LineChange[]
  pairingCache.set(diff, computed)
  return computed
}

/** Added/removed totals of one hunk, memoized on the hunk object. */
const statsCache = new WeakMap<ProducedFileDiff, DiffStats>()

function statsOf(diff: ProducedFileDiff): DiffStats {
  const hit = statsCache.get(diff)
  if (hit !== undefined) return hit
  let added = 0
  let removed = 0
  for (const change of pairingOf(diff)) {
    if (change.added === true) added += change.value.length
    else if (change.removed === true) removed += change.value.length
  }
  const stats: DiffStats = { added, removed }
  statsCache.set(diff, stats)
  return stats
}

/**
 * Pair one recorded before/after snapshot into numbered lines.
 *
 * `anchor` overrides where the pairing starts. The wire hunks the conversation
 * snapshot carries are context fragments with no line numbers at all, so without
 * an anchor their numbering can only start at 1 — a per-hunk counter, not the
 * file's lines. The Host knows each mutation's real coordinates (see
 * {@link HunkAnchor}) and this is where they enter the drawing.
 */
export function pairLines(diff: ProducedFileDiff, anchor?: HunkAnchor | undefined): DiffLine[] {
  const changes = pairingOf(diff)
  const lines: DiffLine[] = []
  let oldNumber = anchor?.oldStart ?? diff.oldStart ?? 1
  let newNumber = anchor?.newStart ?? diff.newStart ?? 1

  for (const change of changes) {
    if (change.removed) {
      for (const text of change.value) {
        lines.push({ kind: 'del', oldNumber, newNumber: null, text })
        oldNumber += 1
      }
    } else if (change.added) {
      for (const text of change.value) {
        lines.push({ kind: 'add', oldNumber: null, newNumber, text })
        newNumber += 1
      }
    } else {
      for (const text of change.value) {
        lines.push({ kind: 'context', oldNumber, newNumber, text })
        oldNumber += 1
        newNumber += 1
      }
    }
  }
  return lines
}

/**
 * Count added and removed lines using the viewer's exact line-diff algorithm.
 *
 * The counts ride the same per-hunk memo the pairing uses, so a re-render costs
 * a map lookup per hunk instead of a fresh Myers diff.
 */
export function summarizeDiffs(diffs: readonly ProducedFileDiff[]): DiffStats {
  let added = 0
  let removed = 0
  for (const diff of diffs) {
    const stats = statsOf(diff)
    added += stats.added
    removed += stats.removed
  }
  return { added, removed }
}

/**
 * Derive the comparison note from the recorded change rather than hunk count alone.
 *
 * The creation note comes from the explicit `created` flag, never from
 * `oldText === null`. Null old text means the prior content is unavailable, and
 * that is also what `mutation-call.ts` synthesizes when a result carries no
 * `meta.diffs` for a `write` overwrite, a `str_replace_editor insert` or an
 * `edit` with an empty `old_string` — all edits to files that already existed.
 * Inferring creation from null labeled those "created in this turn".
 *
 * Creation is a FILE-level fact, so ANY authoritative creation record for the
 * path carries it. `diffs` holds one file's hunks in settlement order, and a
 * file created and then edited in the same turn keeps its creation hunk
 * alongside the later ordinary ones; requiring `every` hunk to be flagged lost
 * the note precisely there. Only the explicitly flagged hunks count, so a
 * file whose prior content is merely unknown stays unlabeled.
 */
export function diffNote(
  diffs: readonly ProducedFileDiff[],
  hunks: readonly NativeDiffHunk[],
  deleted = false,
): DiffNote {
  if (deleted) return 'deleted'
  if (diffs.some(diff => diff.created === true)) return 'created'
  return hunks.length === 0 ? 'unchanged' : undefined
}

/**
 * The message a comparison with nothing to draw shows. A file removed by a
 * command has no content left, which is a different fact from a change whose
 * two sides could not be reconstructed — so it keeps its own explanation
 * instead of the generic one.
 * @param deleted - whether the change removed the file.
 * @param deletedHint - copy for a command-deleted file.
 * @param missing - copy for a change that cannot be reconstructed.
 * @returns the copy to show.
 */
export function missingMessage(deleted: boolean, deletedHint: string, missing: string): string {
  return deleted ? deletedHint : missing
}

/** The half-open line range one hunk keeps, after context trimming. */
interface Range {
  readonly start: number
  readonly end: number
}

/**
 * Keep each run of changed lines plus `contextLines` of surrounding context,
 * merging ranges whose context would overlap.
 * @param lines - the paired lines of one comparison.
 * @param contextLines - unchanged lines to keep on each side of a change.
 * @returns the ranges to render, in order.
 */
function contextRanges(lines: readonly DiffLine[], contextLines: number): Range[] {
  const ranges: Range[] = []
  let cursor = 0
  while (cursor < lines.length) {
    if (lines[cursor]?.kind === 'context') { cursor += 1; continue }
    // One block is a maximal run of changed lines.
    const blockStart = cursor
    while (cursor < lines.length && lines[cursor]?.kind !== 'context') cursor += 1
    const range: Range = {
      start: Math.max(0, blockStart - contextLines),
      end: Math.min(lines.length, cursor + contextLines),
    }
    const previous = ranges[ranges.length - 1]
    // Overlapping or touching ranges render as one hunk, as native's do.
    if (previous !== undefined && range.start <= previous.end) {
      ranges[ranges.length - 1] = { start: previous.start, end: Math.max(previous.end, range.end) }
    } else {
      ranges.push(range)
    }
  }
  return ranges
}

/** The line number a range starts at, or the number after the last consumed one. */
function startOf(
  lines: readonly DiffLine[],
  range: Range,
  side: 'oldNumber' | 'newNumber',
  fallback: number,
): number {
  for (let index = range.start; index < range.end; index += 1) {
    const value = lines[index]?.[side]
    if (value !== null && value !== undefined) return value
  }
  for (let index = range.start - 1; index >= 0; index -= 1) {
    const value = lines[index]?.[side]
    if (value !== null && value !== undefined) return value + 1
  }
  return fallback
}

/** Convert one paired comparison into the hunks dsh's FileDiff renders. */
function comparisonToHunks(
  diff: ProducedFileDiff,
  contextLines: number,
  anchor?: HunkAnchor | undefined,
): NativeDiffHunk[] {
  const lines = pairLines(diff, anchor)
  return contextRanges(lines, contextLines).map((range) => {
    const kept = lines.slice(range.start, range.end)
    return {
      oldStart: startOf(lines, range, 'oldNumber', anchor?.oldStart ?? diff.oldStart ?? 1),
      oldLines: kept.filter(line => line.oldNumber !== null).length,
      newStart: startOf(lines, range, 'newNumber', anchor?.newStart ?? diff.newStart ?? 1),
      newLines: kept.filter(line => line.newNumber !== null).length,
      // Native derives line text by dropping the leading sign character.
      lines: kept.map((line) => {
        const sign = line.kind === 'del' ? '-' : line.kind === 'add' ? '+' : ' '
        return `${sign}${line.text}`
      }),
    }
  })
}

/** Recorded coordinates by the call that applied them. */
export type HunkAnchorLookup = ReadonlyMap<string, readonly HunkAnchor[]>

/**
 * Pair every hunk with the coordinates recorded for its call.
 *
 * A call's fragments are consecutive in `diffs` and were produced by the same
 * patch the anchors come from, so they map positionally. That mapping is only
 * trustworthy when the two counts agree: a mismatch means the anchor list
 * describes a different patch, and using it anyway would shift every number in
 * the file instead of merely leaving them hunk-local. Such a call is refused
 * outright rather than partially applied.
 * @param diffs - the file's hunks, in settlement order.
 * @param lookup - recorded coordinates by call id, or undefined when none loaded.
 * @returns one optional anchor per hunk, aligned with `diffs`.
 */
function anchorPlan(
  diffs: readonly ProducedFileDiff[],
  lookup: HunkAnchorLookup | undefined,
): (HunkAnchor | undefined)[] {
  if (lookup === undefined || lookup.size === 0) return diffs.map(() => undefined)
  const totals = new Map<string, number>()
  for (const diff of diffs) {
    if (diff.callId === undefined) continue
    totals.set(diff.callId, (totals.get(diff.callId) ?? 0) + 1)
  }
  const seen = new Map<string, number>()
  return diffs.map((diff) => {
    const callId = diff.callId
    if (callId === undefined) return undefined
    const list = lookup.get(callId)
    if (list === undefined || list.length !== totals.get(callId)) return undefined
    const at = seen.get(callId) ?? 0
    seen.set(callId, at + 1)
    return list[at]
  })
}

/**
 * Convert recorded comparisons into dsh's served hunk shape.
 * @param diffs - the recorded before/after snapshots for one file.
 * @param contextLines - unchanged lines kept on each side of a change.
 * @param anchors - recorded absolute coordinates by call id, when known.
 * @returns the hunks to render, in order.
 */
export function toNativeHunks(
  diffs: readonly ProducedFileDiff[],
  contextLines = 3,
  anchors?: HunkAnchorLookup | undefined,
): NativeDiffHunk[] {
  const plan = anchorPlan(diffs, anchors)
  return diffs.flatMap((diff, at) => comparisonToHunks(diff, contextLines, plan[at]))
}

/**
 * Whether two hunk lists describe the same change set.
 *
 * Every producer rebuilds these arrays on each conversation snapshot — the tab
 * re-derives a session per event, and the re-stamping in `appendMutation`
 * spreads each hunk into a fresh object — so object identity does not survive a
 * render even when nothing about the change moved. Comparing the fields
 * {@link toNativeHunks} actually reads is what lets a memoized comparison keep
 * its identity (and skip re-highlighting) across a streaming turn.
 *
 * `mutation` and `seq` are deliberately ignored: they order settlements, and the
 * hunks drawn for a file do not depend on them.
 * @param previous - the cached list.
 * @param next - the list this render produced.
 * @returns true when both would render identically.
 */
export function sameDiffs(
  previous: readonly ProducedFileDiff[],
  next: readonly ProducedFileDiff[],
): boolean {
  if (previous === next) return true
  if (previous.length !== next.length) return false
  for (let at = 0; at < next.length; at += 1) {
    const before = previous[at]!
    const after = next[at]!
    if (before === after) continue
    if (before.path !== after.path
      || before.oldText !== after.oldText
      || before.newText !== after.newText
      || before.oldStart !== after.oldStart
      || before.newStart !== after.newStart
      || before.created !== after.created
      || before.callId !== after.callId) return false
  }
  return true
}

/** Serialize recorded hunks as one plain-text unified diff. */
export function nativeDiffText(hunks: readonly NativeDiffHunk[]): string {
  const output: string[] = []
  for (const hunk of hunks) {
    output.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`)
    output.push(...hunk.lines)
  }
  return output.join('\n')
}
