/**
 * Reconstruct line-level review hunks from one recorded Code Mode mutation's
 * full before/after content. The wire views that carry reusable hunks only
 * ride model-direct tool/call frames; nested `run_code` dispatches are logged
 * with the raw values instead, so this module rebuilds the same hunk shape
 * (`ProducedFileDiff` with line anchors) the rest of the tab renders and the
 * Host undo service applies.
 */
import { diffArrays } from 'diff'
import type { ProducedFileDiff, RecordedMutation } from '../change-types.ts'
import { diffContentLines } from './diff-text.ts'

/** Unchanged lines kept around each change run, matching unified-diff taste. */
const CONTEXT_LINES = 3

interface Hunk {
  readonly oldStart: number
  readonly newStart: number
  readonly old: string[]
  readonly new: string[]
}

/** Count identical trailing (context) lines of one hunk. */
function trailingContext(hunk: Hunk): number {
  let count = 0
  const max = Math.min(hunk.old.length, hunk.new.length)
  for (let offset = 1; offset <= max; offset += 1) {
    if (hunk.old[hunk.old.length - offset] !== hunk.new[hunk.new.length - offset]) break
    count += 1
  }
  return count
}

/**
 * Line-level hunks for one file mutation, or a single whole-file entry when the
 * file was created (`before === null`, mirroring the write tool's null-content
 * card). Returns [] only when an existing file's content is unchanged: a
 * `before === null` mutation always changed the filesystem, even when `after`
 * is empty, because the file came into existence.
 */
export function diffsFromBeforeAfter(
  path: string,
  before: string | null,
  after: string,
): readonly ProducedFileDiff[] {
  if (before === null) {
    // An empty `after` is still a creation, not a no-op: the path exists now.
    // Dropping it would hide the file from review entirely, and would disagree
    // with the model-direct twin (`str_replace_editor create` with no
    // `file_text`), which reports this exact shape. The empty pair draws no
    // hunks, so the creation note is what identifies it.
    return [{ path, oldText: null, newText: after, created: true }]
  }
  const oldLines = diffContentLines(before)
  const newLines = diffContentLines(after)
  if (oldLines.length === 0 && newLines.length === 0) return []
  if (oldLines.join('\n') === newLines.join('\n')) return []

  const hunks: Hunk[] = []
  const changes = diffArrays(oldLines, newLines)
  // Last CONTEXT_LINES of unchanged lines not yet claimed by an open hunk;
  // they seed the next hunk's leading context.
  let contextBuffer: string[] = []
  let oldCursor = 1
  let newCursor = 1
  let hunk: Hunk | null = null

  for (const change of changes) {
    if (!change.removed && !change.added) {
      const run = change.value
      if (hunk !== null) {
        // Each side is trimmed against ITS OWN length, never a shared index:
        // the change run that opened this hunk may have added or removed
        // lines, so the two sides are generally different lengths already.
        // Clamping both to `old.length + CONTEXT_LINES` sliced too little off
        // the longer side, leaving a hunk whose line-count delta disagreed
        // with the change it described — a hunk that looked perfectly
        // reversible and corrupted the file on undo.
        const oldKept = hunk.old.length + CONTEXT_LINES
        const newKept = hunk.new.length + CONTEXT_LINES
        hunk.old.push(...run)
        hunk.new.push(...run)
        oldCursor += run.length
        newCursor += run.length
        // A too-long unchanged span breaks the hunk: keep the FIRST
        // CONTEXT_LINES of the span as this hunk's trailing context and save
        // the span's LAST CONTEXT_LINES as the next hunk's leading context —
        // both tails stay contiguous with their own change runs.
        if (run.length > CONTEXT_LINES * 2) {
          hunk.old.length = oldKept
          hunk.new.length = newKept
          contextBuffer = run.slice(-CONTEXT_LINES)
          hunk = null
        }
      } else {
        contextBuffer.push(...run)
        oldCursor += run.length
        newCursor += run.length
        if (contextBuffer.length > CONTEXT_LINES) {
          contextBuffer = contextBuffer.slice(-CONTEXT_LINES)
        }
      }
      continue
    }
    const removed = change.removed ? change.value : []
    const added = change.added ? change.value : []
    if (hunk === null) {
      const leading = contextBuffer
      hunk = {
        oldStart: oldCursor - leading.length,
        newStart: newCursor - leading.length,
        old: [...leading],
        new: [...leading],
      }
      hunks.push(hunk)
    }
    hunk.old.push(...removed)
    hunk.new.push(...added)
    oldCursor += removed.length
    newCursor += added.length
  }

  // Trim each hunk's trailing context to CONTEXT_LINES (an unchanged run split
  // a hunk only after exceeding 2*CONTEXT_LINES, so at most an end-of-file run
  // remains over-fed).
  for (const current of hunks) {
    const extra = Math.max(0, trailingContext(current) - CONTEXT_LINES)
    if (extra > 0) {
      current.old.length -= extra
      current.new.length -= extra
    }
  }

  return hunks
    .filter(hunkEntry => hunkEntry.old.length > 0 || hunkEntry.new.length > 0)
    .map(hunkEntry => ({
      path,
      // An empty old side (content written into a previously empty file) must
      // stay '' — collapsing it to null would mislabel the hunk as a file
      // creation and make it non-reversible, unlike its model-direct twin
      // ('' + oldStart over the wire). Only the before === null entry above
      // carries a null oldText.
      oldText: hunkEntry.old.join('\n'),
      newText: hunkEntry.new.join('\n'),
      oldStart: hunkEntry.oldStart,
      newStart: hunkEntry.newStart,
    }))
}

/**
 * The hunks of one recorded mutation, memoized on the mutation object.
 *
 * The tab re-merges the recorded channel on every conversation snapshot, and a
 * long `run_code` publishes a fresh snapshot per token flush — rebuilding every
 * mutation's hunks from its full before/after each time made a streaming turn
 * cost a full Myers diff per recorded mutation per event. Recorded mutations are
 * immutable snapshots of one settlement, so their hunks never change and the
 * object identity is a safe cache key.
 */
const recordedHunks = new WeakMap<RecordedMutation, readonly ProducedFileDiff[]>()

/** {@link diffsFromBeforeAfter} for one recorded mutation, computed once. */
export function recordedDiffsOf(mutation: RecordedMutation): readonly ProducedFileDiff[] {
  const hit = recordedHunks.get(mutation)
  if (hit !== undefined) return hit
  const computed = diffsFromBeforeAfter(mutation.path, mutation.before, mutation.after)
  recordedHunks.set(mutation, computed)
  return computed
}
