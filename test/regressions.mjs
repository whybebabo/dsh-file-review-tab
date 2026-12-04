/**
 * Regression guards for the fixes applied to the perf pass.
 *
 * Each block pins one behaviour that a later "cleanup" of the batching work
 * could silently undo. The hunk application is the part that can corrupt a file,
 * so its guards are asserted against exact expected text (or an exact `null`)
 * rather than "it returned something".
 *
 * Runs standalone:  node test/regressions.mjs
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { transformFile } from '../lib/index.js'
import { sameDiffs } from '../src/client/diff-hunks.ts'

let failures = 0
const check = async (name, fn) => {
  try {
    await fn()
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failures += 1
    console.log(`  FAIL  ${name}\n        ${error?.message ?? error}`)
  }
}
const assert = (condition, message) => { if (!condition) throw new Error(message) }
const equal = (actual, expected, what) => {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

const PATH = 'p.txt'
/** One content-matched hunk (no anchors): placed by its text alone. */
const content = (oldText, newText, seq = 1) => ({ path: PATH, oldText, newText, mutation: 0, seq })
/** One line-anchored hunk: placed by its recorded coordinate. */
const anchored = (oldText, newText, line, seq = 1) => ({
  path: PATH, oldText, newText, oldStart: line, newStart: line, mutation: 0, seq,
})
const file = diffs => ({ path: PATH, diffs })

// --------------------------------------------------------------- sameDiffs
console.log('sameDiffs (the memo identity guard)')

await check('equal content in fresh objects is the same change set', () => {
  const before = [content('a', 'b'), anchored('c', 'd', 3)]
  const after = [content('a', 'b'), anchored('c', 'd', 3)]
  assert(before[0] !== after[0], 'the fixture must use distinct objects')
  assert(sameDiffs(before, after), 'identical content must compare equal')
})

await check('a changed side is a different change set', () => {
  assert(!sameDiffs([content('a', 'b')], [content('a', 'c')]), 'newText must matter')
  assert(!sameDiffs([anchored('c', 'd', 3)], [anchored('c', 'd', 4)]), 'oldStart must matter')
})

await check('a different hunk count is a different change set', () => {
  assert(!sameDiffs([content('a', 'b')], []), 'length must matter')
})

await check('settlement stamps are ignored, the drawing does not depend on them', () => {
  assert(sameDiffs([content('a', 'b', 1)], [content('a', 'b', 9)]), 'seq must not matter')
  assert(
    sameDiffs([{ ...content('a', 'b'), mutation: 0 }], [{ ...content('a', 'b'), mutation: 4 }]),
    'mutation must not matter',
  )
})

await check('a changed call id is a different change set (it drives the anchors)', () => {
  assert(!sameDiffs([content('a', 'b')], [{ ...content('a', 'b'), callId: 'c1' }]), 'callId must matter')
})

// ------------------------------------------------- batched hunk application
console.log('batched hunk application (equivalence guards)')

await check('two content hunks round-trip', () => {
  const base = 'x\ny\n'
  const diffs = [content('x', 'x\nz'), content('y', 'y\nw')]
  equal(transformFile(base, file(diffs), 'redo'), 'x\nz\ny\nw\n', 'redo')
  equal(transformFile('x\nz\ny\nw\n', file(diffs), 'undo'), base, 'undo')
})

await check('a replacement that would duplicate a later source is refused', () => {
  // `CC` -> `CC\nAA` creates a SECOND `AA`, which is what the sequential walk's
  // `indexOf` would then have found instead of the original one. The batched
  // pass must notice and hand the settlement to that walk, which reports the
  // ambiguity as a mismatch rather than writing a plausible-but-wrong file.
  const base = 'AA\nBB\nCC\n'
  const diffs = [content('CC', 'CC\nAA'), content('AA', 'ZZ')]
  equal(transformFile(base, file(diffs), 'redo'), null, 'redo')
})

await check('a replacement containing its own source still batches', () => {
  // The pure-append shape: `x` -> `x\nz` contains `x`, and refusing it would put
  // every append-shaped settlement back on the slow walk for no reason.
  const base = 'x\ny\n'
  const diffs = [content('x', 'x\nz'), content('y', 'y\nw')]
  assert(transformFile(base, file(diffs), 'redo') !== null, 'append-shaped settlement must apply')
})

await check('two hunks claiming the same line are refused, not guessed', () => {
  // An empty side places an edit at its anchor; another hunk anchored at the same
  // line lands on the same offset, and WHICH of the two comes first decides the
  // result. No producer emits this, so the batched pass must decline.
  const base = 'L1\nL2\nL3\n'
  const diffs = [anchored('', 'NEW', 2), anchored('L2', 'L2X', 2)]
  equal(transformFile(base, file(diffs), 'redo'), null, 'redo')
})

await check('a settlement mixing anchored and content hunks round-trips', () => {
  const base = 'a\nb\nc\nd\n'
  const diffs = [anchored('a', 'A', 1), content('d', 'D')]
  equal(transformFile(base, file(diffs), 'redo'), 'A\nb\nc\nD\n', 'redo')
  equal(transformFile('A\nb\nc\nD\n', file(diffs), 'undo'), base, 'undo')
})

await check('settlements apply in sequence order, not array order', () => {
  // Two settlements, each anchored in the text the other left behind. The tab
  // merges two channels, so the array order can invert them; `seq` is the clock.
  const first = { path: PATH, oldText: 'a', newText: 'a2', oldStart: 1, newStart: 1, mutation: 0, seq: 10 }
  const second = { path: PATH, oldText: 'b', newText: 'b2', oldStart: 2, newStart: 2, mutation: 1, seq: 20 }
  const out = transformFile('a\nb\n', file([second, first]), 'redo')
  equal(out, 'a2\nb2\n', 'redo')
  equal(transformFile('a2\nb2\n', file([second, first]), 'undo'), 'a\nb\n', 'undo')
})

// ------------------------------------------------------- host status failure
console.log('host status: an unreadable workspace is a per-file error')

await check('status answers per-file errors instead of rejecting the RPC', async () => {
  const mod = await import('../lib/index.js')
  const ctx = new Context()
  mod.apply(ctx)
  const service = ctx.get('fileReview')
  assert(service !== undefined, 'the service must be published')

  // A workspace that existed when the session opened and is gone by the time the
  // tab asks. Before the fix this rejected the whole `status` call, so every row
  // in the panel went stale with no explanation.
  const cwd = await mkdtemp(join(tmpdir(), 'frt-status-'))
  await rm(cwd, { recursive: true, force: true })

  const agent = {
    id: 'agent-status',
    session: { header: { cwd } },
    runMaintenance: fn => fn(),
  }
  const diffs = [{ ...anchored('a', 'b', 1), path: 'x.txt' }]
  const result = await service.status(agent, { action: 'undo', files: [{ path: 'x.txt', diffs }] })
  assert(Array.isArray(result.files), 'status must resolve with a file list')
  equal(result.files.length, 1, 'one result per requested file')
  equal(result.files[0].path, 'x.txt', 'the result must name the file')
  equal(result.files[0].state, 'error', 'a missing workspace is a per-file error')
  assert(typeof result.files[0].reason === 'string', 'the error must carry a reason')
})

console.log(failures === 0 ? 'all regression checks passed' : `${failures} regression check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1