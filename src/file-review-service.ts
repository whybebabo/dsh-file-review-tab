/** Host-side, workspace-contained undo / redo service for produced text diffs. */

import { readFile, lstat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-working-directory'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { hunksForApply, mutationGroups, orderBySequence } from './mutation-order.ts'
import { buildLineIndex, contentLines, locateAnchorsInLines } from './anchor-locate.ts'
import { hunkAnchors } from './hunk-anchors.ts'
import { changeReversible } from './reversible.ts'
import type {
  AnchorCall, AnchorRequest, AnchorResult, FileReviewAction, FileReviewChange, FileReviewFileResult,
  FileReviewRequest, FileReviewResult, ProducedFileDiff, RecordedAnchor, RecordedMutation,
  RecordedRequest, RecordedResult,
} from './change-types.ts'

type InspectState = Exclude<FileReviewFileResult['state'], 'error'>

interface InspectedFile {
  readonly state: InspectState
  readonly text?: string | undefined
  readonly nextText?: string | undefined
  readonly reason?: string | undefined
}

interface ResolvedFile {
  readonly filename: string
  readonly mode: number
  readonly bytes: Uint8Array
  /** Raw disk text (line endings as stored). */
  readonly text: string
  /** Whether the file uses CRLF line endings on disk. */
  readonly crlf: boolean
  /** Disk text normalized to the backend diff basis (LF), used for hunk math. */
  readonly lfText: string
}

/** A settled mutation whose coordinates have not been computed yet. */
interface PendingAnchors {
  readonly path: string
  readonly before: string | null
  readonly after: string
}

/**
 * The mutation tools' recorded hunks (both diff cards and Code Mode
 * before/after values) ride the filesystem backend's LF-normalized basis,
 * while files on disk may use CRLF. All hunk matching therefore runs on the
 * normalized text; the write path restores the file's own line-ending style.
 */
function normalizeNewlines(text: string): string {
  // Most files carry no CR at all, and the two regex passes each copy the whole
  // text; skipping them when there is nothing to normalize is the difference
  // between one allocation and two per file read.
  return text.includes('\r') ? text.replace(/\r\n/g, '\n').replace(/\r/g, '\n') : text
}

function restoreNewlines(text: string, crlf: boolean): string {
  return crlf ? text.replace(/\n/g, '\r\n') : text
}

function inside(root: string, candidate: string): boolean {
  const child = relative(root, candidate)
  return child === '' || (!child.startsWith('..') && !isAbsolute(child))
}

/** Fatal UTF-8 decoding: invalid bytes throw instead of becoming U+FFFD. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * Read one workspace file for hunk matching.
 * @param roots - live, local workspace directories authorized for this request.
 * @param requestedPath - the tool-reported path, relative or absolute.
 */
async function resolveFile(roots: WorkspaceRoots, requestedPath: string): Promise<ResolvedFile> {
  const candidate = resolve(roots.primary, requestedPath)
  // Relative paths stay under the active directory. Only explicitly absolute
  // paths can name another grant, and both checks must pass for the same root.
  const root = inside(roots.primary, candidate) ? roots.primary
    : isAbsolute(requestedPath) ? roots.extra.find(dir => inside(dir, candidate)) : undefined
  if (root === undefined) throw new Error('path is outside the session workspace')
  const linkStat = await lstat(candidate)
  if (linkStat.isSymbolicLink()) throw new Error('symbolic links are not supported')
  if (!linkStat.isFile()) throw new Error('path is not a regular file')
  const filename = await realpath(candidate)
  if (!inside(root, filename)) throw new Error('resolved path is outside the session workspace')
  const bytes = await readFile(filename)
  let text: string
  try {
    // `ignoreBOM` keeps a leading U+FEFF in the text, exactly as
    // `bytes.toString('utf8')` did — stripping it would change the content the
    // hunks are matched against.
    text = UTF8.decode(bytes)
  } catch {
    throw new Error('file is not valid UTF-8 text')
  }
  const crlf = text.includes('\r')
  return { filename, mode: linkStat.mode & 0o777, bytes, text, crlf, lfText: normalizeNewlines(text) }
}

/** Offset of every line start, so a line number costs a lookup instead of a scan. */
function lineOffsets(text: string): number[] {
  const offsets = [0]
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) offsets.push(at + 1)
  return offsets
}

