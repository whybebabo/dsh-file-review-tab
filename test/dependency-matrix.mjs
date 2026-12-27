/**
 * Verify the DSH dependency matrix is ONE release family, and that the installed
 * tree agrees with what the manifest declares.
 *
 * This is the failure mode a typecheck cannot see: a half-applied version bump.
 * Bumping `devDependencies` (what this repo compiles and tests against) without
 * bumping `peerDependencies` (what an install actually resolves) ships a plugin
 * that passes every check here and then loads against a DSH it was never built
 * for — and because cordis services resolve by identity, a mismatched peer does
 * not degrade, it makes every injected service (slots, locale, remote, …) fail
 * to arrive, so the plugin stays pending and silently never mounts.
 *
 * It also pins the two facts this port depends on and that no type check states:
 * `@deepseek-ai/cordis` has to stay inside the DSH release's own cordis range
 * (4.3.0 for DSH 0.4.0-rc.1), and every `@deepseek-ai/*` package the plugin
 * touches has to be developed AND declared as a peer at the same version.
 *
 * Runs standalone (no build required):
 *   node test/dependency-matrix.mjs
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(resolve(here, '../package.json'), 'utf8'))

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

/** Manifest keys that name a DSH package (the `@deepseek-ai/dsh-*` family). */
const isDsh = (name) => name.startsWith('@deepseek-ai/dsh-')

/** Every DSH package this repo declares as a devDependency. */
const devDsh = Object.entries(pkg.devDependencies ?? {}).filter(([name]) => isDsh(name))

/** Every DSH package this repo declares as a peer. */
const peerDsh = Object.entries(pkg.peerDependencies ?? {}).filter(([name]) => isDsh(name))

/**
 * Read one installed package's version from `node_modules`, or undefined when it
 * is not installed at the top level.
 * @param name - package name.
 * @returns the version string, or undefined.
 */
function installedVersion(name) {
  try {
    return require(`${name}/package.json`).version
  } catch {
    return undefined
  }
}

// The release the pins below are expected to agree on. Kept as a literal rather
// than derived: this assertion is the one place that spells out "the port
// targets 0.4.0-rc.1", so a future bump has to touch it deliberately.
const TARGET_DSH = '0.4.0-rc.1'

check(`every devDependency DSH package is pinned to ${TARGET_DSH}`, () => {
  if (devDsh.length === 0) throw new Error('no DSH devDependencies declared')
  const wrong = devDsh.filter(([, spec]) => spec !== TARGET_DSH)
  if (wrong.length > 0) {
    throw new Error(wrong.map(([name, spec]) => `${name}@${spec}`).join(', '))
  }
})

check(`every DSH peer range names ${TARGET_DSH}`, () => {
  if (peerDsh.length === 0) throw new Error('no DSH peerDependencies declared')
  // A caret on a prerelease admits only that minor's prereleases and its
  // release (`^0.4.0-rc.1` => 0.4.x), which is exactly the intended contract:
  // a plugin built against 0.4.0-rc.1 must not install onto 0.3.x.
  const wrong = peerDsh.filter(([, spec]) => spec !== `^${TARGET_DSH}`)
  if (wrong.length > 0) {
    throw new Error(wrong.map(([name, spec]) => `${name}@${spec}`).join(', '))
  }
})

check('the peer set is a subset of the versions this repo develops against', () => {
  const devNames = new Set(devDsh.map(([name]) => name))
  const undeveloped = peerDsh.map(([name]) => name).filter(name => !devNames.has(name))
  if (undeveloped.length > 0) {
    throw new Error(`declared as a peer but never installed for tests: ${undeveloped.join(', ')}`)
  }
})

check(`the installed tree matches the pins (${TARGET_DSH})`, () => {
  const missing = devDsh.map(([name]) => name).filter(name => installedVersion(name) === undefined)
  if (missing.length > 0) throw new Error(`not installed: ${missing.join(', ')} (run pnpm install)`)
  const drifted = devDsh
    .map(([name]) => [name, installedVersion(name)])
    .filter(([, version]) => version !== TARGET_DSH)
  if (drifted.length > 0) {
    throw new Error(drifted.map(([name, version]) => `${name} installed at ${version}`).join(', '))
  }
})

check('cordis is the release DSH itself peers on', () => {
  // DSH 0.4.0-rc.1 declares `@deepseek-ai/cordis: ~4.3.0` on every client
  // package. Two cordis copies in one runtime is not a degradation: the slot and
  // service registries are per-instance, so a mismatch means `inject` never
  // resolves. The peer must therefore be a tilde on the same minor DSH uses.
  const expected = '~4.3.0'
  const declared = pkg.peerDependencies?.['@deepseek-ai/cordis']
  if (declared !== expected) throw new Error(`peer cordis is ${declared}, expected ${expected}`)
  const installed = installedVersion('@deepseek-ai/cordis')
  if (installed !== '4.3.0') throw new Error(`cordis installed at ${installed}, expected 4.3.0`)
})

check('React and Better Sidebar match the RC web profile', () => {
  for (const [name, version, peer] of [
    ['react', '19.3.1', '^19.3.1'],
    ['dsh-better-sidebar', '0.36.0', '>=0.36.0'],
  ]) {
    if (pkg.peerDependencies[name] !== peer || installedVersion(name) !== version) {
      throw new Error(`${name} must declare ${peer} and be tested at ${version}`)
    }
  }
})

check('no DSH package rides in as a runtime dependency', () => {
  // Only the browser bundle's own libraries may be `dependencies`: a DSH package
  // there would be installed a second time, beside the host's copy, which is the
  // same duplicate-registry failure the peer checks above exist to prevent.
  const runtimeDsh = Object.keys(pkg.dependencies ?? {}).filter(isDsh)
  if (runtimeDsh.length > 0) throw new Error(`DSH packages in dependencies: ${runtimeDsh.join(', ')}`)
})

check('the host and client halves agree on which DSH packages exist', () => {
  // `dsh.client.inject` names boot-graph rows by package name; a name that is
  // not installed is a row that can never arrive, which stalls the client half
  // the same way a bad service inject does. This catches a rename on either
  // side that the peer list (which is keyed by what the code imports) misses.
  const inject = pkg.dsh?.client?.inject ?? []
  if (!Array.isArray(inject) || inject.length === 0) throw new Error('dsh.client.inject is empty')
  const external = pkg.dsh?.client?.external ?? []
  const absent = [...inject, ...external]
    .filter(spec => spec.startsWith('@deepseek-ai/') || spec === 'dsh-better-sidebar')
    .filter(spec => installedVersion(spec) === undefined)
  if (absent.length > 0) {
    throw new Error(`declared in dsh.client but not installed: ${absent.join(', ')}`)
  }
})

console.log(failures === 0 ? '\nALL DEPENDENCY MATRIX CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exitCode = failures === 0 ? 0 : 1
