import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from 'tailwindcss'
import autoprefixer from 'autoprefixer'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindConfig from './tailwind.config.js'
import { writeLicences } from './licences.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

/** Records which npm packages ended up in the page, so the licence texts match the build. */
function licences(): Plugin {
  return {
    name: 'droidwire-licences',
    apply: 'build',
    generateBundle(_options, bundle) {
      const dirs = new Set<string>()
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue
        for (const id of Object.keys(chunk.modules)) {
          const dir = id.replace(/^\0/, '').match(/^(.*\/node_modules\/(?:@[^/]+\/)?[^/?]+)/)?.[1]
          if (dir) dirs.add(dir)
        }
      }
      writeLicences([...dirs])
    },
  }
}

export default defineConfig({
  root: here,
  plugins: [react(), licences()],
  resolve: { alias: { '@droidwire/shared': path.resolve(here, 'src/shared/types') } },
  clearScreen: false,
  server: { port: 5198, strictPort: true },
  build: { target: 'safari15', outDir: 'dist', emptyOutDir: true },
  css: {
    postcss: {
      plugins: [
        tailwindcss({ ...tailwindConfig, content: [path.join(here, 'src/renderer/**/*.{ts,tsx}')] }),
        autoprefixer(),
      ],
    },
  },
})
