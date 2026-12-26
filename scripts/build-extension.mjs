import * as esbuild from 'esbuild'
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, cpSync, rmSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, '..')

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))

const esbuildBase = {
  bundle: true,
  minify: true,
  target: 'chrome120',
  logLevel: 'info',
}

// background service worker
await esbuild.build({
  ...esbuildBase,
  entryPoints: [join(root, 'src/background/backgroundService.ts')],
  outfile: join(root, 'dist/background.js'),
  format: 'iife',
  platform: 'browser',
})

await esbuild.build({
  ...esbuildBase,
  entryPoints: [join(root, 'src/content/rakutenContentScript.ts')],
  outfile: join(root, 'dist/content.js'),
  format: 'iife',
  platform: 'browser',
  define: { 'import.meta': '{}' },
})

await esbuild.build({
  ...esbuildBase,
  entryPoints: [join(root, 'src/content/rakutenInterceptCsv.ts')],
  outfile: join(root, 'dist/rakutenInterceptCsv.js'),
  format: 'iife',
  platform: 'browser',
  define: { 'import.meta': '{}' },
})

// manifest.json 生成
const distManifest = {
  ...manifest,
  version: pkg.version,
  background: {
    service_worker: 'background.js',
  },
  action: {
    ...manifest.action,
    default_popup: 'src/popup/index.html',
  },
  content_scripts: (manifest.content_scripts ?? []).map((cs, i) => {
    if (i === 0) {
      return { ...cs, js: ['content.js'] };
    }
    return { ...cs, js: cs.js.map((p) => p.split('/').pop()?.replace(/\.ts$/, '.js') ?? p) };
  }),
}
delete distManifest.$schema

writeFileSync(
  join(root, 'dist/manifest.json'),
  JSON.stringify(distManifest, null, 2),
  'utf8'
)
console.log('dist/manifest.json written')

// 拡張機能とChrome Web Storeで共通のアイコンをコピー
const sourceIcon = join(root, 'assets/chrome-web-store/store-icon-128.png')
const distIcon = join(root, 'dist/assets/chrome-web-store/store-icon-128.png')
mkdirSync(dirname(distIcon), { recursive: true })
copyFileSync(sourceIcon, distIcon)
console.log('shared store icon copied to dist/assets/chrome-web-store')

if (process.argv.includes('--test')) {
  const testDir = join(root, 'dist-test')
  rmSync(testDir, { recursive: true, force: true })
  cpSync(join(root, 'dist'), testDir, { recursive: true })
  distManifest.externally_connectable.matches.push('http://localhost/*')
  writeFileSync(join(testDir, 'manifest.json'), JSON.stringify(distManifest, null, 2))
}
