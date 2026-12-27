import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { parseNewsMessage, validateOutput } from 'newsmlg2'

const collectFiles = (dir, prefix = '') => {
  const files = new Map()
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      for (const [k, v] of collectFiles(full, rel)) files.set(k, v)
    } else {
      files.set(rel, readFileSync(full))
    }
  }
  return files
}

describe('NewsML-G2 spoke feed', () => {
  it('builds, validates, matches every /news/<id> page, and re-emits byte-identically', () => {
    execFileSync('npm', ['run', 'build'], { stdio: 'inherit' })

    const spoke = parseYaml(readFileSync('spoke.yaml', 'utf8'))
    const manifest = JSON.parse(readFileSync(spoke.contentDir, 'utf8'))
    const outDir = spoke.outDir
    const base = spoke.base.replace(/\/$/, '')

    const errors = validateOutput(outDir, spoke.guidPrefix ? { guidPrefix: spoke.guidPrefix } : undefined)
    assert.deepStrictEqual(errors, [], `validateOutput returned errors: ${errors.join('; ')}`)

    const feedXml = readFileSync(join(outDir, 'newsml.xml'), 'utf8')
    const message = parseNewsMessage(feedXml)
    assert.equal(message.items.length, manifest.length, 'one <newsItem> per manifest entry')

    const articleDirs = readdirSync(join(outDir, 'articles'))
    assert.equal(articleDirs.length, manifest.length, 'one article package per manifest entry')

    const itemsByCanonical = new Map(message.items.map((item) => [item.itemMeta.canonical, item]))

    for (const entry of manifest) {
      const expectedCanonical = `${base}/news/${entry.id}/`
      const item = itemsByCanonical.get(expectedCanonical)
      assert.ok(item, `missing <newsItem> with canonical ${expectedCanonical}`)
      assert.equal(item.itemMeta.canonical, expectedCanonical)

      const builtPage = join('dist', 'news', entry.id, 'index.html')
      assert.ok(existsSync(builtPage), `missing built page ${builtPage}`)

      const pkgDir = join(outDir, 'articles', `${String(entry.date).slice(0, 10)}-${entry.id}`)
      assert.ok(existsSync(join(pkgDir, 'newsml.xml')), `missing ${pkgDir}/newsml.xml`)
      assert.ok(existsSync(join(pkgDir, 'body.md')), `missing ${pkgDir}/body.md`)
    }

    const firstSnapshot = collectFiles(outDir)
    execFileSync('node', ['scripts/emit-newsml.mjs'], { stdio: 'inherit' })
    const secondSnapshot = collectFiles(outDir)

    assert.deepStrictEqual([...secondSnapshot.keys()], [...firstSnapshot.keys()])
    for (const [rel, buf] of firstSnapshot) {
      assert.ok(buf.equals(secondSnapshot.get(rel)), `non-deterministic output for ${rel}`)
    }
  })
})