/** The offset a 1-based line starts at, or null when the text has no such line. */
function offsetAtLine(offsets: readonly number[], line: number): number | null {
  if (!Number.isInteger(line) || line < 1 || line > offsets.length) return null
  return offsets[line - 1]!
}

/** One replacement against the text a settlement is being applied to. */
interface Edit {
  readonly start: number
  readonly end: number
  readonly replacement: string
}

/** `base` with every edit applied; edits must not overlap. */
function assemble(base: string, edits: readonly Edit[]): string {
  if (edits.length === 0) return base
  const ordered = [...edits].sort((left, right) => left.start - right.start)
  const pieces: string[] = []
  let cursor = 0
  for (const edit of ordered) {
    pieces.push(base.slice(cursor, edit.start), edit.replacement)
    cursor = edit.end
  }
  pieces.push(base.slice(cursor))
  return pieces.join('')
}

/** A hunk's two sides plus the coordinate that places it. */
interface HunkSides {
  readonly source: string | null
  readonly replacement: string | null
  readonly line: number | undefined
}

function sidesOf(diff: ProducedFileDiff, action: FileReviewAction): HunkSides {
  return {
    source: action === 'undo' ? diff.newText : diff.oldText,
    replacement: action === 'undo' ? diff.oldText : diff.newText,
    line: action === 'undo' ? diff.newStart : diff.oldStart,
  }
}

/**
 * Where one line-anchored hunk's source sits in `base`, or null when it is not
 * at its recorded line. The anchor is the whole rule: a linked hunk is placed by
 * its coordinate, so its text only has to agree with it.
 */
function locateAnchoredSource(
  base: string,
  offsets: readonly number[],
  source: string,
  line: number,
): number | null {
  const at = offsetAtLine(offsets, line)
  if (at === null || base.slice(at, at + source.length) !== source) return null
  return at
}

/**
 * Where one content-matched hunk's source sits in `base`, or null when it is
 * absent or ambiguous.
 *
 * A hunk with no line anchor can only be placed by its text, so it must occur
 * exactly once — the rule the Host has always applied. This only replaces the
 * per-hunk scan from the file head with a plain `indexOf`.
 */
function locateContentSource(base: string, source: string): number | null {
  if (source === '') return null
  const at = base.indexOf(source)
  if (at === -1 || base.indexOf(source, at + 1) !== -1) return null
  return at
}

/**
 * Apply one settlement's hunks in a single pass over the text.
 *
 * Every hunk is resolved against the same text and the result is assembled once,
 * instead of re-scanning and re-copying the whole file per hunk. Resolving
 * against one text is only equivalent to applying the hunks one after another
 * when no edit disturbs another hunk's resolution, which is checked here:
 *
 * - the hunks run back-to-front, so every anchored one resolves above the edits
 *   already placed and none of them can shift a lower anchor;
 * - two edits may not overlap, nor start at the same offset (only reachable when
 *   a side is empty, and the order between those two would decide the result);
 * - no replacement may CREATE an occurrence of a content-matched source that is
 *   still to be applied — that new occurrence is what the later `indexOf` would
 *   have found instead. Only later sources need checking: a source applied
 *   earlier in the walk has already resolved, so no later replacement can change
 *   what it matched.
 *
 * The guard is bounded by the work it replaces: its cost is one scan of each
 * replacement against the sources still pending, and the sum of the sources is
 * at most the file, so it stays within the walk's own O(hunks × file).
 *
 * When any of those fails — or a hunk does not resolve — this returns undefined
 * and the caller falls back to the exact sequential walk.
 */
