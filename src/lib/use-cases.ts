// The use-case index shared by the header, the home page and /use-cases.
// Each entry names a job; the page behind it carries the receipts.

export interface UseCase {
  slug: string
  title: string
  job: string
  summary: string
  icon: string
}

export const useCases: UseCase[] = [
  {
    slug: '/use-cases/constrained-decoding',
    title: 'Constrained decoding',
    job: 'LLM serving & structured outputs',
    summary:
      'Grammar-valid token masks from the same checksummed artifact, on the llguidance-compatible wire — with the quiet-host and loaded-host numbers published side by side.',
    icon: 'target',
  },
  {
    slug: '/use-cases/editors-and-lsp',
    title: 'Editors & LSP',
    job: 'Keystroke-scale incremental parsing',
    summary:
      'An edit-aware session that reparses the delta, certifies the tree against a from-scratch parse, and returns a resync-carrying recovery envelope when the document is broken.',
    icon: 'code',
  },
  {
    slug: '/use-cases/standards-and-models',
    title: 'Standards & document models',
    job: 'EXPRESS, ISO, Metanorma & lutaml',
    summary:
      'One grammar language for the spec and the code: typed bindings, a canonical cross-runtime identity, a reverse writer, and ABNF/EBNF export from the sealed artifact.',
    icon: 'book',
  },
  {
    slug: '/use-cases/multi-runtime-services',
    title: 'Multi-runtime services',
    job: 'Rust, Python, Ruby, TypeScript — one tree',
    summary:
      'Compile once, load the same checksummed artifact in every runtime, and get byte-identical trees and the same canonical value hash. C ABI included.',
    icon: 'layers',
  },
  {
    slug: '/use-cases/browser-and-edge',
    title: 'Browser & edge',
    job: 'WASM in the browser and on Workers',
    summary:
      'The same verified wasm binary parses locally in the browser, in Node, and on Cloudflare Workers — with the shape binary wire and the named residuals in view.',
    icon: 'globe',
  },
  {
    slug: '/use-cases/migrating',
    title: 'Migrating',
    job: 'From Parslet, Pest, ANTLR or tree-sitter',
    summary:
      'A Parslet-compatibility layer, a ledger-tracked ANTLR grammars-v4 port, Rust migration guides, and the honest comparison tables with the losses kept in.',
    icon: 'sync',
  },
]
