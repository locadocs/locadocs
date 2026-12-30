import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { createServer, defineConfig, type Connect } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

// One source for dev, preview and Cloudflare Pages. Isolation forces every engine onto our own origin.
const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Strict-Transport-Security': 'max-age=86400',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
}
// Telemetry worker URL, e.g. https://locadocs-t.<you>.workers.dev. Set VITE_T_URL in Cloudflare Pages env; empty turns telemetry off.
const tOrigin = process.env.VITE_T_URL ? ` ${new URL(process.env.VITE_T_URL).origin}` : ''
const csp =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' blob: data:; connect-src 'self'" +
  tOrigin +
  " blob: data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
const cspReportOnly = "require-trusted-types-for 'script'"
// LibreOffice's Embind glue builds functions with eval; only its own iframe and threads under /lo/ get it.
const loCsp = csp.replace("'wasm-unsafe-eval'", "'wasm-unsafe-eval' 'unsafe-eval'").replace("frame-ancestors 'none'", "frame-ancestors 'self'")

const cspFor =
  (page: string): Connect.NextHandleFunction =>
  (req, res, next) => {
    const lo = req.url?.startsWith('/lo/')
    res.setHeader('Content-Security-Policy', lo ? loCsp : page)
    if (!lo) res.setHeader('Content-Security-Policy-Report-Only', cspReportOnly)
    next()
  }

const lines = (h: Record<string, string>) =>
  Object.entries(h)
    .map(([k, v]) => `  ${k}: ${v}`)
    .join('\n')
// Live origin, e.g. https://locadocs.pages.dev. Set SITE_URL in Cloudflare Pages env once deployed; empty skips URL tags and sitemap.
const site = process.env.SITE_URL?.replace(/\/$/, '') ?? ''

const swap = (name: string) => fileURLToPath(new URL(`src/viewers/${name}.ts`, import.meta.url))

// Gzip KB per download, by the start of its file name. The build fails above a limit, so a PR that makes the app heavier has to raise the number here.
const budget: Record<string, number> = {
  'first load': 66,
  'embedpdf.wasm': 3180,
  'embedpdf-worker.js': 256,
  // spare copies of that worker, for browsers that cannot start the first one
  'embedpdf-worker.source': 256,
  'inline-transport': 256,
  'avif_enc.wasm': 1115,
  'avif_enc_mt.wasm': 1130,
  'echarts.real': 210,
  'pdf.js': 176,
  'pptx.js': 152,
  'pdfkit.js': 102,
}
const other = 92