function applyGroupBatched(
  base: string,
  group: readonly ProducedFileDiff[],
  action: FileReviewAction,
): string | undefined {
  const edits: Edit[] = []
  const contentSources: { readonly index: number; readonly source: string }[] = []
  // Built on first use. Most settlements carry no anchored hunk at all, and
  // taking one offsets array per group over the whole file made a turn with many
  // small settlements slower than the walk this is meant to replace.
  let offsets: number[] | null = null
  for (const diff of hunksForApply(group, action)) {
    const { source, replacement, line } = sidesOf(diff, action)
    if (source === null || replacement === null) return undefined
    let at: number | null
    if (line === undefined) {
      at = locateContentSource(base, source)
      if (at === null) return undefined
      contentSources.push({ index: edits.length, source })
    } else {
      offsets ??= lineOffsets(base)
      at = locateAnchoredSource(base, offsets, source, line)
      if (at === null) return undefined
    }
    edits.push({ start: at, end: at + source.length, replacement })
  }
  const ordered = [...edits].sort((left, right) => left.start - right.start)
  for (let at = 1; at < ordered.length; at += 1) {
    const previous = ordered[at - 1]!
    const current = ordered[at]!
    if (current.start <= previous.start || current.start < previous.end) return undefined
  }
  // `edits` is in application order, so an edit can only disturb a source that
  // has not been applied yet.
  for (let index = 0; index < edits.length; index += 1) {
    const replacement = edits[index]!.replacement
    if (replacement === '') continue
    for (const entry of contentSources) {
      if (entry.index <= index) continue
      if (replacement.includes(entry.source)) return undefined
    }
  }
  return assemble(base, edits)
}

/** Apply one settlement's hunks one after another, each against the current text. */
function applyGroupSequential(
  text: string,
  group: readonly ProducedFileDiff[],
  action: FileReviewAction,
): string | null {
  let next = text
  for (const diff of hunksForApply(group, action)) {
    const { source, replacement, line } = sidesOf(diff, action)
    if (source === null || replacement === null) return null
    const at = line === undefined
      ? locateContentSource(next, source)
      : locateAnchoredSource(next, lineOffsets(next), source, line)
    if (at === null) return null
    next = next.slice(0, at) + replacement + next.slice(at + source.length)
  }
  return next
}

/** Apply one settlement's hunks: the batched pass when it is provably equivalent. */
function applyGroup(
  text: string,
  group: readonly ProducedFileDiff[],
  action: FileReviewAction,
): string | null {
  // A one-hunk settlement has nothing to batch: the sequential replacement is
  // already a single pass over the text, and batching it only adds an edit list,
  // a sort and an overlap scan. Long turns make this the common shape — one
  // settlement per tool call.
  if (group.length === 1) return applyGroupSequential(text, group, action)
  const batched = applyGroupBatched(text, group, action)
  return batched !== undefined ? batched : applyGroupSequential(text, group, action)
}

/** Apply a complete file's hunk sequence in memory, or report a strict mismatch. */
export function transformFile(
  text: string,
  file: FileReviewChange,
  action: FileReviewAction,
): string | null {
  if (!changeReversible(file.path, file.diffs)) {
    return null
  }
  // Hunks from different settlements are anchored in different texts, so the
  // group order follows settlement order backward for undo and forward for
  // redo; inside one settlement every hunk shares one coordinate space and must
  // run back-to-front, or a hunk that changes the line count shifts the anchors
  // of the hunks still waiting behind it (which made multi-hunk redo fail).
  //
  // The groups are ordered by their recorded event `seq` first: the two
  // producers of these hunks (conversation snapshot, Host recorder) are merged
  // asynchronously, so the incoming array order is a merge artifact and can
  // invert a `run_code` edit and a model-direct edit to the same file. When the
  // sequences are not all present the incoming order stands.
  const groups = orderBySequence(mutationGroups(file.diffs).map(group => ({
    seq: group[0]?.seq,
    diffs: group,
  }))).map(settlement => settlement.diffs)
  const ordered = action === 'undo' ? [...groups].reverse() : groups
  let next = text
  for (const group of ordered) {
    const applied = applyGroup(next, group, action)
    if (applied === null) return null
    next = applied
  }
  return next
}

