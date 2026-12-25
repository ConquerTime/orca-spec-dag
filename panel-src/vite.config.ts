import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Orca plugins load HTML panels from a local opaque origin: keep every asset
// relative, bundle all CSS/SVG locally, and emit only static files into plugin/panel.
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    outDir: '../plugin/panel',
    emptyOutDir: true,
    target: 'es2020',
    cssCodeSplit: false,
    assetsInlineLimit: 0,
    sourcemap: false,
    rollupOptions: {
      output: {
        inlineDynamicImports: true
      }
    }
  }
})
