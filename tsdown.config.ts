import { readFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import type { UserConfig } from 'tsdown'
import { transform } from 'lightningcss'

/**
 * The package name, read from package.json rather than duplicated here.
 *
 * It is not cosmetic: the Web module system keys a plugin bundle by this exact
 * string, so a bundle registering under a stale id fails at load with
 * `loaded without registering "<id>" via __ModuleLoader__.load`
 * (packages/client/modules/src/client/system.ts). Reading the manifest makes a
 * rename impossible to half-apply.
 */
const PACKAGE_NAME: string = JSON.parse(
  await readFile(new URL('./package.json', import.meta.url), 'utf8'),
).name
const CSS_VIRTUAL_PREFIX = `\0${PACKAGE_NAME}-css:`
const CSS_VIRTUAL_SUFFIX = '.mjs'
const CLIENT_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  // Platform seed words resolved by the Web module system at runtime (the same
  // list the shell hands `createClientModuleSystem`). Primitives supplies the
  // FileTypeIcon/HoverCard/chevrons the native deliverables card renders, so
  // reusing them is what keeps this card visually identical to the built-in one.
  '@deepseek-ai/dsh-client-ui-primitives',
] as const

/**
 * Drop the trailing `sourceMappingURL` comment from emitted bundles.
 *
 * `lib/client.js.map` is deliberately NOT in `package.json#files` (it is 700 KB
 * of `sourcesContent` for sources that are not published either), but the
 * bundler still ends every bundle with a comment pointing at it — so a browser's
 * devtools, opening the published package, fetches a file that is not there. The
 * map is still written next to the bundle for this repository's own debugging
 * (`lib/` is committed); only the dangling reference goes.
 */
function stripSourceMapComment() {
  return {
    name: 'dsh-file-review-tab-strip-sourcemap-comment',
    generateBundle(_options: unknown, bundle: Record<string, { type: string; code?: string }>) {
      for (const file of Object.values(bundle)) {
        if (file.type !== 'chunk' || file.code === undefined) continue
        const stripped = file.code.replace(/\n*\/\/# sourceMappingURL=\S*\s*$/u, '\n')
        if (stripped !== file.code) file.code = stripped
      }
    },
  }
}

/** Compile CSS Modules into package-owned style elements understood by the Web plugin loader. */
function cssModulesPlugin() {
  return {
    name: 'dsh-file-review-tab-css-modules',
    resolveId(source: string, importer: string | undefined) {
      if (!source.endsWith('.module.css')) return null
      const file = importer === undefined ? source : resolve(dirname(importer), source)
      return CSS_VIRTUAL_PREFIX + file + CSS_VIRTUAL_SUFFIX
    },
    async load(virtualId: string) {
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
      const file = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(file)
      const source = await readFile(file)
      const { code, exports } = transform({
        filename: file,
        code: source,
        cssModules: { pattern: '[hash]_[local]' },
        minify: true,
      })
      const classes: Record<string, string> = {}
      // lightningcss returns its CSS-module export table in a nondeterministic
      // key order (it varies on every call, even with identical input), so
      // emitting it as-is makes the bundle churn on every build. Sorting the
      // keys keeps `lib/client.js` byte-stable across rebuilds, which matters
      // because lib/ is committed and its artifact rev is derived from file
      // metadata.
      for (const local of Object.keys(exports ?? {}).sort()) {
        classes[local] = (exports ?? {})[local]!.name
      }
      const styleId = `${PACKAGE_NAME}/${basename(file)}`
      return [
        `const css = ${JSON.stringify(code.toString())};`,
        `const styleId = ${JSON.stringify(styleId)};`,
        'if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(styleId) + "]") === null) {',
        '  const style = document.createElement("style");',
        `  style.dataset.plugin = ${JSON.stringify(PACKAGE_NAME)};`,
        '  style.dataset.pluginCss = styleId;',
        '  style.textContent = css;',
        '  document.head.appendChild(style);',
        '}',
        `export default ${JSON.stringify(classes)};`,
      ].join('\n')
    },
  }
}

const config: UserConfig[] = [{
  name: PACKAGE_NAME,
  entry: ['src/index.ts', 'src/typert.host.ts', 'src/remote.ts'],
  outDir: 'lib',
  format: 'esm',
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  outputOptions: {
    chunkFileNames: '[name].js',
  },
  plugins: [stripSourceMapComment()],
}, {
  name: `${PACKAGE_NAME}/client`,
  entry: { client: 'src/client/index.tsx' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  dts: false,
  sourcemap: true,
  clean: false,
  // `diff` is imported for `diffArrays` alone, but its package declares no
  // `sideEffects`, so the bundler keeps every module it ships (the word-level
  // differ included). Declaring the modules side-effect free lets the unused
  // ones go; the CSS modules keep their exports in use, so their style
  // injection is untouched.
  treeshake: { moduleSideEffects: false },
  deps: {
    neverBundle: [...CLIENT_EXTERNALS],
    alwaysBundle: ['diff', 'zod'],
    onlyBundle: ['diff', 'zod'],
  },
  plugins: [cssModulesPlugin(), stripSourceMapComment()],
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_NAME)}, factory: (require) => {`,
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}]

export default config
