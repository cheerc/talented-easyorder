import { defineConfig, type IndexHtmlTransformContext, type PluginOption } from 'vite'
import react from '@vitejs/plugin-react'

async function createPwaPlugin(): Promise<PluginOption> {
  const globalWithDirname = globalThis as { __dirname?: string }
  // Node 26 exposes "." here while Vite loads config; vite-plugin-pwa needs a real module path.
  if (globalWithDirname.__dirname === '.') {
    delete globalWithDirname.__dirname
  }

  const { VitePWA } = await import('vite-plugin-pwa')
  return VitePWA({
    registerType: 'autoUpdate',
    includeAssets: ['favicon.svg'],
    manifest: false, // use public/manifest.json
    workbox: {
      globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
      importScripts: ['retire-pos-network-cache.js'],
      // Firebase's same-origin OAuth endpoints must reach Hosting, not the SPA shell.
      navigateFallbackDenylist: [/^\/__\/auth\//],
    },
  })
}

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [
    react(),
    await createPwaPlugin(),
    // Ref: #361 — Strip CSP meta tag in dev mode so Vite's inline
    // React Refresh script is not blocked by script-src 'self'.
    {
      name: 'strip-csp-dev',
      transformIndexHtml(html: string, ctx: IndexHtmlTransformContext) {
        if (ctx.server) {
          return html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '');
        }
        return html;
      },
    },
  ],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('node_modules/react') || id.includes('node_modules/react-dom')) {
            return 'vendor-react';
          }
          if (id.includes('node_modules/zustand')) {
            return 'vendor-zustand';
          }
          if (id.includes('node_modules/firebase/app')) {
            return 'vendor-firebase-app';
          }
          if (id.includes('node_modules/firebase/auth')) {
            return 'vendor-firebase-auth';
          }
          // Ref: #321 — Firestore SDK (349KB) isolated into its own chunk.
          // Already lazy-loaded via dynamic import() in firebaseModules.ts.
          // This manualChunks entry ensures Vite doesn't merge it into the main bundle.
          if (id.includes('node_modules/firebase/firestore')) {
            return 'vendor-firebase-firestore';
          }
          if (id.includes('node_modules/firebase')) {
            return 'vendor-firebase-shared';
          }
          return undefined;
        },
      },
    },
  },
}))
