import { defineConfig } from 'astro/config'
import vue from '@astrojs/vue'
import sitemap from '@astrojs/sitemap'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  site: 'https://www.parsanol.org',
  // Legacy Vue SPA routes whose content moved to a new URL. The five
  // restored guide routes (/migration, /rust, /rust-comparison,
  // /rust-migration, /ruby-comparison) are real pages again.
  redirects: {
    '/ruby': '/ruby-bindings',
    '/guides/captures': '/captures-guide',
    '/guides/feature-comparison': '/feature-comparison',
  },
  integrations: [vue(), sitemap()],
  vite: { plugins: [tailwindcss()] },
})
