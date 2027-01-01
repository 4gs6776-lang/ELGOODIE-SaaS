// =====================================================================
// GOODIE MEDHUB V2 — QA harness vite config (development only)
//
// Separate from vite.config.js on purpose:
//   - the PRODUCTION build (npm run build / vite.config.js) is untouched
//   - this config exists to serve qa.html with the supabase mock aliased
//     in, so the real dashboard components can render against synthetic
//     fixtures for screenshots and fallback-ladder testing
//
// Usage:  npx vite --config vite.qa.config.js   →  http://localhost:5177/qa.html
// =====================================================================
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
const REAL_CLIENT = path.resolve(root, 'src/lib/supabaseClient.js')
const MOCK_CLIENT = path.resolve(root, 'src/qa/mockSupabase.js')

// A resolveId plugin is the reliable way to swap the client: the app
// imports it with relative specifiers ('./supabaseClient',
// '../../lib/supabaseClient'), which a plain alias cannot match.
const qaMockSupabase = {
  name: 'qa-mock-supabase',
  enforce: 'pre',
  resolveId(source, importer) {
    if (!importer || !source.includes('supabaseClient')) return null
    const candidate = source.endsWith('.js') ? source : `${source}.js`
    const resolved = path.resolve(path.dirname(importer), candidate)
    if (resolved === REAL_CLIENT) return MOCK_CLIENT
    return null
  },
}

export default defineConfig({
  plugins: [react(), qaMockSupabase],
  server: {
    port: 5177,
    strictPort: true,
    host: '127.0.0.1',
  },
  // Scan only the harness entry — index.html imports src/main.jsx which
  // needs the PWA virtual module, and the harness never loads it.
  optimizeDeps: {
    entries: ['src/qa/main.jsx'],
  },
  // No PWA plugin in the harness — the service worker would fight the
  // screenshot runner.
})
