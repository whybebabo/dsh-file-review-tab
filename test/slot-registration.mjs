/**
 * Verify the plugin's turnTail registration shape against the REAL slot core.
 *
 * `conversation.chat.turnTail` became a `list` slot in dsh 0.2.0, where an
 * entry is keyed by `id` (the old chain shape declared `select` + `priority`).
 * This reproduces the real SlotCore validation to prove the plugin's
 * `{ id, order }` registration is accepted and that a chain-shaped
 * registration would NOT have been a valid list entry.
 *
 * WHERE THE CLASS LIVES: through dsh 0.2.x `SlotCore` was a root export of
 * `@deepseek-ai/dsh-client-ui-slots`. In 0.3.0 the package root became the
 * Host-side no-op row (`apply` only, see its `src/index.js`) and every slot
 * export moved to the `/client` subpath — a browser bundle that begins with
 * `window.__ModuleLoader__.load({ id, factory })`. Node cannot `import` that
 * (no `window`, and the id must match the loader's key), so this loads it the
 * way the Web plugin loader does: stub the module loader, evaluate the source,
 * take the factory's exports.
 *
 * Runs standalone (no build required):
 *   node test/slot-registration.mjs
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

/** The slot core, as the browser module system would hand it to a plugin. */
function loadSlotCore() {
  const bundle = require.resolve('@deepseek-ai/dsh-client-ui-slots/client')
  const source = readFileSync(bundle, 'utf8')
  let exports
  const previous = globalThis.window
  globalThis.window = {
    __ModuleLoader__: {
      load({ factory }) {
        // The slot core is self-contained: its bundle issues no `require`.
        exports = factory(() => {
          throw new Error('the slot core bundle asked for an external module')
        })
      },
    },
  }
  try {
    new Function(source)()
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
  if (exports === undefined) throw new Error('the slot core bundle never called the module loader')
  return exports
}

const { SlotCore } = loadSlotCore()

let failures = 0
const check = (name, fn) => {
  try {
    fn()
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failures += 1
    console.log(`  FAIL  ${name}\n        ${error?.message ?? error}`)
  }
}

const component = () => null

check('list slot requires an `id` (the old chain shape has none)', () => {
  const core = new SlotCore()
  // Declare the slot the way ui-chat's parent entry does.
  core.register(
    { name: 'root', children: { 'conversation.chat.turnTail': { kind: 'list', scope: 'session' } } },
    () => null,
  )
  let threw = false
  try {
    core.register({ name: 'conversation.chat.turnTail' }, component)
  } catch (error) {
    threw = /requires options\.id/.test(error.message)
  }
  if (!threw) throw new Error('a list entry without id was accepted')
})

check('the plugin shape { id, order } registers as a list entry', () => {
  const core = new SlotCore()
  core.register(
    { name: 'root', children: { 'conversation.chat.turnTail': { kind: 'list', scope: 'session' } } },
    () => null,
  )
  core.register(
    {
      name: 'conversation.chat.turnTail',
      id: 'dsh-file-review-tab',
      order: -2,
      registrant: 'dsh-file-review-tab',
    },
    component,
  )
  const entries = core.entriesOfSlot('conversation.chat.turnTail')
  if (entries.length !== 1) throw new Error(`expected 1 entry, got ${entries.length}`)
  if (entries[0].options.id !== 'dsh-file-review-tab') {
    throw new Error(`unexpected id ${entries[0].options.id}`)
  }
  if (entries[0].options.order !== -2) throw new Error(`unexpected order ${entries[0].options.order}`)
})

check('duplicate id at the same priority is rejected (single-occupant cell)', () => {
  const core = new SlotCore()
  core.register(
    { name: 'root', children: { 'conversation.chat.turnTail': { kind: 'list', scope: 'session' } } },
    () => null,
  )
  const options = { name: 'conversation.chat.turnTail', id: 'dsh-file-review-tab' }
  core.register(options, component)
  let threw = false
  try {
    core.register(options, component)
  } catch (error) {
    threw = /already has an entry with id/.test(error.message)
  }
  if (!threw) throw new Error('a duplicate id+priority was accepted')
})

check('an undeclared slot is rejected at load time', () => {
  const core = new SlotCore()
  let threw = false
  try {
    core.register({ name: 'conversation.chat.turnTail', id: 'x' }, component)
  } catch (error) {
    threw = /is not declared/.test(error.message)
  }
  if (!threw) throw new Error('registration into an undeclared slot was accepted')
})

console.log(failures === 0 ? '\nALL SLOT CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exitCode = failures === 0 ? 0 : 1