export default defineConfig({
  plugins: [
    svelte(),
    VitePWA({
      registerType: 'autoUpdate',
      // main.ts registers the worker: the injected <script src=registerSW.js> blocked every paint for 1 round trip
      injectRegister: false,
      manifest: false,
      workbox: {
        // Precache only the shell; viewer chunks and .wasm are cached on first use.
        // The CSS ships inside index.html.
        globPatterns: ['index.html', 'favicon.svg', 'assets/index-*.js'],
        // The Exact PDF iframe must get its own page and CSP, not the app shell.
        navigateFallbackDenylist: [/^\/lo\//],
        runtimeCaching: [
          { urlPattern: ({ url }) => url.pathname.startsWith('/assets/'), handler: 'CacheFirst', options: { cacheName: 'engines' } },
          // Engine files sit under a versioned folder, so they never change in place.
          { urlPattern: ({ url }) => url.pathname.startsWith('/lo/engine/'), handler: 'CacheFirst', options: { cacheName: 'lo-engine' } },
          { urlPattern: ({ url }) => url.pathname.startsWith('/lo/'), handler: 'StaleWhileRevalidate', options: { cacheName: 'lo' } },
        ],
      },
    }),
    {
      // Render App.svelte into index.html, so the page paints before the script and main.ts hydrates it without a repaint.
      name: 'prerender',
      apply: 'build',
      async transformIndexHtml(html) {
        const s = await createServer({
          configFile: false,
          plugins: [svelte()],
          // telemetry must stay off in Node, or the build itself would call the Worker
          define: { 'import.meta.env.VITE_T_URL': 'undefined' },
          server: { middlewareMode: true, ws: false, watch: null },
          appType: 'custom',
        })
        try {
          const [{ render }, { default: App }] = await Promise.all([s.ssrLoadModule('svelte/server'), s.ssrLoadModule('/src/App.svelte')])
          const { body } = await render(App, { props: { early: [] } })
          return html.replace('<div id="app"></div>', () => `<div id="app">${body}</div>`)
        } finally {
          await s.close()
        }
      },
    },
    {
      // Inline the shell CSS, so the prerendered page paints with the HTML alone: 1 round trip, no script.
      name: 'inline-css',
      transformIndexHtml: {
        order: 'post',
        handler: (html, ctx) => {
          for (const [name, a] of Object.entries(ctx.bundle ?? {}))
            if (a.type === 'asset' && /^assets\/index-.*\.css$/.test(name))
              html = html.replace(new RegExp(`<link rel="stylesheet"[^>]*href="/${name}"[^>]*>`), () => `<style>${a.source}</style>`)
          return html
        },
      },
    },
    {
      // Preloading starts the 2 shell fonts with the HTML instead of after layout, so the fallback font shows for less time.
      name: 'preload-fonts',
      transformIndexHtml: (_, ctx) =>
        Object.keys(ctx.bundle ?? {})
          .filter((f) => /zen-maru-gothic-latin-(400|700)-normal.*\.woff2$/.test(f))
          .map((f) => ({
            tag: 'link',
            attrs: { rel: 'preload', as: 'font', type: 'font/woff2', href: `/${f}`, crossorigin: true },
            injectTo: 'head' as const,
          })),
    },
    {
      // Starts the footer's run count with the HTML instead of after the script; telemetry.ts then reuses the response.
      name: 'preload-count',
      transformIndexHtml: () =>
        process.env.VITE_T_URL
          ? [{ tag: 'link', attrs: { rel: 'preload', as: 'fetch', href: process.env.VITE_T_URL, crossorigin: true }, injectTo: 'head' }]
          : [],
    },
    {
      // merge, split and images to PDF never draw text, SVG or colour names, so pdf-lib's font metrics, HTML parser and colour tables stay out of the build.
      name: 'slim-pdf-lib',
      apply: 'build',
      enforce: 'pre',
      resolveId: (id, from) =>
        from?.includes('/@cantoo/pdf-lib/') && /^(culori|html-entities|node-html-better-parser)$|^\.\/(Courier|Helvetica|Times|Symbol|Zapf).*\.json$/.test(id)
          ? '\0slim-pdf-lib'
          : null,
      load: (id) =>
        id === '\0slim-pdf-lib'
          ? `const out = () => { throw new Error('vite.config.ts leaves this part of pdf-lib out') }
export { out as default, out as parse, out as encode }
export const converter = () => out, NodeType = {}`
          : null,
    },
    {
      name: 'csp',
      configureServer: (s) => void s.middlewares.use(cspFor(csp)),
      // the built page has a script hash in its CSP, see inline-js
      configurePreviewServer: (s) =>
        void s.middlewares.use(cspFor(/^ {2}Content-Security-Policy: (.*)$/m.exec(readFileSync(`${s.config.build.outDir}/_headers`, 'utf8'))![1])),
    },
    {
      name: 'cloudflare-headers',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: '_headers',
          source: `/*\n${lines({ ...headers, 'Content-Security-Policy': csp })}\n/lo/*\n  ! Content-Security-Policy\n  Content-Security-Policy: ${loCsp}\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n/lo/engine/*\n  Cache-Control: public, max-age=31536000, immutable\n`,
        })
      },
    },
    {
      // Put the entry script in the page, so the app is ready after 1 round trip instead of 2. The CSP allows this exact text by its hash.
      // Lazy chunks import shared code from the entry file, so that file stays, as a list of names that reads them from the running page.
      name: 'inline-js',
      generateBundle: {
        // after Vite filled in the preload lists
        order: 'post',
        handler(_, bundle) {
          const chunks = Object.values(bundle).filter((o) => o.type === 'chunk')
          const entry = chunks.find((c) => c.isEntry)
          const page = bundle['index.html']
          const headers = bundle['_headers']
          const end = entry && /export\s*\{([^}]*)\};?\s*$/.exec(entry.code)
          if (!end || page?.type !== 'asset' || headers?.type !== 'asset')
            return this.error('inline-js: the entry script, index.html or _headers has a new shape')
          const code = (id: string) => this.getModuleInfo(id)?.code ?? ''
          // The list is read once, so a lazy chunk would keep the first value of a variable that changes later.
          const live = new Set(entry.moduleIds.flatMap((id) => [...code(id).matchAll(/export let (\w+)/g)].map((m) => m[1])))
          for (const id of chunks.filter((c) => c !== entry).flatMap((c) => c.moduleIds))
            for (const [, list] of code(id).matchAll(/import\s*\{([^}]*)\}/g))
              for (const name of list.split(',').map((n) => n.trim().split(' ')[0]))
                if (live.has(name)) this.error(`inline-js: ${id} imports ${name}, which changes while the app runs. Read it through a function.`)

          const names = end[1].split(',').map((n) => n.trim().split(' as '))
          const js = (entry.code.slice(0, end.index) + `globalThis.$l={${names.map(([a, b = a]) => `${b}:${a}`)}}`)
            .replace(/import\((["'`])\.\//g, 'import($1/assets/')
            .replace(/<(?=\/?script)/gi, '\\x3C')
          const lost = entry.dynamicImports.filter((f) => !js.includes(`/${f}`))
          if (lost.length) this.error(`inline-js: no path from the page to ${lost}`)
          entry.code = `export const{${names.map(([a, b = a]) => b)}}=globalThis.$l\n`
          const tag = /<script type="module"[^>]* src=[^>]*><\/script>/
          const html = String(page.source)
          if (!tag.test(html)) this.error('inline-js: no entry script tag in index.html')
          page.source = html
            .replace(tag, `<link rel="modulepreload" crossorigin href="/${entry.fileName}">`)
            .replace('</body>', () => `<script type="module">${js}</script></body>`)
          headers.source = String(headers.source).replace("'self' 'wasm", `'self' 'sha256-${createHash('sha256').update(js).digest('base64')}' 'wasm`)
        },
      },
    },
    {
      name: 'budget',
      generateBundle: {
        order: 'post',
        handler(_, bundle) {
          const kb = (o: (typeof bundle)[string]) => {
            const b = o.type === 'chunk' ? o.code : o.source
            return (/\.woff2?$/.test(o.fileName) ? b.length : gzipSync(b).length) / 1024
          }
          // what a first visit downloads: the page, its script with every static import, and the 2 preloaded fonts
          const first = new Set(['index.html', ...Object.keys(bundle).filter((f) => f.endsWith('.woff2'))])
          const add = (f: string) => {
            const o = bundle[f]
            if (first.has(f) || o?.type !== 'chunk') return
            first.add(f)
            o.imports.forEach(add)
          }
          for (const o of Object.values(bundle)) if (o.type === 'chunk' && o.isEntry) add(o.fileName)
          const sizes = new Map([['first load', [...first].reduce((n, f) => n + kb(bundle[f]), 0)]])
          for (const [f, o] of Object.entries(bundle))
            if (!first.has(f) && /\.(js|css|wasm)$/.test(f)) sizes.set(f.replace(/^.*\/|-[\w-]{8}(?=\.\w+$)/g, ''), kb(o))
          const limit = (name: string) => budget[Object.keys(budget).find((k) => name.startsWith(k)) ?? ''] ?? other
          const over = [...sizes]
            .filter(([name, size]) => size > limit(name))
            .map(([name, size]) => `\n  ${name}: ${size.toFixed(1)} KB gzip, limit ${limit(name)}`)
          if (over.length) this.error(`Too heavy, the limits are in vite.config.ts:${over.join('')}`)
        },
      },
    },
    {
      name: 'seo',
      transformIndexHtml: () =>
        site
          ? [
              { tag: 'link', attrs: { rel: 'canonical', href: `${site}/` }, injectTo: 'head' },
              { tag: 'meta', attrs: { property: 'og:url', content: `${site}/` }, injectTo: 'head' },
            ]
          : [],
      generateBundle() {
        // A top level 404.html turns off the Cloudflare Pages SPA fallback, so missing files like /.well-known/ard.json 404 instead of serving index.html.
        this.emitFile({
          type: 'asset',
          fileName: '404.html',
          source:
            '<!doctype html><html lang="en"><meta charset="utf-8"><title>Not found · locadocs</title><main><h1>Page not found</h1><p><a href="/">Open locadocs</a></p></main></html>\n',
        })
        this.emitFile({ type: 'asset', fileName: 'robots.txt', source: `User-agent: *\nAllow: /\n${site ? `Sitemap: ${site}/sitemap.xml\n` : ''}` })
        if (site)
          this.emitFile({
            type: 'asset',
            fileName: 'sitemap.xml',
            source: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${site}/</loc></url></urlset>\n`,
          })
      },
    },
  ],
  // Routing is hash only; no index.html fallback, same as Pages with 404.html.
  appType: 'mpa',
  // Heavy parts of the viewer libraries, swapped for what the browser already has or for a later import. Each file says why.
  resolve: {
    alias: [
      { find: /^echarts\/(core|charts|components|features|renderers)$/, replacement: swap('echarts') },
      { find: /^jszip$/, replacement: swap('zip') },
      { find: /^(entities|xmlbuilder)$/, replacement: swap('$1') },
    ],
  },
  // jSquash finds its .wasm and pthread worker via new URL(..., import.meta.url), which prebundling would break.
  // Prebundling would also give the PowerPoint renderer its own copy of echarts.ts, which loadCharts never fills.
  optimizeDeps: { exclude: ['@jsquash/avif', '@aiden0z/pptx-renderer'] },
  worker: { format: 'es' },
  // every browser that runs WebAssembly threads has modulepreload
  build: { modulePreload: { polyfill: false } },
  server: { headers },
  preview: { headers },
})
