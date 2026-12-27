import { readFileSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import { marked } from 'marked'
import { emitNewsml, validateOutput } from 'newsmlg2'

const spoke = parseYaml(readFileSync('spoke.yaml', 'utf8'))
const manifest = JSON.parse(readFileSync(spoke.contentDir, 'utf8'))

const blocksToMarkdown = (blocks = []) =>
  blocks
    .map((b) => {
      if (b.type === 'paragraph') return b.text
      if (b.type === 'heading') return `${'#'.repeat(b.level || 2)} ${b.text}`
      if (b.type === 'code') return `\`\`\`${b.language || ''}\n${b.text}\n\`\`\``
      if (b.type === 'list') return (b.items ?? []).map((item) => `- ${item}`).join('\n')
      if (b.type === 'table') {
        const headers = b.headers ?? []
        const sep = headers.map(() => '---')
        const rows = (b.rows ?? []).map((r) => `| ${r.join(' | ')} |`)
        return [`| ${headers.join(' | ')} |`, `| ${sep.join(' | ')} |`, ...rows].join('\n')
      }
      return ''
    })
    .filter(Boolean)
    .join('\n\n')

const base = spoke.base.replace(/\/$/, '')

const posts = manifest
  .map((entry) => ({
    date: String(entry.date).slice(0, 10),
    slug: entry.id,
    title: entry.title,
    format: 'md',
    ...(entry.summary ? { description: entry.summary } : {}),
    ...(entry.tags?.length ? { subjects: entry.tags.map((name) => ({ name })) } : {}),
    canonical: `${base}/news/${entry.id}/`,
    body: blocksToMarkdown(entry.content),
  }))
  .sort((a, b) => b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug))

const count = emitNewsml({
  spoke,
  posts,
  outDir: spoke.outDir,
  renderBody: (body) => marked.parse(body, { async: false }),
})

const errors = validateOutput(
  spoke.outDir,
  spoke.guidPrefix ? { guidPrefix: spoke.guidPrefix } : undefined,
)
if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}

console.log(`Emitted ${count} NewsML-G2 items to ${spoke.outDir}`)
