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
    // Per-train and per-version news posts folded into their digests. A
    // published URL is forever: these resolve to the digest that replaced
    // them. The digest pages carry no heading anchors, so the targets are
    // the digest itself rather than a fragment.
    '/news/train-1-8': '/news/engine-1-8-0-to-1-8-20-trains',
    '/news/train-1-8-4': '/news/engine-1-8-0-to-1-8-20-trains',
    '/news/train-1-8-5': '/news/engine-1-8-0-to-1-8-20-trains',
    '/news/train-1-8-6-reversal': '/news/engine-1-8-0-to-1-8-20-trains',
    '/news/train-1-8-8-trie-band': '/news/engine-1-8-0-to-1-8-20-trains',
    '/news/train-1-8-9-probe-frontier': '/news/engine-1-8-0-to-1-8-20-trains',
    '/news/train-1-8-10-resume-splice-load': '/news/engine-1-8-0-to-1-8-20-trains',
    '/news/train-1-8-11-mask-gap': '/news/engine-1-8-0-to-1-8-20-trains',
    '/news/train-1-8-12-mask-32k': '/news/engine-1-8-0-to-1-8-20-trains',
    '/news/train-1-8-14-state-atoms': '/news/engine-1-8-0-to-1-8-20-trains',
    '/news/train-1-8-15-18-surface': '/news/engine-1-8-0-to-1-8-20-trains',
    '/news/engine-1-8-19-1-8-20-trains': '/news/engine-1-8-0-to-1-8-20-trains',
    '/news/ruby-1.0.0': '/news/ruby-1-0-to-1-2-bindings',
    '/news/ruby-1.0.2': '/news/ruby-1-0-to-1-2-bindings',
    '/news/ruby-1.1.0': '/news/ruby-1-0-to-1-2-bindings',
    '/news/ruby-1.2.2': '/news/ruby-1-0-to-1-2-bindings',
  },
  integrations: [vue(), sitemap()],
  vite: { plugins: [tailwindcss()] },
})