function hunkSidePresent(text: string, file: FileReviewChange, side: 'old' | 'new'): boolean {
  let offsets: number[] | null = null
  for (const diff of file.diffs) {
    const source = side === 'old' ? diff.oldText : diff.newText
    if (source === null) continue
    const line = side === 'old' ? diff.oldStart : diff.newStart
    if (line !== undefined) {
      offsets ??= lineOffsets(text)
      const located = offsetAtLine(offsets, line)
      if (located === null || text.slice(located, located + source.length) !== source) return false
    } else if (text.indexOf(source) === -1) {
      return false
    }
  }
  return true
}

function inspectText(text: string, file: FileReviewChange): InspectedFile {
  if (!changeReversible(file.path, file.diffs)) {
    return { state: 'unsupported', reason: 'change has no complete reversible diff' }
  }
  const undone = transformFile(text, file, 'undo')
  // The overwhelmingly common answer is "applied": undo replays and the after
  // side is still in the file, which needs no redo pass at all. Redo is only
  // computed when undo failed, or when undo succeeded while the after side is
  // gone — the pure-append shape, where both directions replay and the CURRENT
  // text decides.
  if (undone !== null && hunkSidePresent(text, file, 'new')) {
    return { state: 'applied', text, nextText: undone }
  }
  const redone = transformFile(text, file, 'redo')
  if (undone !== null && redone !== null) return { state: 'undone', text, nextText: redone }
  if (undone !== null) return { state: 'applied', text, nextText: undone }
  if (redone !== null) return { state: 'undone', text, nextText: redone }
  return { state: 'conflict', reason: 'current content does not match the recorded change' }
}

