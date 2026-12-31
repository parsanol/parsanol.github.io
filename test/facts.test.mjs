import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Structural checks on the committed facts layer. The drift check against
// the checked-out receipts is scripts/generate-facts.mjs --check, run by
// scripts/site-conformance-check.mjs when the checkouts are present.
const data = JSON.parse(readFileSync('src/data/facts.json', 'utf8'))

describe('receipt-generated facts layer', () => {
  it('carries provenance on every fact', () => {
    assert.equal(data.schemaVersion, 1)
    assert.equal(data.generatedBy, 'scripts/generate-facts.mjs')
    assert.ok(Array.isArray(data.sources) && data.sources.length > 0, 'sources present')
    const entries = Object.entries(data.facts)
    assert.ok(entries.length > 100, `expected the full fact set, got ${entries.length}`)
    for (const [id, f] of entries) {
      assert.ok(f.value !== undefined && f.value !== null && f.value !== '', `${id}: value`)
      assert.equal(typeof f.unit, 'string', `${id}: unit is a string`)
      assert.ok(f.label && f.label.length > 0, `${id}: label`)
      assert.ok(f.repo && f.receipt && f.receiptUrl, `${id}: receipt provenance`)
      assert.match(f.date, /^\d{4}-\d{2}-\d{2}$/, `${id}: date is YYYY-MM-DD`)
      assert.match(
        f.receiptUrl,
        /^https:\/\/github\.com\/parsanol\//,
        `${id}: receipt URL points at the org`,
      )
      if (typeof f.value === 'number') {
        assert.ok(Number.isFinite(f.value), `${id}: finite number`)
      }
    }
  })

  it('sources are unique, dated and linked', () => {
    const ids = data.sources.map((s) => s.id)
    assert.equal(new Set(ids).size, ids.length, 'source ids unique')
    for (const s of data.sources) {
      assert.ok(s.repo && s.path && s.url, `${s.id}: repo/path/url`)
      assert.match(s.date, /^\d{4}-\d{2}-\d{2}$/, `${s.id}: date`)
      assert.match(s.url, /^https:\/\/github\.com\/parsanol\//, `${s.id}: url`)
    }
  })

  it('exposes the engine block and the headline facts the home page renders', () => {
    assert.equal(data.engine.version, data.facts['engine.version'].value)
    assert.match(data.engine.releaseCommit, /^[0-9a-f]{40}$/)
    assert.match(data.engine.measuredCommit, /^[0-9a-f]{40}$/)
    for (const id of [
      'raw-parse.vm-vs-tree-sitter',
      'raw-parse.parsanol-vm',
      'raw-parse.tree-sitter',
      'keystroke.doc3-ratio',
      'incremental.speedup-best',
      'memory.schema-normalized-ratio',
      'constrain.published-1.8.40.32k.parsanol',
      'constrain.engine-core.32k',
      'constrain.same-host.32k.vs-xgrammar',
      'wasm.raw-parse.speedup-p50',
      'load.packed-vs-tree-sitter',
    ]) {
      assert.ok(id in data.facts, `missing headline fact ${id}`)
    }
  })

  it('keeps the 2026-12-31 same-host losses in the data, not only the wins', () => {
    assert.equal(data.facts['load.packed-vs-tree-sitter'].value, 1.44)
    assert.equal(data.facts['constrain.same-host.32k.vs-xgrammar'].value, 1.78)
    assert.match(data.facts['load.packed-vs-tree-sitter'].unit, /slower/)
    assert.match(data.facts['constrain.same-host.32k.vs-xgrammar'].note, /loss/i)
  })
})