async function inspectOne(root: RootResolver, file: FileReviewChange): Promise<FileReviewFileResult> {
  if (!changeReversible(file.path, file.diffs)) {
    return {
      path: file.path,
      state: 'unsupported',
      changed: false,
      reason: 'change has no complete reversible diff',
    }
  }
  try {
    const resolved = await resolveFile(await root(), file.path)
    const inspected = inspectText(resolved.lfText, file)
    return { path: file.path, state: inspected.state, changed: false, reason: inspected.reason }
  } catch (error) {
    return {
      path: file.path,
      state: 'error',
      changed: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}

async function applyOne(
  root: RootResolver,
  file: FileReviewChange,
  action: FileReviewAction,
): Promise<FileReviewFileResult> {
  if (!changeReversible(file.path, file.diffs)) {
    return {
      path: file.path,
      state: 'unsupported',
      changed: false,
      reason: 'change has no complete reversible diff',
    }
  }
  try {
    const resolved = await resolveFile(await root(), file.path)
    const inspected = inspectText(resolved.lfText, file)
    const sourceState = action === 'undo' ? 'applied' : 'undone'
    const targetState = action === 'undo' ? 'undone' : 'applied'
    if (inspected.state === targetState) {
      return { path: file.path, state: targetState, changed: false }
    }
    if (inspected.state !== sourceState || inspected.nextText === undefined) {
      return { path: file.path, state: inspected.state, changed: false, reason: inspected.reason }
    }

    // Re-read immediately before commit. This is the closest available CAS fence for
    // external editors that do not participate in the package's writer lock.
    const current = await readFile(resolved.filename)
    const held = Buffer.from(resolved.bytes.buffer, resolved.bytes.byteOffset, resolved.bytes.byteLength)
    if (!held.equals(current)) {
      return {
        path: file.path,
        state: 'conflict',
        changed: false,
        reason: 'file changed while the operation was being prepared',
      }
    }
    await writeFileAtomic(
      resolved.filename,
      restoreNewlines(inspected.nextText, resolved.crlf),
      { mode: resolved.mode },
    )
    return { path: file.path, state: targetState, changed: true }
  } catch (error) {
    return {
      path: file.path,
      state: 'error',
      changed: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Map with a bounded number of workers, preserving input order.
 *
 * `status` inspects every rendered row at once; an unbounded `Promise.all` over
 * a long session opens that many file descriptors at the same time.
 */
async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const at = next
      next += 1
      results[at] = await worker(items[at]!)
    }
  })
  await Promise.all(runners)
  return results
}

interface WorkspaceRoots {
  primary: string
  extra: string[]
}

/** Resolve only the directories authorized for this live Session, never its stale header. */
async function workspaceRoots(ctx: Context, agent: Agent, writing: boolean): Promise<WorkspaceRoots> {
  const session = agent.session
  const directory = ctx.get('workingDirectory')
  const sandbox = ctx.get('sandboxPolicy')
  if (!directory || !sandbox) throw new Error('session workspace policy unavailable')
  if (directory.host(session) !== undefined) {
    throw new Error('local file review is unavailable for remote execution hosts')
  }
  const policy = sandbox.resolve({ session })
  if (writing && policy.mode === 'read-only') throw new Error('session workspace is read-only')
  if (!isAbsolute(policy.workspaceRoot)) throw new Error('session has no absolute workspace directory')
  const primary = await realpath(policy.workspaceRoot)
  const extra: string[] = []
  // Match DSH's physical-directory requirement for extra grants. A stale
  // directory must neither authorize a symlink target nor block other files.
  for (const grant of new Set(policy.additionalWritableRoots)) {
    if (policy.mode === 'read-only' || !isAbsolute(grant)) continue
    try {
      const physical = await realpath(grant)
      if (relative(grant, physical) === '' && (await lstat(physical)).isDirectory()) extra.push(physical)
    } catch {
      // Missing or inaccessible grants confer no access.
    }
  }
  return { primary, extra }
}

/** One lazy snapshot per RPC, including failures, so status errors remain per-file. */
type RootResolver = () => Promise<WorkspaceRoots>

function rootResolver(ctx: Context, agent: Agent, writing = false): RootResolver {
  let pending: Promise<WorkspaceRoots> | undefined
  return () => (pending ??= workspaceRoots(ctx, agent, writing))
}

/** Per-agent cap on recorded Code Mode mutations (oldest evicted first). */
const RECORDED_PER_AGENT_CAP = 4000

/**
 * Per-agent cap on recorded hunk-coordinate sets (oldest evicted first).
 *
 * Kept separate from the Code Mode record log — and larger — because an anchor
 * set is tiny (two integers per hunk, never file content) and every mutation has
 * one, not just the programmatic ones.
 */
const ANCHORS_PER_AGENT_CAP = 8000

/**
 * Largest before+after pair whose coordinates are still computed.
 *
 * Recording coordinates is a full Myers diff over both sides, and on a large
 * unrelated pair (a `write` overwriting a whole file) that is seconds of CPU. A
 * pair above this budget is left unrecorded on purpose: the client then asks for
 * those coordinates through `anchors()`, which places the fragments in the file
 * as it stands — the same fallback an unrecorded call already takes.
 */
const ANCHOR_TEXT_BUDGET = 512 * 1024

/** How many files one `status` request reads at the same time. */
const STATUS_CONCURRENCY = 8

function agentKey(agent: Agent): string {
  return String(agent.id)
}

/** Host service published as the `fileReview` Remote namespace. */
export class FileReviewService extends TypertRemoteService {
  /** Per-agent record of Code Mode (`run_code`) file mutations, dispatch order. */
  private readonly recordLog = new Map<string, RecordedMutation[]>()

  /** Per-agent `rootCallId` index over {@link recordLog}. */
  private readonly recordIndex = new Map<string, Map<string, RecordedMutation[]>>()

  /**
   * Per-agent map of call id to the hunk coordinates that call applied.
   *
   * Keyed by call id alone: a mutation call writes one path, so the id already
   * names the settlement the anchors belong to. Re-recording an id replaces its
   * entry (a replay never duplicates), and insertion order is what the cap
   * evicts by.
   */
  private readonly anchorLog = new Map<string, Map<string, RecordedAnchor>>()

  /** Settled mutations whose coordinates are still queued for computation. */
  private readonly pendingAnchors = new Map<string, Map<string, PendingAnchors>>()

  /** Whether a deferred coordinate flush is already scheduled. */
  private flushScheduled = false

  constructor(ctx: Context) {
    super(ctx, 'fileReview')
  }

  /** Append one nested (Code Mode) file mutation for the receiving agent. */
  recordMutation(agent: Agent, mutation: RecordedMutation): void {
    const key = agentKey(agent)
    const list = this.recordLog.get(key)
    if (list === undefined) {
      this.recordLog.set(key, [mutation])
      this.indexMutation(key, mutation)
      return
    }
    list.push(mutation)
    this.indexMutation(key, mutation)
    if (list.length > RECORDED_PER_AGENT_CAP) {
      // One splice for the whole batch: dropping entry by entry would move the
      // array once per dropped mutation. The index keeps its own per-root lists,
      // so it is rebuilt rather than spliced alongside.
      list.splice(0, list.length - RECORDED_PER_AGENT_CAP)
      this.rebuildRecordIndex(key)
    }
  }

  private indexMutation(key: string, mutation: RecordedMutation): void {
    let index = this.recordIndex.get(key)
    if (index === undefined) {
      index = new Map()
      this.recordIndex.set(key, index)
    }
    const list = index.get(mutation.rootCallId)
    if (list === undefined) index.set(mutation.rootCallId, [mutation])
    else list.push(mutation)
  }

  private rebuildRecordIndex(key: string): void {
    const index = new Map<string, RecordedMutation[]>()
    for (const mutation of this.recordLog.get(key) ?? []) {
      const list = index.get(mutation.rootCallId)
      if (list === undefined) index.set(mutation.rootCallId, [mutation])
      else list.push(mutation)
    }
    this.recordIndex.set(key, index)
  }

  /**
   * Record one mutation's hunk coordinates, model-direct calls included.
   *
   * Called from `tools/post-execute` for every settled file mutation — that hook
   * is the last place the full before/after text exists, and therefore the only
   * place a hunk's absolute line numbers can still be recovered once the engine
   * has trimmed it down to context fragments.
   * @param agent - the agent that ran the mutation.
   * @param entry - the call id, path and per-hunk coordinates.
   */
  recordAnchors(agent: Agent, entry: RecordedAnchor): void {
    this.storeAnchors(agentKey(agent), entry)
  }

  /**
   * Queue one settled mutation's coordinates for computation off the tool path.
   *
   * Computing them is a full diff over the mutation's before/after text, and the
   * recorder runs inside the tool waterfall: doing it inline made a whole-file
   * `write` stall the host for seconds. The text is kept only until the flush
   * runs, and `anchors()` computes any entry still queued when a client asks —
   * so the coordinates stay those of the settlement, never of a later edit.
   * @param agent - the agent that ran the mutation.
   * @param entry - the call id, path and the settlement's before/after text.
   */
  recordAnchorsDeferred(agent: Agent, entry: PendingAnchors & { readonly callId: string }): void {
    if ((entry.before?.length ?? 0) + entry.after.length > ANCHOR_TEXT_BUDGET) return
    const key = agentKey(agent)
    let queue = this.pendingAnchors.get(key)
    if (queue === undefined) {
      queue = new Map()
      this.pendingAnchors.set(key, queue)
    }
    queue.set(entry.callId, entry)
    this.scheduleAnchorFlush()
  }

  private scheduleAnchorFlush(): void {
    if (this.flushScheduled) return
    this.flushScheduled = true
    setImmediate(() => {
      this.flushScheduled = false
      this.flushPendingAnchors()
    })
  }

  private flushPendingAnchors(): void {
    const work: [string, string, PendingAnchors][] = []
    for (const [key, queue] of this.pendingAnchors) {
      for (const [callId, entry] of queue) work.push([key, callId, entry])
      queue.clear()
    }
    for (const [key, callId, entry] of work) this.commitAnchors(key, callId, entry)
  }

  private commitAnchors(key: string, callId: string, entry: PendingAnchors): void {
    try {
      this.storeAnchors(key, {
        callId,
        path: entry.path,
        anchors: hunkAnchors(entry.before, entry.after),
      })
    } catch {
      // A failed computation costs the coordinates, never the diff: the client
      // keeps its hunk-local numbering for this call.
    }
  }

  private storeAnchors(key: string, entry: RecordedAnchor): void {
    let log = this.anchorLog.get(key)
    if (log === undefined) {
      log = new Map()
      this.anchorLog.set(key, log)
    }
    log.delete(entry.callId)
    log.set(entry.callId, entry)
    if (log.size > ANCHORS_PER_AGENT_CAP) {
      const oldest = log.keys().next()
      if (!oldest.done) log.delete(oldest.value)
    }
  }

  /**
   * Coordinates for the requested mutation calls.
   *
   * Two sources, in order. A call the recorder saw answers with the coordinates
   * captured at settlement — exact, and immune to later edits. A call it did not
   * (the plugin was installed or restarted after the change) is placed in the
   * file as it stands now, which is where the reviewer wants to look anyway, and
   * only when every one of its fragments matches exactly one place in the file.
   * A call that resolves neither way is simply absent: the client keeps that
   * hunk's fragment-relative count, so a missing entry can only cost the
   * improvement, never the diff itself.
   */
  async anchors(agent: Agent, request: AnchorRequest): Promise<AnchorResult> {
    if (request.calls.length === 0) return { anchors: [] }
    const key = agentKey(agent)
    const anchors: RecordedAnchor[] = []
    const unplaced: AnchorCall[] = []
    for (const call of request.calls) {
      // A settlement whose coordinates are still queued is computed now, so a
      // client asking sooner than the flush still gets the settlement's own
      // coordinates rather than the retroactive placement.
      const queued = this.pendingAnchors.get(key)?.get(call.callId)
      if (queued !== undefined) {
        this.pendingAnchors.get(key)?.delete(call.callId)
        this.commitAnchors(key, call.callId, queued)
      }
      const recorded = this.anchorLog.get(key)?.get(call.callId)
      if (recorded !== undefined) {
        anchors.push(recorded)
        continue
      }
      if (call.path === '' || call.hunks.length === 0) continue
      unplaced.push(call)
    }
    if (unplaced.length === 0) return { anchors }

    // One read, one split and one line index per PATH rather than per call: a
    // review request routinely carries several calls against the same file.
    const byPath = new Map<string, AnchorCall[]>()
    for (const call of unplaced) {
      const group = byPath.get(call.path)
      if (group === undefined) byPath.set(call.path, [call])
      else group.push(call)
    }
    const root = rootResolver(this.ctx, agent)
    for (const [path, calls] of byPath) {
      try {
        const resolved = await resolveFile(await root(), path)
        const lines = contentLines(resolved.lfText)
        const index = buildLineIndex(lines)
        for (const call of calls) {
          const located = locateAnchorsInLines(lines, index, call.hunks)
          if (located !== null) anchors.push({ callId: call.callId, path: call.path, anchors: located })
        }
      } catch {
        // The file may be gone, outside the workspace, or not text: no
        // coordinates for these calls, and the diff is unaffected.
      }
    }
    return { anchors }
  }

  /** Return the recorded mutations for the requested `run_code` roots. */
  async recorded(agent: Agent, request: RecordedRequest): Promise<RecordedResult> {
    if (request.rootCallIds.length === 0) return { mutations: [] }
    const key = agentKey(agent)
    const index = this.recordIndex.get(key)
    if (index === undefined) return { mutations: [] }
    const mutations: RecordedMutation[] = []
    for (const rootCallId of new Set(request.rootCallIds)) {
      const list = index.get(rootCallId)
      if (list !== undefined) mutations.push(...list)
    }
    return { mutations }
  }

  /** Inspect current disk state without changing files. */
  async status(agent: Agent, request: FileReviewRequest): Promise<FileReviewResult> {
    const root = rootResolver(this.ctx, agent)
    const files = await mapWithLimit(request.files, STATUS_CONCURRENCY, file => inspectOne(root, file))
    return { files }
  }

  /** Toggle every independently safe file while the receiving Agent is idle. */
  async apply(agent: Agent, request: FileReviewRequest): Promise<FileReviewResult> {
    return agent.runMaintenance(async () => {
      const root = rootResolver(this.ctx, agent, true)
      const files: FileReviewFileResult[] = []
      for (const file of request.files) files.push(await applyOne(root, file, request.action))
      return { files }
    })
  }
}
