#!/usr/bin/env node
// generate-facts.mjs — build src/data/facts.json from the dated receipts.
//
// Every number the site publishes comes from a committed receipt in one of
// the parsanol checkouts. This script reads those receipts, extracts the
// values with strict patterns (a changed or missing table fails loudly —
// never a silent nil), and writes a single committed facts file carrying the
// provenance of each value:
//
//   value, unit, label,
//   repo, receipt (path), receiptUrl,
//   date, engine, engineCommit, host, hostLoad, note
//
// Usage:
//   node scripts/generate-facts.mjs            # write src/data/facts.json
//   node scripts/generate-facts.mjs --check    # fail when the committed
//                                              # facts.json is stale against
//                                              # the checked-out receipts
//
// Checkout locations (env first, then the CI layout ./<checkout>, then a
// sibling of the repository root):
//   PARSANOL_RS_DIR        parsanol-rs        (required)
//   PARSANOL_TS_DIR        parsanol-ts        (required)
//   PARSANOL_PY_DIR        parsanol-python    (required)
//   PARSANOL_GRAMMARS_DIR  grammars           (required)
//
// Exit codes: 0 ok / current, 1 stale (--check), 2 usage or missing source.

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT_FILE = join(ROOT, 'src/data/facts.json')

class FactsError extends Error {}

function fail(message) {
  throw new FactsError(message)
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const args = process.argv.slice(2)
let checkOnly = false
for (const arg of args) {
  if (arg === '--check') checkOnly = true
  else if (arg === '--help' || arg === '-h') {
    console.log(
      'Usage: node scripts/generate-facts.mjs [--check]\n' +
        '  (no flags)  write src/data/facts.json from the checked-out receipts\n' +
        '  --check     exit 1 when src/data/facts.json disagrees with the receipts\n' +
        'Checkouts: PARSANOL_RS_DIR, PARSANOL_TS_DIR, PARSANOL_PY_DIR, PARSANOL_GRAMMARS_DIR\n' +
        '           (defaults: ./parsanol-rs, ./parsanol-ts, ./parsanol-python, ./grammars)',
    )
    process.exit(0)
  } else {
    console.error(`generate-facts: unknown argument: ${arg}`)
    process.exit(2)
  }
}

// ---------------------------------------------------------------------------
// Checkout resolution
// ---------------------------------------------------------------------------

function resolveCheckout(envName, defaultDir) {
  const candidates = []
  if (process.env[envName]) candidates.push(resolve(process.env[envName]))
  candidates.push(resolve(ROOT, defaultDir))
  candidates.push(resolve(ROOT, '..', defaultDir))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  fail(
    `missing checkout for ${envName}: looked in ${candidates.join(', ')} ` +
      `(set ${envName} to a parsanol checkout at the receipted commit)`,
  )
}

const DIRS = {
  rs: resolveCheckout('PARSANOL_RS_DIR', 'parsanol-rs'),
  ts: resolveCheckout('PARSANOL_TS_DIR', 'parsanol-ts'),
  py: resolveCheckout('PARSANOL_PY_DIR', 'parsanol-python'),
  grammars: resolveCheckout('PARSANOL_GRAMMARS_DIR', 'grammars'),
}

// ---------------------------------------------------------------------------
// Receipt reading and strict extraction helpers
// ---------------------------------------------------------------------------

function readFile(dirKey, relPath) {
  const full = join(DIRS[dirKey], relPath)
  if (!existsSync(full)) {
    fail(`receipt not found: ${relPath} (under ${DIRS[dirKey]})`)
  }
  return readFileSync(full, 'utf8')
}

function mustMatch(text, re, what) {
  const m = text.match(re)
  if (!m) fail(`could not extract ${what}`)
  return m
}

function mustNum(text, re, what) {
  const m = mustMatch(text, re, what)
  const n = Number(m[1].replace(/,/g, ''))
  if (!Number.isFinite(n)) fail(`extracted a non-number for ${what}: "${m[1]}"`)
  return n
}

// Strip markdown emphasis/code ticks from a table cell.
function clean(cell) {
  return String(cell).replace(/\*\*/g, '').replace(/`/g, '').trim()
}

// All markdown table rows in a document, as arrays of raw cell strings.
function tableRows(md) {
  const rows = []
  for (const line of md.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue
    const cells = trimmed.slice(1, -1).split('|').map((c) => c.trim())
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue
    rows.push(cells)
  }
  return rows
}

// Exactly one table row for which predicate(row) is true.
function pickRow(md, predicate, what) {
  const matches = tableRows(md).filter(predicate)
  if (matches.length !== 1) {
    fail(`expected exactly 1 table row for ${what}, found ${matches.length}`)
  }
  return matches[0]
}

// First decimal in a cleaned cell, asserting the cell starts with it.
function leadingDecimal(cell, what) {
  const s = clean(cell)
  const m = s.match(/^([0-9]+(?:\.[0-9]+)?)/)
  if (!m) fail(`expected a number for ${what}, got cell "${cell}"`)
  return Number(m[1])
}

// A value inside parentheses like "(0.583 µs)" or "(90.0x)".
function parenDecimal(cell, re, what) {
  const m = mustMatch(clean(cell), re, what)
  return Number(m[1])
}

// A range like "46–52" / "46-52" as the canonical string.
function rangeString(cell, unit, what) {
  const s = clean(cell)
  const m = s.match(/([0-9]+(?:\.[0-9]+)?)\s*[–-]\s*([0-9]+(?:\.[0-9]+)?)/)
  if (!m) fail(`expected a range for ${what}, got cell "${cell}"`)
  const range = `${m[1]}–${m[2]}`
  return unit ? `${range} ${unit}` : range
}

// ---------------------------------------------------------------------------
// Source descriptors (repo / path / date / engine pin)
// ---------------------------------------------------------------------------

function blobUrl(repo, path) {
  return `https://github.com/parsanol/${repo}/blob/main/${path}`
}

// ---------------------------------------------------------------------------
// Facts registry
// ---------------------------------------------------------------------------

const facts = {}
const sources = []

function registerSource(src) {
  sources.push({
    id: src.id,
    repo: src.repo,
    path: src.path,
    url: src.url,
    date: src.date,
    engine: src.engine ?? null,
    engineCommit: src.engineCommit ?? null,
    host: src.host ?? null,
    hostLoad: src.hostLoad ?? null,
  })
  return src
}

function addFact(id, src, value, unit, label, opts = {}) {
  if (facts[id]) fail(`duplicate fact id: ${id}`)
  if (value === undefined || value === null || value === '') {
    fail(`empty value for fact ${id}`)
  }
  const entry = {
    value,
    unit,
    label,
    repo: src.repo,
    receipt: src.path,
    receiptUrl: src.url,
    date: src.date,
    engine: opts.engine ?? src.engine ?? null,
    engineCommit: opts.engineCommit ?? src.engineCommit ?? null,
    host: src.host ?? null,
    hostLoad: opts.hostLoad ?? src.hostLoad ?? null,
  }
  if (opts.note) entry.note = opts.note
  facts[id] = entry
}

// ---------------------------------------------------------------------------
// 1. Engine release: Cargo.toml + ENGINE-COMPAT.json (parsanol-rs)
// ---------------------------------------------------------------------------

const cargoToml = readFile('rs', 'Cargo.toml')
const workspaceVersion = mustMatch(
  cargoToml,
  /\[workspace\.package\][\s\S]*?\nversion\s*=\s*"([^"]+)"/,
  'workspace.package version from parsanol-rs Cargo.toml',
)[1]

const engineCompat = JSON.parse(readFile('rs', 'ENGINE-COMPAT.json'))
for (const key of [
  'engine_commit',
  'crates',
  'wasm',
  'npm',
  'rubygems',
  'pypi',
  'released_at',
]) {
  if (typeof engineCompat[key] !== 'string' || engineCompat[key].length === 0) {
    fail(`ENGINE-COMPAT.json is missing string field "${key}"`)
  }
}
if (engineCompat.crates !== workspaceVersion) {
  fail(
    `ENGINE-COMPAT.json crates (${engineCompat.crates}) disagrees with Cargo.toml version (${workspaceVersion})`,
  )
}
const releaseDate = engineCompat.released_at.slice(0, 10)

const srcCompat = registerSource({
  id: 'rs-engine-compat',
  repo: 'parsanol-rs',
  path: 'ENGINE-COMPAT.json',
  url: blobUrl('parsanol-rs', 'ENGINE-COMPAT.json'),
  date: releaseDate,
  engine: workspaceVersion,
  engineCommit: engineCompat.engine_commit,
})

const srcCargo = registerSource({
  id: 'rs-cargo-toml',
  repo: 'parsanol-rs',
  path: 'Cargo.toml',
  url: blobUrl('parsanol-rs', 'Cargo.toml'),
  date: releaseDate,
  engine: workspaceVersion,
  engineCommit: engineCompat.engine_commit,
})

addFact(
  'engine.version',
  srcCargo,
  workspaceVersion,
  '',
  'Parsanol engine version (workspace.package version)',
  { note: 'date is the release date recorded in ENGINE-COMPAT.json' },
)
addFact(
  'engine.release-commit',
  srcCompat,
  engineCompat.engine_commit,
  '',
  'Engine release commit (ENGINE-COMPAT.json engine_commit)',
)
addFact('engine.crates', srcCompat, engineCompat.crates, '', 'crates.io crate version')
addFact('engine.npm', srcCompat, engineCompat.npm, '', 'npm package version')
addFact('engine.pypi', srcCompat, engineCompat.pypi, '', 'PyPI wheel version')
addFact(
  'engine.rubygems',
  srcCompat,
  engineCompat.rubygems,
  '',
  'RubyGems gem version',
)
addFact('engine.wasm', srcCompat, engineCompat.wasm, '', 'wasm build version')
addFact(
  'engine.released-at',
  srcCompat,
  engineCompat.released_at,
  '',
  'Release timestamp',
)

// ---------------------------------------------------------------------------
// 2. Same-host head-to-head, engine 1.8.41 (parsanol-rs)
// ---------------------------------------------------------------------------

const sameHostPath =
  'benchmarks/published/results/2026-12-31-same-host-headtohead-1.8.41.md'
const sameHost = readFile('rs', sameHostPath)

const sameHostCommit = mustMatch(
  sameHost,
  /engine commit \(this worktree[^|]*\|\s*`([0-9a-f]{40})`/,
  'same-host engine commit',
)[1]
const sameHostEngine = mustMatch(
  sameHost,
  /\| parsanol engine \(this worktree[^|]*\|\s*([0-9.]+)/,
  'same-host engine version',
)[1]
const sameHostCpu = mustMatch(sameHost, /\| CPU \| ([^|]+) \|/, 'same-host CPU')[1].trim()
const sameHostOs = mustMatch(sameHost, /\| OS \| ([^|]+) \|/, 'same-host OS')[1].trim()
const sameHostLoadStart = mustMatch(
  sameHost,
  /\| load average at session start \(1\/5\/15 min\) \| ([^|]+) \|/,
  'same-host session-start load',
)[1].trim()
const sameHostLanes = mustMatch(
  sameHost,
  /\| load average \(1-min\) during the lanes \| ([^|]+) \|/,
  'same-host lane load',
)[1].trim()

function laneLoad(lane) {
  const m = sameHostLanes.match(new RegExp(`(?:^|, )${lane} ([0-9.]+–[0-9.]+)`))
  if (!m) fail(`same-host receipt: no load range for lane "${lane}"`)
  return `load ${m[1]} (1-min) during the ${lane} lane; session start ${sameHostLoadStart}`
}

const srcSameHost = registerSource({
  id: 'rs-same-host-1.8.41',
  repo: 'parsanol-rs',
  path: sameHostPath,
  url: blobUrl('parsanol-rs', sameHostPath),
  date: '2026-12-31',
  engine: sameHostEngine,
  engineCommit: sameHostCommit,
  host: `${sameHostCpu}, ${sameHostOs} (shared receipt host; recorded, not controlled)`,
  hostLoad: sameHostLanes,
})

addFact(
  'engine.measured-commit',
  srcSameHost,
  sameHostCommit,
  '',
  'Engine commit measured by the 2026-12-31 same-host head-to-head',
  { hostLoad: laneLoad('parse') },
)

// --- Axis 1: raw parse throughput -----------------------------------------

const parseRow = (firstCell) =>
  pickRow(
    sameHost,
    (r) => clean(r[0]) === firstCell,
    `same-host raw-parse row "${firstCell}"`,
  )

const parseVm = parseRow('parsanol VM (rust)')
const parseInterp = parseRow('parsanol interpreter (rust, compiled front door)')
const parseTs = parseRow('tree-sitter (rust binding, C automaton)')
const parseLark = parseRow('Lark LALR (python)')
const parseAntlr = parseRow('ANTLR 4.13 (python3 target)')

const parseLoad = laneLoad('parse')
const vmVsTs = mustNum(
  sameHost,
  /Verdict \(VM vs tree-sitter\): win\*\* — [\s\S]*?: ([\d.]+)× faster/,
  'VM vs tree-sitter verdict ratio',
)
const interpVsTs = mustNum(
  sameHost,
  /Verdict \(interpreter vs tree-sitter\): win\*\* — ([\d.]+)× faster/,
  'interpreter vs tree-sitter verdict ratio',
)
const vmVsLark = mustNum(
  sameHost,
  /Verdict \(VM vs Lark\): win\*\* — ([\d.]+)× faster/,
  'VM vs Lark verdict ratio',
)
const vmVsAntlr = mustNum(
  sameHost,
  /Verdict \(VM vs ANTLR\): win\*\* — ([\d.]+)× faster/,
  'VM vs ANTLR verdict ratio',
)
const corpusBytes = mustNum(
  sameHost,
  /Axis 1 — raw parse throughput \(JSON corpus, ([\d,]+) B\)/,
  'raw-parse corpus byte count',
)

const sameHostNote =
  'Same-host session 2026-12-31: every competitor and both parsanol engines measured in one pass.'

addFact(
  'raw-parse.corpus-bytes',
  srcSameHost,
  corpusBytes,
  'B',
  'JSON corpus parsed by every engine (4 documents, byte-identical inputs)',
  { hostLoad: parseLoad, note: sameHostNote },
)
addFact(
  'raw-parse.parsanol-vm',
  srcSameHost,
  leadingDecimal(parseVm[1], 'parsanol VM µs/B'),
  'µs/B',
  'Parsanol VM (Rust) raw parse, min-of-15 per document',
  { hostLoad: parseLoad, note: sameHostNote },
)
addFact(
  'raw-parse.parsanol-interpreter',
  srcSameHost,
  leadingDecimal(parseInterp[1], 'parsanol interpreter µs/B'),
  'µs/B',
  'Parsanol interpreter (Rust, compiled front door) raw parse',
  { hostLoad: parseLoad, note: sameHostNote },
)
addFact(
  'raw-parse.tree-sitter',
  srcSameHost,
  leadingDecimal(parseTs[1], 'tree-sitter µs/B'),
  'µs/B',
  'tree-sitter (Rust binding, C automaton) raw parse',
  { hostLoad: parseLoad, note: sameHostNote },
)
addFact(
  'raw-parse.lark',
  srcSameHost,
  leadingDecimal(parseLark[1], 'Lark µs/B'),
  'µs/B',
  'Lark LALR (Python) raw parse',
  { hostLoad: parseLoad, note: sameHostNote },
)
addFact(
  'raw-parse.antlr',
  srcSameHost,
  leadingDecimal(parseAntlr[1], 'ANTLR µs/B'),
  'µs/B',
  'ANTLR 4.13 (python3 target) raw parse',
  { hostLoad: parseLoad, note: sameHostNote },
)
addFact(
  'raw-parse.vm-vs-tree-sitter',
  srcSameHost,
  vmVsTs,
  '×',
  'Parsanol VM vs tree-sitter raw parse (faster)',
  { hostLoad: parseLoad, note: 'Verdict: win.' },
)
addFact(
  'raw-parse.interpreter-vs-tree-sitter',
  srcSameHost,
  interpVsTs,
  '×',
  'Parsanol interpreter vs tree-sitter raw parse (faster)',
  { hostLoad: parseLoad, note: 'Verdict: win.' },
)
addFact(
  'raw-parse.vm-vs-lark',
  srcSameHost,
  vmVsLark,
  '×',
  'Parsanol VM vs Lark raw parse (faster)',
  { hostLoad: parseLoad, note: 'Verdict: win.' },
)
addFact(
  'raw-parse.vm-vs-antlr',
  srcSameHost,
  vmVsAntlr,
  '×',
  'Parsanol VM vs ANTLR raw parse (faster)',
  { hostLoad: parseLoad, note: 'Verdict: win.' },
)

// --- Axis 2: keystroke-scale incremental editing ---------------------------

const keystrokeLoad = laneLoad('keystroke')
const keystrokeRow = (doc, engine) =>
  pickRow(
    sameHost,
    (r) => clean(r[0]).startsWith(doc) && clean(r[1]) === engine,
    `same-host keystroke row ${doc} / ${engine}`,
  )

const ksDoc0P = keystrokeRow('doc0 (', 'parsanol')
const ksDoc0Ts = keystrokeRow('doc0 (', 'tree-sitter')
const ksDoc3P = keystrokeRow('doc3 (', 'parsanol')
const ksDoc3Ts = keystrokeRow('doc3 (', 'tree-sitter')

const ksDoc0Ratio = mustNum(
  sameHost,
  /Verdict \(doc0\): win\*\* — parsanol [\d.]+ µs vs tree-sitter [\d.]+ µs wall p50: ([\d.]+)× faster/,
  'doc0 keystroke verdict ratio',
)
const ksDoc3Ratio = mustNum(
  sameHost,
  /Verdict \(doc3\): win\*\* — parsanol [\d.]+ µs vs tree-sitter [\d.]+ µs wall p50: ([\d.]+)× faster/,
  'doc3 keystroke verdict ratio',
)
const ksDoc0Bytes = mustNum(
  clean(ksDoc0P[0]),
  /\(([\d,]+) B\)/,
  'doc0 byte count',
)
const ksDoc3Bytes = mustNum(
  clean(ksDoc3P[0]),
  /\(([\d,]+) B\)/,
  'doc3 byte count',
)
const ksIdentity = mustMatch(
  clean(ksDoc0P[6]),
  /^([0-9]+) \/ ([0-9]+) steps$/,
  'keystroke identity-failure cell',
)

addFact(
  'keystroke.doc0-bytes',
  srcSameHost,
  ksDoc0Bytes,
  'B',
  'doc0 document size (keystroke trace)',
  { hostLoad: keystrokeLoad, note: sameHostNote },
)
addFact(
  'keystroke.doc0-parsanol',
  srcSameHost,
  leadingDecimal(ksDoc0P[3], 'doc0 parsanol step p50'),
  'µs',
  'doc0 (13 KB) incremental step wall p50, 200-edit trace',
  { hostLoad: keystrokeLoad, note: sameHostNote },
)
addFact(
  'keystroke.doc0-tree-sitter',
  srcSameHost,
  leadingDecimal(ksDoc0Ts[3], 'doc0 tree-sitter step p50'),
  'µs',
  'doc0 tree-sitter incremental step wall p50',
  { hostLoad: keystrokeLoad, note: sameHostNote },
)
addFact(
  'keystroke.doc0-ratio',
  srcSameHost,
  ksDoc0Ratio,
  '×',
  'Parsanol vs tree-sitter per-keystroke step on doc0 (faster)',
  { hostLoad: keystrokeLoad, note: 'Verdict: win.' },
)
addFact(
  'keystroke.doc3-bytes',
  srcSameHost,
  ksDoc3Bytes,
  'B',
  'doc3 document size (keystroke trace)',
  { hostLoad: keystrokeLoad, note: sameHostNote },
)
addFact(
  'keystroke.doc3-parsanol',
  srcSameHost,
  leadingDecimal(ksDoc3P[3], 'doc3 parsanol step p50'),
  'µs',
  'doc3 (152 KB) incremental step wall p50, 200-edit trace',
  { hostLoad: keystrokeLoad, note: sameHostNote },
)
addFact(
  'keystroke.doc3-tree-sitter',
  srcSameHost,
  leadingDecimal(ksDoc3Ts[3], 'doc3 tree-sitter step p50'),
  'µs',
  'doc3 tree-sitter incremental step wall p50',
  { hostLoad: keystrokeLoad, note: sameHostNote },
)
addFact(
  'keystroke.doc3-ratio',
  srcSameHost,
  ksDoc3Ratio,
  '×',
  'Parsanol vs tree-sitter per-keystroke step on doc3 (faster)',
  { hostLoad: keystrokeLoad, note: 'Verdict: win.' },
)
addFact(
  'keystroke.doc0-p95',
  srcSameHost,
  leadingDecimal(ksDoc0P[4], 'doc0 p95'),
  'µs',
  'doc0 incremental step wall p95, 200-edit trace',
  { hostLoad: keystrokeLoad, note: sameHostNote },
)
addFact(
  'keystroke.doc3-p95',
  srcSameHost,
  leadingDecimal(ksDoc3P[4], 'doc3 p95'),
  'µs',
  'doc3 incremental step wall p95, 200-edit trace',
  { hostLoad: keystrokeLoad, note: sameHostNote },
)
addFact(
  'keystroke.identity-failures',
  srcSameHost,
  Number(ksIdentity[1]),
  `of ${ksIdentity[2]} steps`,
  'Tree-identity failures (incremental tree must equal a from-scratch parse)',
  { hostLoad: keystrokeLoad, note: sameHostNote },
)

// --- Axis 3: constrained decoding (same host, published 1.8.41.0 wheel) ---

const constrainLoad = laneLoad('constrained')
const constrainRow = (vocab, enginePrefix) =>
  pickRow(
    sameHost,
    (r) => clean(r[0]) === vocab && clean(r[1]).startsWith(enginePrefix),
    `same-host constrained row ${vocab} / ${enginePrefix}`,
  )

const c32P = constrainRow('32k', 'parsanol')
const c32X = constrainRow('32k', 'xgrammar')
const c32L = constrainRow('32k', 'llguidance')
const c128P = constrainRow('128k', 'parsanol')
const c128X = constrainRow('128k', 'xgrammar')
const c128L = constrainRow('128k', 'llguidance')

function compileMs(cell, what) {
  const m = clean(cell).match(/^([0-9]+(?:\.[0-9]+)?) ms$/)
  if (!m) fail(`expected "<n> ms" for ${what}, got "${cell}"`)
  return Number(m[1])
}
function rssMb(cell, what) {
  const m = clean(cell).match(/^([0-9]+(?:\.[0-9]+)?)$/)
  if (!m) fail(`expected a peak-RSS MB number for ${what}, got "${cell}"`)
  return Number(m[1])
}

const c32VsX = mustNum(
  sameHost,
  /Verdict \(32k, parsanol vs xgrammar\): loss\*\* — ([\d.]+)× slower/,
  '32k parsanol vs xgrammar verdict ratio',
)
const c32VsL = mustNum(
  sameHost,
  /Verdict \(32k, parsanol vs llguidance\): win\*\* — ([\d.]+)× faster/,
  '32k parsanol vs llguidance verdict ratio',
)
const c128VsX = mustNum(
  sameHost,
  /Verdict \(128k, parsanol vs xgrammar\): parity\*\* — ([\d.]+)× of the competitor/,
  '128k parsanol vs xgrammar verdict ratio',
)
const c128VsL = mustNum(
  sameHost,
  /Verdict \(128k, parsanol vs llguidance\): win\*\* — ([\d.]+)× faster/,
  '128k parsanol vs llguidance verdict ratio',
)

for (const [vocab, p, x, l] of [
  ['32k', c32P, c32X, c32L],
  ['128k', c128P, c128X, c128L],
]) {
  addFact(
    `constrain.same-host.${vocab}.parsanol`,
    srcSameHost,
    leadingDecimal(p[3], `${vocab} parsanol mask median`),
    'µs/token',
    `Constrained decoding mask, ${vocab} vocab — parsanol 1.8.41.0 published wheel (median)`,
    { hostLoad: constrainLoad, note: sameHostNote },
  )
  addFact(
    `constrain.same-host.${vocab}.xgrammar`,
    srcSameHost,
    leadingDecimal(x[3], `${vocab} xgrammar mask median`),
    'µs/token',
    `Constrained decoding mask, ${vocab} vocab — xgrammar 0.2.9 (median)`,
    { hostLoad: constrainLoad, note: sameHostNote },
  )
  addFact(
    `constrain.same-host.${vocab}.llguidance`,
    srcSameHost,
    leadingDecimal(l[3], `${vocab} llguidance mask median`),
    'µs/token',
    `Constrained decoding mask, ${vocab} vocab — llguidance 1.9.1 (median)`,
    { hostLoad: constrainLoad, note: sameHostNote },
  )
  addFact(
    `constrain.same-host.${vocab}.parsanol-compile-ms`,
    srcSameHost,
    compileMs(p[4], `${vocab} parsanol compile`),
    'ms',
    `Mask compile (mask_open), ${vocab} vocab — parsanol 1.8.41.0`,
    { hostLoad: constrainLoad, note: sameHostNote },
  )
  addFact(
    `constrain.same-host.${vocab}.xgrammar-compile-ms`,
    srcSameHost,
    compileMs(x[4], `${vocab} xgrammar compile`),
    'ms',
    `Mask compile, ${vocab} vocab — xgrammar 0.2.9`,
    { hostLoad: constrainLoad, note: sameHostNote },
  )
  addFact(
    `constrain.same-host.${vocab}.llguidance-compile-ms`,
    srcSameHost,
    compileMs(l[4], `${vocab} llguidance compile`),
    'ms',
    `Mask compile, ${vocab} vocab — llguidance 1.9.1`,
    { hostLoad: constrainLoad, note: sameHostNote },
  )
  addFact(
    `constrain.same-host.${vocab}.parsanol-rss-mb`,
    srcSameHost,
    rssMb(p[5], `${vocab} parsanol peak RSS`),
    'MB',
    `Peak RSS, ${vocab} vocab — parsanol 1.8.41.0`,
    { hostLoad: constrainLoad, note: sameHostNote },
  )
  addFact(
    `constrain.same-host.${vocab}.xgrammar-rss-mb`,
    srcSameHost,
    rssMb(x[5], `${vocab} xgrammar peak RSS`),
    'MB',
    `Peak RSS, ${vocab} vocab — xgrammar 0.2.9`,
    { hostLoad: constrainLoad, note: sameHostNote },
  )
  addFact(
    `constrain.same-host.${vocab}.llguidance-rss-mb`,
    srcSameHost,
    rssMb(l[5], `${vocab} llguidance peak RSS`),
    'MB',
    `Peak RSS, ${vocab} vocab — llguidance 1.9.1`,
    { hostLoad: constrainLoad, note: sameHostNote },
  )
}

addFact(
  'constrain.same-host.32k.vs-xgrammar',
  srcSameHost,
  c32VsX,
  '× slower',
  'Parsanol 1.8.41.0 vs xgrammar at 32k (loss on the loaded same-host table)',
  { hostLoad: constrainLoad, note: 'Verdict: loss — published as a loss.' },
)
addFact(
  'constrain.same-host.32k.vs-llguidance',
  srcSameHost,
  c32VsL,
  '× faster',
  'Parsanol 1.8.41.0 vs llguidance at 32k',
  { hostLoad: constrainLoad, note: 'Verdict: win.' },
)
addFact(
  'constrain.same-host.128k.vs-xgrammar',
  srcSameHost,
  c128VsX,
  '×',
  'Parsanol 1.8.41.0 vs xgrammar at 128k (parity, inside the ±10% band)',
  { hostLoad: constrainLoad, note: 'Verdict: parity.' },
)
addFact(
  'constrain.same-host.128k.vs-llguidance',
  srcSameHost,
  c128VsL,
  '× faster',
  'Parsanol 1.8.41.0 vs llguidance at 128k',
  { hostLoad: constrainLoad, note: 'Verdict: win.' },
)

// --- Axis 4: artifact load --------------------------------------------------

const loadLoad = laneLoad('load')
const loadRow = (prefix) =>
  pickRow(
    sameHost,
    (r) => clean(r[0]).startsWith(prefix),
    `same-host load row "${prefix}"`,
  )

const lPacked = loadRow('parsanol packed')
const lJson = loadRow('parsanol JSON artifact')
const lAntlr = loadRow('ANTLR 4.13 (runtime')
const lLark = loadRow('Lark (grammar build)')
const lTs = loadRow('tree-sitter (require')

const loadVsTs = mustNum(
  sameHost,
  /Verdict \(parsanol packed vs tree-sitter\): loss\*\* — ([\d.]+)× slower/,
  'packed vs tree-sitter load verdict ratio',
)
const loadVsAntlr = mustNum(
  sameHost,
  /Verdict \(parsanol packed vs antlr\): win\*\* — ([\d.]+)× faster/,
  'packed vs ANTLR load verdict ratio',
)
const loadVsLark = mustNum(
  sameHost,
  /Verdict \(parsanol packed vs lark\): win\*\* — ([\d.]+)× faster/,
  'packed vs Lark load verdict ratio',
)

for (const [key, row, label] of [
  ['parsanol-packed', lPacked, 'Parsanol packed (.pargc) artifact load, process CPU min'],
  ['parsanol-json', lJson, 'Parsanol JSON artifact load, process CPU min'],
  ['antlr', lAntlr, 'ANTLR 4.13 runtime + lexer + parser load, process CPU min'],
  ['lark', lLark, 'Lark grammar build, process CPU min'],
  ['tree-sitter', lTs, 'tree-sitter require (no artifact, no checksum), process CPU min'],
]) {
  addFact(
    `load.${key}-ms`,
    srcSameHost,
    leadingDecimal(row[1], `${key} load CPU ms`),
    'ms',
    label,
    { hostLoad: loadLoad, note: sameHostNote },
  )
  addFact(
    `load.${key}-rss-mb`,
    srcSameHost,
    rssMb(row[4], `${key} load peak RSS`),
    'MB',
    `${label.replace(/, process CPU min$/, '')} — peak RSS`,
    { hostLoad: loadLoad, note: sameHostNote },
  )
}

addFact(
  'load.packed-vs-tree-sitter',
  srcSameHost,
  loadVsTs,
  '× slower',
  'Parsanol packed artifact load vs tree-sitter require (loss)',
  { hostLoad: loadLoad, note: 'Verdict: loss — rs#1216 in flight.' },
)
addFact(
  'load.packed-vs-antlr',
  srcSameHost,
  loadVsAntlr,
  '× faster',
  'Parsanol packed artifact load vs ANTLR runtime + lexer + parser',
  { hostLoad: loadLoad, note: 'Verdict: win.' },
)
addFact(
  'load.packed-vs-lark',
  srcSameHost,
  loadVsLark,
  '× faster',
  'Parsanol packed artifact load vs Lark grammar build',
  { hostLoad: loadLoad, note: 'Verdict: win.' },
)

// --- Axis 5: error recovery quality ----------------------------------------

const recoveryLoad = laneLoad('recovery')
const recoveryRow = (prefix) =>
  pickRow(
    sameHost,
    (r) => clean(r[0]).startsWith(prefix),
    `same-host recovery row "${prefix}"`,
  )

const rSuffix = recoveryRow('suffix recovery')
const rRecall = recoveryRow('structure recall')
const rDiag = recoveryRow('diagnostic distance (reported-error')
const rDiagAntlr = recoveryRow('diagnostic vs ANTLR')

function pct(cell, what) {
  const m = clean(cell).match(/^([0-9]+(?:\.[0-9]+)?)%$/)
  if (!m) fail(`expected "<n>%" for ${what}, got "${cell}"`)
  return Number(m[1])
}
function signedBytes(cell, what) {
  const m = clean(cell).match(/^±?([0-9,]+) B/)
  if (!m) fail(`expected "±<n> B" for ${what}, got "${cell}"`)
  return Number(m[1].replace(/,/g, ''))
}

const rSuffixVsTs = mustNum(
  sameHost,
  /Verdict \(suffix recovery vs tree-sitter\): parity\*\* — ([\d.]+)× of the competitor/,
  'suffix recovery parity ratio',
)
const rRecallVsTs = mustNum(
  sameHost,
  /Verdict \(structure recall vs tree-sitter\): parity\*\* — ([\d.]+)× of the competitor/,
  'structure recall parity ratio',
)
const rDiagVsTs = mustNum(
  sameHost,
  /Verdict \(diagnostic distance vs tree-sitter\): win\*\* — ([\d.]+)× faster/,
  'diagnostic distance vs tree-sitter ratio',
)
const rDiagVsAntlr = mustNum(
  sameHost,
  /Verdict \(diagnostic distance vs ANTLR\): win\*\* — ([\d.]+)× faster/,
  'diagnostic distance vs ANTLR ratio',
)

addFact(
  'recovery.suffix-parsanol',
  srcSameHost,
  pct(rSuffix[1], 'suffix recovery parsanol'),
  '%',
  'Suffix recovery (mean) on the 61-row corrupted-JSON corpus — parsanol',
  { hostLoad: recoveryLoad, note: sameHostNote },
)
addFact(
  'recovery.suffix-tree-sitter',
  srcSameHost,
  pct(rSuffix[2], 'suffix recovery tree-sitter'),
  '%',
  'Suffix recovery (mean) — tree-sitter',
  { hostLoad: recoveryLoad, note: sameHostNote },
)
addFact(
  'recovery.suffix-antlr',
  srcSameHost,
  pct(rSuffix[3], 'suffix recovery ANTLR'),
  '%',
  'Suffix recovery (mean) — ANTLR',
  { hostLoad: recoveryLoad, note: sameHostNote },
)
addFact(
  'recovery.suffix-vs-tree-sitter',
  srcSameHost,
  rSuffixVsTs,
  '×',
  'Suffix recovery vs tree-sitter (parity, inside the ±10% band)',
  { hostLoad: recoveryLoad, note: 'Verdict: parity.' },
)
addFact(
  'recovery.recall-parsanol',
  srcSameHost,
  pct(rRecall[1], 'structure recall parsanol'),
  '%',
  'Structure recall (48 node-samples) — parsanol',
  { hostLoad: recoveryLoad, note: sameHostNote },
)
addFact(
  'recovery.recall-tree-sitter',
  srcSameHost,
  pct(rRecall[2], 'structure recall tree-sitter'),
  '%',
  'Structure recall — tree-sitter',
  { hostLoad: recoveryLoad, note: sameHostNote },
)
addFact(
  'recovery.recall-vs-tree-sitter',
  srcSameHost,
  rRecallVsTs,
  '×',
  'Structure recall vs tree-sitter (parity, inside the ±10% band)',
  { hostLoad: recoveryLoad, note: 'Verdict: parity.' },
)
addFact(
  'recovery.diagnostic-parsanol-bytes',
  srcSameHost,
  signedBytes(rDiag[1], 'diagnostic distance parsanol'),
  'B',
  'Diagnostic distance (lower is better) — parsanol, 48 reported-error cases',
  { hostLoad: recoveryLoad, note: sameHostNote },
)
addFact(
  'recovery.diagnostic-tree-sitter-bytes',
  srcSameHost,
  signedBytes(rDiag[2], 'diagnostic distance tree-sitter'),
  'B',
  'Diagnostic distance (lower is better) — tree-sitter',
  { hostLoad: recoveryLoad, note: sameHostNote },
)
addFact(
  'recovery.diagnostic-antlr-bytes',
  srcSameHost,
  signedBytes(rDiag[3], 'diagnostic distance ANTLR'),
  'B',
  'Diagnostic distance (lower is better) — ANTLR',
  { hostLoad: recoveryLoad, note: sameHostNote },
)
addFact(
  'recovery.diagnostic-vs-tree-sitter',
  srcSameHost,
  rDiagVsTs,
  '×',
  'Diagnostic distance vs tree-sitter (tighter)',
  { hostLoad: recoveryLoad, note: 'Verdict: win.' },
)
addFact(
  'recovery.diagnostic-vs-antlr',
  srcSameHost,
  rDiagVsAntlr,
  '×',
  'Diagnostic distance vs ANTLR (tighter)',
  { hostLoad: recoveryLoad, note: 'Verdict: win.' },
)
addFact(
  'recovery.diagnostic-paired-antlr-bytes',
  srcSameHost,
  signedBytes(rDiagAntlr[1], 'paired diagnostic distance parsanol vs ANTLR'),
  'B',
  'Diagnostic distance vs ANTLR (paired, 42 cases both reported) — parsanol',
  { hostLoad: recoveryLoad, note: sameHostNote },
)
addFact(
  'recovery.corrupted-corpus-rows',
  srcSameHost,
  mustNum(
    sameHost,
    /Axis 5 — error recovery quality \((\d+)-row corrupted-JSON corpus\)/,
    'recovery corpus row count',
  ),
  'rows',
  'Corrupted-JSON corpus size for the recovery axis',
  { hostLoad: recoveryLoad, note: sameHostNote },
)

// ---------------------------------------------------------------------------
// 3. Constrained-decoding mask engine core, engine 1.8.41 (parsanol-rs)
// ---------------------------------------------------------------------------

const corePath = 'benchmarks/published/results/2026-12-31-mask-engine-core-1.8.41.md'
const coreMd = readFile('rs', corePath)
const coreCommit = mustMatch(
  coreMd,
  /engine commit \(worktree HEAD\) \| `([0-9a-f]{40})`/,
  'mask-engine-core engine commit',
)[1]
const coreEngine = mustMatch(
  coreMd,
  /\| engine \| parsanol ([\d.]+) \(/,
  'mask-engine-core engine version',
)[1]
const coreLoad = mustMatch(
  coreMd,
  /\| load average during the runs \(1-min\) \| ([^|]+) \|/,
  'mask-engine-core host load',
)[1].trim()

const srcCore = registerSource({
  id: 'rs-mask-engine-core-1.8.41',
  repo: 'parsanol-rs',
  path: corePath,
  url: blobUrl('parsanol-rs', corePath),
  date: '2026-12-31',
  engine: coreEngine,
  engineCommit: coreCommit,
  host: 'Apple M1 Max, 10 logical cores, 64 GB, macOS 14.1.1 (shared host)',
  hostLoad: `load average ${coreLoad} (1-min); recorded, not controlled`,
})

const coreRow = (vocab) =>
  pickRow(
    coreMd,
    (r) => clean(r[0]).startsWith(vocab),
    `mask-engine-core row ${vocab}`,
  )

const core32 = coreRow('32k')
const core128 = coreRow('128k')
const coreNote = 'In-crate Rust core (SessionOracle mask_for_wire), 28-step JSON trajectory.'

for (const [vocab, row] of [
  ['32k', core32],
  ['128k', core128],
]) {
  addFact(
    `constrain.engine-core.${vocab}`,
    srcCore,
    parenDecimal(row[2], /\(([\d.]+) µs\)/, `${vocab} engine-core µs/token`),
    'µs/token',
    `Constrained-decoding engine core, ${vocab} vocab — engine ${coreEngine}`,
    { note: coreNote },
  )
  addFact(
    `constrain.engine-core.${vocab}-1.8.32`,
    srcCore,
    parenDecimal(row[4], /\(([\d.]+) µs\)/, `${vocab} 1.8.32 engine-core µs/token`),
    'µs/token',
    `Previous (1.8.32) engine core for contrast, ${vocab} vocab`,
    { note: '2026-12-29 class-leaf receipt candidate median, as tabulated in the 1.8.41 receipt.' },
  )
  addFact(
    `constrain.engine-core.${vocab}-improvement`,
    srcCore,
    parenDecimal(row[5], /([\d.]+)×/, `${vocab} engine-core improvement ×`),
    '×',
    `Engine core improvement since 1.8.32, ${vocab} vocab`,
    { note: coreNote },
  )
}

// ---------------------------------------------------------------------------
// 4. Persistent-parser candidate round, rs#1168 (parsanol-rs)
// ---------------------------------------------------------------------------

const persistPath =
  'benchmarks/published/results/2026-12-31-mask-step-persistent-parser.md'
const persistMd = readFile('rs', persistPath)
const persistCommit = mustMatch(
  persistMd,
  /3 commits on top of the 1\.8\.39 release `([0-9a-f]{7,40})`/,
  'persistent-parser base release commit',
)[1]
const persist32 = mustNum(
  persistMd,
  /- 32k: \*\*[\d.–]+ µs\/token\*\* official script \(median ([\d.]+) across/,
  'persistent-parser 32k median',
)
const persist128 = mustNum(
  persistMd,
  /- 128k: \*\*[\d.–]+ µs\/token\*\* official script \(median ([\d.]+) across/,
  'persistent-parser 128k median',
)
const persistCompile = mustMatch(
  persistMd,
  /Compile \/ peak RSS: 32k — parsanol ([\d.]+) ms \/\s*([\d.]+) MB, xgrammar ([\d.]+) ms \/\s*([\d.]+) MB, llguidance ([\d.]+) ms \/\s*([\d.]+) MB; 128k — parsanol ([\d.]+) ms \/\s*([\d.]+) MB, xgrammar ([\d.]+) ms \/\s*([\d.]+) MB, llguidance ([\d.]+) ms \/\s*([\d.]+) MB/,
  'persistent-parser compile / RSS sentence',
)

const srcPersist = registerSource({
  id: 'rs-mask-step-persistent-parser',
  repo: 'parsanol-rs',
  path: persistPath,
  url: blobUrl('parsanol-rs', persistPath),
  date: '2026-12-31',
  engine: '1.8.39 candidate (perf/1168-persistent-parser)',
  engineCommit: persistCommit,
  host: 'Apple M1 Max, macOS arm64 (shared host)',
  hostLoad: 'load averages 13–26 during the final runs',
})

const persistNote =
  'Candidate build (3 commits on the 1.8.39 release); the published-wheel re-measure is the 1.8.40.0 receipt.'

addFact(
  'constrain.persistent-candidate.32k',
  srcPersist,
  persist32,
  'µs/token',
  'Constrained-decoding official cell, 32k — rs#1168 candidate build (median of 5 interleaved legs)',
  { note: persistNote },
)
addFact(
  'constrain.persistent-candidate.128k',
  srcPersist,
  persist128,
  'µs/token',
  'Constrained-decoding official cell, 128k — rs#1168 candidate build (median of 4 interleaved legs)',
  { note: persistNote },
)
addFact(
  'constrain.persistent-candidate.32k-compile-ms',
  srcPersist,
  Number(persistCompile[1]),
  'ms',
  'Mask compile, 32k — rs#1168 candidate build',
  { note: persistNote },
)
addFact(
  'constrain.persistent-candidate.32k-rss-mb',
  srcPersist,
  Number(persistCompile[2]),
  'MB',
  'Peak RSS, 32k — rs#1168 candidate build',
  { note: persistNote },
)
addFact(
  'constrain.persistent-candidate.128k-compile-ms',
  srcPersist,
  Number(persistCompile[7]),
  'ms',
  'Mask compile, 128k — rs#1168 candidate build',
  { note: persistNote },
)
addFact(
  'constrain.persistent-candidate.128k-rss-mb',
  srcPersist,
  Number(persistCompile[8]),
  'MB',
  'Peak RSS, 128k — rs#1168 candidate build',
  { note: persistNote },
)

// ---------------------------------------------------------------------------
// 5. Published 1.8.40.0 wheel official cell (parsanol-python)
// ---------------------------------------------------------------------------

const pyPath = 'benchmarks/receipts/2026-12-31-mask-step-1.8.40.md'
const pyMd = readFile('py', pyPath)
const pyWheel = mustMatch(
  pyMd,
  /published\*\* `parsanol ([\d.]+)` wheel \(PyPI, cp39-abi3, 14 files,\s+uploaded ([\dT:Z-]+)\)/,
  'published parsanol wheel and upload timestamp',
)
const pyUploaded = pyWheel[2]

function pySection(start, end) {
  const s = pyMd.indexOf(start)
  if (s === -1) fail(`parsanol-python receipt: missing section "${start}"`)
  const e = end ? pyMd.indexOf(end, s + start.length) : -1
  return e === -1 ? pyMd.slice(s) : pyMd.slice(s, e)
}

const py32 = pySection(
  '### 32k vocabulary',
  '### 128k vocabulary',
)
const py128 = pySection('### 128k vocabulary', '## Verdicts against rs#1168')

const py32Row = (prefix) =>
  pickRow(
    py32,
    (r) => clean(r[0]).startsWith(prefix),
    `python 32k row "${prefix}"`,
  )
const py32P = py32Row('parsanol')
const py32X = py32Row('xgrammar')
const py32L = py32Row('llguidance')

const py128P = pickRow(
  py128,
  (r) => clean(r[0]) === 'all 24',
  'python 128k all-24 row',
)
const py128Quiet = pickRow(
  py128,
  (r) => clean(r[0]).startsWith('B ('),
  'python 128k block B row',
)

const pyLlguidance32 = mustNum(
  pyMd,
  /\*\*vs llguidance:\*\* ([\d.]+)× at 32k/,
  'python receipt 32k vs llguidance ratio',
)
const pyLlguidance128 = mustNum(
  pyMd,
  /([\d.]+)× at 128k \(1\.35 vs\s+20\.62\)/,
  'python receipt 128k vs llguidance ratio',
)
const pyLoad32 = mustMatch(
  pyMd,
  /load averages \*\*([0-9.]+–[0-9.]+)\*\* across the 32k legs and \*\*([0-9.]+–[0-9.]+)\*\*\s+across the 128k legs/,
  'python receipt host load',
)

const srcPy = registerSource({
  id: 'py-mask-step-1.8.40.0',
  repo: 'parsanol-python',
  path: pyPath,
  url: blobUrl('parsanol-python', pyPath),
  date: '2026-12-31',
  engine: '1.8.40.0 (published wheel)',
  engineCommit: null,
  host: 'macOS arm64, Apple M1 Max (shared host)',
  hostLoad: `load ${pyLoad32[1]} (32k legs) and ${pyLoad32[2]} (128k legs); busy host`,
})

const pyNote = `Published PyPI wheel parsanol ${pyWheel[1]} (uploaded ${pyUploaded}); the receipt prints no engine SHA.`

function pyMedian(cell, who) {
  return leadingDecimal(cell, `${who} median`)
}
function pyMin(cell, who) {
  return leadingDecimal(cell, `${who} min`)
}

addFact(
  'constrain.published-1.8.40.32k.parsanol',
  srcPy,
  pyMedian(py32P[3], 'python 32k parsanol'),
  'µs/token',
  'Constrained-decoding official cell, 32k — parsanol 1.8.40.0 published wheel (median of 8 legs)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.32k.parsanol-min',
  srcPy,
  pyMin(py32P[2], 'python 32k parsanol min'),
  'µs/token',
  'Constrained-decoding official cell, 32k — parsanol 1.8.40.0 (best leg)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.32k.xgrammar',
  srcPy,
  pyMedian(py32X[3], 'python 32k xgrammar'),
  'µs/token',
  'Constrained-decoding official cell, 32k — xgrammar 0.2.9 (median)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.32k.xgrammar-min',
  srcPy,
  pyMin(py32X[2], 'python 32k xgrammar min'),
  'µs/token',
  'Constrained-decoding official cell, 32k — xgrammar 0.2.9 (best leg)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.32k.llguidance',
  srcPy,
  pyMedian(py32L[3], 'python 32k llguidance'),
  'µs/token',
  'Constrained-decoding official cell, 32k — llguidance 1.9.1 (median)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.32k.llguidance-min',
  srcPy,
  pyMin(py32L[2], 'python 32k llguidance min'),
  'µs/token',
  'Constrained-decoding official cell, 32k — llguidance 1.9.1 (best leg)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.32k.vs-llguidance',
  srcPy,
  pyLlguidance32,
  '× faster',
  'Parsanol 1.8.40.0 vs llguidance at 32k (median)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.32k.parsanol-compile-ms',
  srcPy,
  rangeString(py32P[4], 'ms', 'python 32k parsanol compile'),
  '',
  'Mask compile, 32k — parsanol 1.8.40.0',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.32k.xgrammar-compile-ms',
  srcPy,
  rangeString(py32X[4], 'ms', 'python 32k xgrammar compile'),
  '',
  'Mask compile, 32k — xgrammar 0.2.9',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.32k.llguidance-compile-ms',
  srcPy,
  rangeString(py32L[4], 'ms', 'python 32k llguidance compile'),
  '',
  'Mask compile, 32k — llguidance 1.9.1',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.32k.parsanol-rss-mb',
  srcPy,
  rangeString(py32P[5], 'MB', 'python 32k parsanol RSS'),
  '',
  'Peak RSS, 32k — parsanol 1.8.40.0',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.32k.xgrammar-rss-mb',
  srcPy,
  rangeString(py32X[5], 'MB', 'python 32k xgrammar RSS'),
  '',
  'Peak RSS, 32k — xgrammar 0.2.9',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.32k.llguidance-rss-mb',
  srcPy,
  rangeString(py32L[5], 'MB', 'python 32k llguidance RSS'),
  '',
  'Peak RSS, 32k — llguidance 1.9.1',
  { note: pyNote },
)

function pairCell(cell, which, what) {
  const s = clean(cell)
  const m = s.match(/^([0-9.]+) \/ ([0-9.]+)$/)
  if (!m) fail(`expected "<min> / <median>" for ${what}, got "${cell}"`)
  return Number(which === 'min' ? m[1] : m[2])
}

addFact(
  'constrain.published-1.8.40.128k.parsanol',
  srcPy,
  leadingDecimal(py128P[4], 'python 128k parsanol median'),
  'µs/token',
  'Constrained-decoding official cell, 128k — parsanol 1.8.40.0 (median of 24 legs)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.128k.parsanol-min',
  srcPy,
  leadingDecimal(py128P[3], 'python 128k parsanol min'),
  'µs/token',
  'Constrained-decoding official cell, 128k — parsanol 1.8.40.0 (best leg)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.128k.parsanol-quiet-median',
  srcPy,
  leadingDecimal(py128Quiet[4], 'python 128k parsanol quiet-block median'),
  'µs/token',
  'Constrained-decoding official cell, 128k — parsanol 1.8.40.0, block B (load 41–48) median',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.128k.xgrammar',
  srcPy,
  pairCell(py128P[5], 'median', 'python 128k xgrammar'),
  'µs/token',
  'Constrained-decoding official cell, 128k — xgrammar 0.2.9 (median of 24 legs)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.128k.xgrammar-min',
  srcPy,
  pairCell(py128P[5], 'min', 'python 128k xgrammar min'),
  'µs/token',
  'Constrained-decoding official cell, 128k — xgrammar 0.2.9 (best leg)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.128k.llguidance',
  srcPy,
  pairCell(py128P[6], 'median', 'python 128k llguidance'),
  'µs/token',
  'Constrained-decoding official cell, 128k — llguidance 1.9.1 (median of 24 legs)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.128k.llguidance-min',
  srcPy,
  pairCell(py128P[6], 'min', 'python 128k llguidance min'),
  'µs/token',
  'Constrained-decoding official cell, 128k — llguidance 1.9.1 (best leg)',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.128k.vs-llguidance',
  srcPy,
  pyLlguidance128,
  '× faster',
  'Parsanol 1.8.40.0 vs llguidance at 128k (receipt: ~15×; median 1.35 vs 20.62)',
  { note: pyNote },
)

const py128Compile = mustMatch(
  pyMd,
  /parsanol 128k compile ([\d–-]+) ms, peak RSS ([\d–-]+) MB; xgrammar compile\s+([\d–-]+) ms, RSS ([\d–-]+) MB; llguidance compile ([\d–-]+) ms, RSS ([\d–-]+) MB/,
  'python 128k compile / RSS sentence',
)
addFact(
  'constrain.published-1.8.40.128k.parsanol-compile-ms',
  srcPy,
  rangeString(py128Compile[1], 'ms', 'python 128k parsanol compile'),
  '',
  'Mask compile, 128k — parsanol 1.8.40.0',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.128k.parsanol-rss-mb',
  srcPy,
  rangeString(py128Compile[2], 'MB', 'python 128k parsanol RSS'),
  '',
  'Peak RSS, 128k — parsanol 1.8.40.0',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.128k.xgrammar-compile-ms',
  srcPy,
  rangeString(py128Compile[3], 'ms', 'python 128k xgrammar compile'),
  '',
  'Mask compile, 128k — xgrammar 0.2.9',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.128k.xgrammar-rss-mb',
  srcPy,
  rangeString(py128Compile[4], 'MB', 'python 128k xgrammar RSS'),
  '',
  'Peak RSS, 128k — xgrammar 0.2.9',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.128k.llguidance-compile-ms',
  srcPy,
  rangeString(py128Compile[5], 'ms', 'python 128k llguidance compile'),
  '',
  'Mask compile, 128k — llguidance 1.9.1',
  { note: pyNote },
)
addFact(
  'constrain.published-1.8.40.128k.llguidance-rss-mb',
  srcPy,
  rangeString(py128Compile[6], 'MB', 'python 128k llguidance RSS'),
  '',
  'Peak RSS, 128k — llguidance 1.9.1',
  { note: pyNote },
)

// ---------------------------------------------------------------------------
// 6. WASM tier: shape binary lane (parsanol-ts)
// ---------------------------------------------------------------------------

const tsPath = 'benchmarks/2026-12-31-wasm-shape-binary-1-8-40.md'
const tsMd = readFile('ts', tsPath)
const tsCommit = mustMatch(
  tsMd,
  /engine crate 1\.8\.40, commit `([0-9a-f]{40})`/,
  'wasm receipt 1.8.400 engine commit',
)[1]
const tsCommitRecheck = mustMatch(
  tsMd,
  /engine crate 1\.8\.41, commit `([0-9a-f]{40})`/,
  'wasm receipt 1.8.410 engine commit',
)[1]
const tsWasmBytes = mustNum(
  tsMd,
  /parsanol wasm \(1\.8\.400\) \| `vendor\/parsanol-wasm\/parsanol_bg\.wasm` ([\d,]+) B/,
  'wasm binary bytes (1.8.400)',
)
const tsWasmBytesRecheck = mustNum(
  tsMd,
  /wasm ([\d,]+) B, sha256 `0065e635/,
  'wasm binary bytes (1.8.410)',
)

const srcTs = registerSource({
  id: 'ts-wasm-shape-binary-1.8.400',
  repo: 'parsanol-ts',
  path: tsPath,
  url: blobUrl('parsanol-ts', tsPath),
  date: '2026-12-31',
  engine: '1.8.400 (npm parsanol; engine crate 1.8.40)',
  engineCommit: tsCommit,
  host: 'Apple M1 Max, 10 cores, darwin 23.1.0 arm64',
  hostLoad:
    'load 18.88–19.72 (1.8.400 capture, quiet host); 65.13–68.47 (1.8.410 re-check, busy host)',
})

const tsNote =
  'Runner: bench/wasm-headtohead.mjs (interleaved A/B against web-tree-sitter 0.27.3 wasm).'

const tsRow = (prefix) =>
  pickRow(
    tsMd,
    (r) => clean(r[0]).startsWith(prefix),
    `wasm receipt raw-parse row "${prefix}"`,
  )

const tsPRow = tsRow('parsanol 1.8.400')
const tsTsRow = tsRow('web-tree-sitter 0.27.3 wasm (parser.parse)')
const tsRatioRow = tsRow('ratio (parsanol')
const tsDoc2Row = pickRow(
  tsMd,
  (r) => clean(r[0]).startsWith('doc2.json'),
  'wasm receipt doc2 row',
)

function usPerByte(cell, what) {
  const m = clean(cell).match(/^([0-9.]+) µs\/B/)
  if (!m) fail(`expected "<n> µs/B" for ${what}, got "${cell}"`)
  return Number(m[1])
}
function leadingDecimalCell(cell, what) {
  const m = clean(cell).match(/^([0-9.]+)/)
  if (!m) fail(`expected a number for ${what}, got "${cell}"`)
  return Number(m[1])
}

const tsSpeedupP50 = mustNum(
  tsMd,
  /\*\*0\.854×\*\* \(([\d.]+)× faster\)/,
  'wasm p50 speedup',
)
const tsSpeedupMin = mustNum(
  tsMd,
  /\*\*0\.844×\*\* \(([\d.]+)×\)/,
  'wasm min speedup',
)
const tsSpeedupCpu = mustNum(
  tsMd,
  /\*\*0\.905×\*\* \(([\d.]+)×\)/,
  'wasm CPU p50 speedup',
)
const tsRecheckP50 = mustNum(
  tsMd,
  /parsanol wall p50 \*\*([\d.]+) µs\/B\*\* \(min\s+\*\*([\d.]+)\*\*\)/,
  'wasm 1.8.410 re-check wall p50',
)
const tsRecheckMin = mustNum(
  tsMd,
  /parsanol wall p50 \*\*[\d.]+ µs\/B\*\* \(min\s+\*\*([\d.]+)\*\*\)/,
  'wasm 1.8.410 re-check wall min',
)
const tsRecheckRatio = mustNum(
  tsMd,
  /parsanol ÷ tree-sitter\s+wall min \*\*([\d.]+)×\*\*/,
  'wasm 1.8.410 re-check min ratio',
)

addFact(
  'wasm.binary-bytes-1.8.400',
  srcTs,
  tsWasmBytes,
  'B',
  'Shipped parsanol wasm binary (npm 1.8.400, engine 1.8.40)',
  { note: tsNote },
)
addFact(
  'wasm.binary-bytes-1.8.410',
  srcTs,
  tsWasmBytesRecheck,
  'B',
  'Shipped parsanol wasm binary (npm 1.8.410, engine 1.8.41)',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.parsanol-p50',
  srcTs,
  usPerByte(tsPRow[1], 'wasm parsanol wall p50'),
  'µs/B',
  'WASM raw parse (parseShape, PSW1 binary lane), 447,801 B corpus — parsanol 1.8.400 wall p50',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.parsanol-min',
  srcTs,
  leadingDecimalCell(tsPRow[2], 'wasm parsanol wall min'),
  'µs/B',
  'WASM raw parse — parsanol 1.8.400 wall min',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.parsanol-cpu-p50',
  srcTs,
  leadingDecimalCell(tsPRow[3], 'wasm parsanol CPU p50'),
  'µs/B',
  'WASM raw parse — parsanol 1.8.400 CPU p50',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.tree-sitter-p50',
  srcTs,
  usPerByte(tsTsRow[1], 'wasm tree-sitter wall p50'),
  'µs/B',
  'WASM raw parse — web-tree-sitter 0.27.3 wall p50 (same session)',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.tree-sitter-min',
  srcTs,
  leadingDecimalCell(tsTsRow[2], 'wasm tree-sitter wall min'),
  'µs/B',
  'WASM raw parse — web-tree-sitter 0.27.3 wall min (same session)',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.tree-sitter-cpu-p50',
  srcTs,
  leadingDecimalCell(tsTsRow[3], 'wasm tree-sitter CPU p50'),
  'µs/B',
  'WASM raw parse — web-tree-sitter 0.27.3 CPU p50 (same session)',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.ratio-p50',
  srcTs,
  leadingDecimalCell(tsRatioRow[1], 'wasm ratio p50'),
  '×',
  'Parsanol ÷ web-tree-sitter wall p50 (below 1 = parsanol faster)',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.speedup-p50',
  srcTs,
  tsSpeedupP50,
  '× faster',
  'WASM raw parse speedup vs web-tree-sitter, wall p50 (released 1.8.400 binary shape lane)',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.speedup-min',
  srcTs,
  tsSpeedupMin,
  '× faster',
  'WASM raw parse speedup vs web-tree-sitter, wall min',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.speedup-cpu-p50',
  srcTs,
  tsSpeedupCpu,
  '× faster',
  'WASM raw parse speedup vs web-tree-sitter, CPU p50',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.doc2-parsanol-p50',
  srcTs,
  leadingDecimalCell(tsDoc2Row[3], 'wasm doc2 parsanol p50'),
  'µs/B',
  'WASM raw parse, doc2 (1,507 B) — parsanol wall p50',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.doc2-tree-sitter-p50',
  srcTs,
  leadingDecimalCell(tsDoc2Row[4], 'wasm doc2 tree-sitter p50'),
  'µs/B',
  'WASM raw parse, doc2 (1,507 B) — web-tree-sitter wall p50',
  { note: tsNote },
)
addFact(
  'wasm.raw-parse.doc2-ratio',
  srcTs,
  leadingDecimalCell(tsDoc2Row[5], 'wasm doc2 ratio'),
  '×',
  'doc2 fixed-overhead gap: parsanol ÷ web-tree-sitter wall p50 (above 1 = tree-sitter ahead)',
  { note: 'Named residual: the 1.5 KB document is fixed-overhead bound.' },
)
addFact(
  'wasm.recheck-1.8.410.parsanol-p50',
  srcTs,
  tsRecheckP50,
  'µs/B',
  'WASM raw parse, 1.8.410 re-check (busy host) — parsanol wall p50',
  { engine: '1.8.410 (npm parsanol; engine crate 1.8.41)', engineCommit: tsCommitRecheck, note: tsNote },
)
addFact(
  'wasm.recheck-1.8.410.parsanol-min',
  srcTs,
  tsRecheckMin,
  'µs/B',
  'WASM raw parse, 1.8.410 re-check — parsanol wall min',
  { engine: '1.8.410 (npm parsanol; engine crate 1.8.41)', engineCommit: tsCommitRecheck, note: tsNote },
)
addFact(
  'wasm.recheck-1.8.410.ratio-min',
  srcTs,
  tsRecheckRatio,
  '×',
  'WASM raw parse, 1.8.410 re-check — parsanol ÷ web-tree-sitter wall min',
  { engine: '1.8.410 (npm parsanol; engine crate 1.8.41)', engineCommit: tsCommitRecheck, note: tsNote },
)

// --- WASM artifact and grammar load ----------------------------------------

const tsLoadRow = (prefix) =>
  pickRow(
    tsMd,
    (r) => clean(r[0]).startsWith(prefix),
    `wasm receipt load row "${prefix}"`,
  )

function trailingUs(cell, what) {
  const m = clean(cell).match(/^([0-9.]+) µs$/)
  if (!m) fail(`expected "<n> µs" for ${what}, got "${cell}"`)
  return Number(m[1])
}

const tsLoadExact = (firstCell) =>
  pickRow(tsMd, (r) => clean(r[0]) === firstCell, `wasm receipt load row "${firstCell}"`)

const wLoadPacked = tsLoadRow('parsanol packed file')
const wLoadPackedBytes = tsLoadRow('parsanol packed bytes')
const wLoadJson = tsLoadRow('parsanol JSON text')
const wLoadTsPath = tsLoadExact('web-tree-sitter Language.load(path)')
const wLoadTsBytes = tsLoadExact('web-tree-sitter Language.load(bytes)')
const wLoadPackedFirst = tsLoadRow('parsanol loadPacked + first parse')
const wLoadTsFirst = pickRow(
  tsMd,
  (r) => clean(r[0]).startsWith('web-tree-sitter Language.load(path) + parser'),
  'wasm receipt load+first-parse row',
)

addFact(
  'wasm.load.packed-file-p50-us',
  srcTs,
  trailingUs(wLoadPacked[2], 'wasm packed file load p50'),
  'µs',
  'WASM artifact load, packed file (.pargc 12,795 B) — wall p50',
  { note: tsNote },
)
addFact(
  'wasm.load.packed-file-min-us',
  srcTs,
  trailingUs(wLoadPacked[1], 'wasm packed file load min'),
  'µs',
  'WASM artifact load, packed file — wall min',
  { note: tsNote },
)
addFact(
  'wasm.load.packed-bytes-p50-us',
  srcTs,
  trailingUs(wLoadPackedBytes[2], 'wasm packed bytes load p50'),
  'µs',
  'WASM artifact load, packed bytes — wall p50',
  { note: tsNote },
)
addFact(
  'wasm.load.json-text-p50-us',
  srcTs,
  trailingUs(wLoadJson[2], 'wasm JSON text load p50'),
  'µs',
  'WASM artifact load, JSON text (8,815 B) — wall p50',
  { note: tsNote },
)
addFact(
  'wasm.load.tree-sitter-path-p50-us',
  srcTs,
  trailingUs(wLoadTsPath[2], 'wasm tree-sitter path load p50'),
  'µs',
  'WASM grammar load, web-tree-sitter Language.load(path) — wall p50',
  { note: tsNote },
)
addFact(
  'wasm.load.tree-sitter-path-min-us',
  srcTs,
  trailingUs(wLoadTsPath[1], 'wasm tree-sitter path load min'),
  'µs',
  'WASM grammar load, web-tree-sitter Language.load(path) — wall min',
  { note: tsNote },
)
addFact(
  'wasm.load.tree-sitter-bytes-p50-us',
  srcTs,
  trailingUs(wLoadTsBytes[2], 'wasm tree-sitter bytes load p50'),
  'µs',
  'WASM grammar load, web-tree-sitter Language.load(bytes) — wall p50',
  { note: tsNote },
)
addFact(
  'wasm.load.packed-plus-first-parse-p50-us',
  srcTs,
  trailingUs(wLoadPackedFirst[2], 'wasm packed load + first parse p50'),
  'µs',
  'WASM loadPacked + first parse { } — wall p50',
  { note: tsNote },
)
addFact(
  'wasm.load.tree-sitter-plus-first-parse-p50-us',
  srcTs,
  trailingUs(wLoadTsFirst[2], 'wasm tree-sitter load + first parse p50'),
  'µs',
  'WASM web-tree-sitter Language.load(path) + parser + first parse — wall p50',
  { note: tsNote },
)
const tsCold = mustMatch(
  tsMd,
  /Cold \(fresh process, ready to parse, n=7\): parsanol p50 ([\d.]+) ms \(ready min\s+([\d.]+)\), web-tree-sitter p50 ([\d.]+) ms \(min ([\d.]+)\)/,
  'wasm receipt cold-start sentence',
)
addFact(
  'wasm.load.cold-parsanol-p50-ms',
  srcTs,
  Number(tsCold[1]),
  'ms',
  'WASM cold start, fresh process ready to parse — parsanol p50',
  { note: tsNote },
)
addFact(
  'wasm.load.cold-tree-sitter-p50-ms',
  srcTs,
  Number(tsCold[3]),
  'ms',
  'WASM cold start, fresh process ready to parse — web-tree-sitter p50',
  { note: tsNote },
)

// --- WASM incremental (the named residual) ---------------------------------

const tsIncr = mustMatch(
  tsMd,
  /doc0 p50\s+([\d.]+) µs \(min [\d.]+\)?, doc3 p50 ([\d.]+) ms \(min [\d.]+\); web-tree-sitter incremental\s+doc0 edit\+parse p50 ([\d.]+) µs \(21\.1× over fresh\), doc3 p50 ([\d.]+) µs/,
  'wasm receipt incremental fallback sentence',
)
addFact(
  'wasm.incremental.doc0-fallback-p50-us',
  srcTs,
  Number(tsIncr[1]),
  'µs',
  'WASM keystroke incremental, doc0 — fallback full reparse p50 (no incremental session API in the 1.8.400/1.8.410 wasm surface)',
  { note: 'Named residual at the receipt; the edit-aware session landed in the engine (parsanol-rs#1208) and the ts binding is in flight (parsanol-ts#195).' },
)
addFact(
  'wasm.incremental.doc3-fallback-p50-ms',
  srcTs,
  Number(tsIncr[2]),
  'ms',
  'WASM keystroke incremental, doc3 — fallback full reparse p50',
  { note: 'Named residual at the receipt; parsanol-rs#1208 / parsanol-ts#195 in flight.' },
)
addFact(
  'wasm.incremental.tree-sitter-doc0-p50-us',
  srcTs,
  Number(tsIncr[3]),
  'µs',
  'WASM keystroke incremental, doc0 — web-tree-sitter edit+parse p50',
  { note: tsNote },
)
addFact(
  'wasm.incremental.tree-sitter-doc3-p50-us',
  srcTs,
  Number(tsIncr[4]),
  'µs',
  'WASM keystroke incremental, doc3 — web-tree-sitter edit+parse p50',
  { note: tsNote },
)

// ---------------------------------------------------------------------------
// 7. Incremental edit end-to-end on the 408 KB EXPRESS schema (parsanol-rs)
// ---------------------------------------------------------------------------

const incrPath =
  'benchmarks/published/results/2026-12-30-incremental-normalize.md'
const incrMd = readFile('rs', incrPath)
const incrSchemaBytes = mustNum(
  incrMd,
  /\(([\d,]+) B; ISO 10303-11 stepmod repo, 94 entities \/ 181 declarations\)/,
  'incremental-normalize schema byte count',
)
const incrBase = mustMatch(
  incrMd,
  /Base: origin\/main `([0-9a-f]{7,40})` \(1\.8\.36\)/,
  'incremental-normalize base commit',
)[1]
const incrPair = mustMatch(
  incrMd,
  /([\d.]+)× faster than the ([\d.]+) ms fresh full/,
  'incremental-normalize speedup and fresh pipeline ms',
)
const incrSpeedup = Number(incrPair[1])
const incrFreshMs = Number(incrPair[2])
const incrRange = mustMatch(
  incrMd,
  /edit \+ normalize \+ wire is ([\d.]+)–([\d.]+) ms\s+\(best per scenario\)/,
  'incremental-normalize edit range',
)
const incrMedianSpeedup = mustNum(
  incrMd,
  /\*\*Ratio [\d.]+× best \/ ([\d.]+)× median\*\* — target ≥ 10× met/,
  'incremental-normalize median speedup',
)
const incrNormalizeRange = mustMatch(
  incrMd,
  /Normalize drops from [\d.]+ ms \(fresh\s+full\) to \*\*([\d.]+)–([\d.]+) ms per edit\*\*/,
  'incremental-normalize per-edit normalize range',
)

const srcIncr = registerSource({
  id: 'rs-incremental-normalize',
  repo: 'parsanol-rs',
  path: incrPath,
  url: blobUrl('parsanol-rs', incrPath),
  date: '2026-12-30',
  engine: '1.8.38 (edit-aware VM session + incremental normalize; shipped in 1.8.38)',
  engineCommit: incrBase,
  host: 'Apple M-series, macOS 14 (Darwin 23.1.0), shared host',
  hostLoad: 'load 75–100 throughout (process CPU time, load-immune)',
})

const incrNote =
  'Engine under test: branch feat/incremental-e2e-1169 on base origin/main ' +
  incrBase + ' (1.8.36); interleaved process-CPU A/B against the fresh full pipeline.'

addFact(
  'incremental.schema-bytes',
  srcIncr,
  incrSchemaBytes,
  'B',
  'EXPRESS schema used for the end-to-end incremental receipt (geometric_model_schema.exp)',
  { note: incrNote },
)
addFact(
  'incremental.edit-best-ms',
  srcIncr,
  Number(incrRange[1]),
  'ms',
  'Edit + normalize + wire, best scenario (range ' + incrRange[1] + '–' + incrRange[2] + ' ms)',
  { note: incrNote },
)
addFact(
  'incremental.fresh-full-ms',
  srcIncr,
  incrFreshMs,
  'ms',
  'Fresh full parse + normalize + wire baseline',
  { note: incrNote },
)
addFact(
  'incremental.speedup-best',
  srcIncr,
  incrSpeedup,
  '× faster',
  'Edit + normalize + wire vs the fresh full pipeline (best / interleaved A/B best)',
  { note: 'Target ≥ 10× met.' },
)
addFact(
  'incremental.speedup-median',
  srcIncr,
  incrMedianSpeedup,
  '× faster',
  'Edit + normalize + wire vs the fresh full pipeline (interleaved A/B median)',
  { note: incrNote },
)
addFact(
  'incremental.normalize-per-edit-min-ms',
  srcIncr,
  Number(incrNormalizeRange[1]),
  'ms',
  'Normalize step per edit, minimum (range ' + incrNormalizeRange[1] + '–' + incrNormalizeRange[2] + ' ms)',
  { note: 'Normalize drops from 73.5 ms fresh to this per-edit range.' },
)
addFact(
  'incremental.normalize-per-edit-max-ms',
  srcIncr,
  Number(incrNormalizeRange[2]),
  'ms',
  'Normalize step per edit, maximum',
  { note: incrNote },
)

// ---------------------------------------------------------------------------
// 8. Arena memory on the EXPRESS schema (parsanol-rs)
// ---------------------------------------------------------------------------

const memPath = 'benchmarks/published/results/2026-12-30-arena-memory-1170.md'
const memMd = readFile('rs', memPath)
const memInputBytes = mustNum(
  memMd,
  /The 21 KB EXPRESS schema\s+\(`syntax\.exp`, ([\d,]+) B\)/,
  'arena-memory schema input bytes',
)
const memSchemaOrig = mustMatch(
  memMd,
  /carried a VM arena of\s+([\d,]+) B \(\*\*([0-9.]+)x\*\* the input\) after `to_parslet_compatible` and\s+([\d,]+) B \(\*\*([0-9.]+)x\*\*\) raw/,
  'arena-memory schema baseline rows',
)
const memSchemaAfter = mustMatch(
  memMd,
  /This round\s+brings the schema to \*\*([\d,]+) B \(([0-9.]+)x\) normalized\*\* and \*\*([\d,]+) B\s+\(([0-9.]+)x\) raw\*\*/,
  'arena-memory schema after rows',
)
const memCorpusAfter = mustMatch(
  memMd,
  /and the corpus to \*\*([\d,]+) B \(([0-9.]+)x\) normalized\*\*\s+and \*\*([\d,]+) B \(([0-9.]+)x\) raw\*\*/,
  'arena-memory corpus after rows',
)
const memCorpusOrig = mustMatch(
  memMd,
  /the 136-file SRL corpus\s+\(9,131,341 B\) read \*\*([0-9.]+)x\*\* normalized and \*\*([0-9.]+)x\*\* raw/,
  'arena-memory corpus baseline rows',
)
const memCorpusMeta = mustMatch(
  memMd,
  /the (\d+)-file SRL corpus\s+\(([\d,]+) B\)/,
  'arena-memory corpus file count and size',
)
const memRebase = mustMatch(
  memMd,
  /After the final rebase onto main\s+`([0-9a-f]{7,40})` \(release 1\.8\.38 \+\s+#1188\)/,
  'arena-memory rebase commit',
)[1]

const srcMem = registerSource({
  id: 'rs-arena-memory',
  repo: 'parsanol-rs',
  path: memPath,
  url: blobUrl('parsanol-rs', memPath),
  date: '2026-12-30',
  engine: '1.8.38 (arena memory round; rebased onto ' + memRebase + ')',
  engineCommit: memRebase,
  host: 'Apple M-series, macOS 14 (Darwin 23.1.0), shared host',
  hostLoad: 'load averages 6–170 recorded beside each timing run (timing is not load-immune; memory bytes are deterministic)',
})

const memNote =
  'Arena bytes are deterministic; the 136/136 content-hash parity is identical to the baseline.'

addFact(
  'memory.schema-input-bytes',
  srcMem,
  memInputBytes,
  'B',
  'EXPRESS schema fixture size (syntax.exp)',
  { note: memNote },
)
addFact(
  'memory.schema-normalized-before-ratio',
  srcMem,
  Number(memSchemaOrig[2]),
  '×',
  'VM normalized arena ratio before the round',
  { note: memNote },
)
addFact(
  'memory.schema-normalized-ratio',
  srcMem,
  Number(memSchemaAfter[2]),
  '×',
  'VM normalized arena ratio after the round (target ≤ 45×)',
  { note: 'Was ' + memSchemaOrig[2] + '× before.' },
)
addFact(
  'memory.schema-normalized-bytes',
  srcMem,
  Number(memSchemaAfter[1].replace(/,/g, '')),
  'B',
  'VM normalized arena bytes after the round',
  { note: memNote },
)
addFact(
  'memory.schema-raw-before-ratio',
  srcMem,
  Number(memSchemaOrig[4]),
  '×',
  'VM raw arena ratio before the round',
  { note: memNote },
)
addFact(
  'memory.schema-raw-ratio',
  srcMem,
  Number(memSchemaAfter[4]),
  '×',
  'VM raw arena ratio after the round (target ≤ 30×)',
  { note: 'Was ' + memSchemaOrig[4] + '× before.' },
)
addFact(
  'memory.schema-raw-bytes',
  srcMem,
  Number(memSchemaAfter[3].replace(/,/g, '')),
  'B',
  'VM raw arena bytes after the round',
  { note: memNote },
)
addFact(
  'memory.corpus-files',
  srcMem,
  Number(memCorpusMeta[1]),
  'files',
  'Files in the SRL corpus used for the arena-memory receipt',
  { note: memNote },
)
addFact(
  'memory.corpus-bytes',
  srcMem,
  Number(memCorpusMeta[2].replace(/,/g, '')),
  'B',
  'Bytes in the SRL corpus used for the arena-memory receipt',
  { note: memNote },
)
addFact(
  'memory.corpus-normalized-before-ratio',
  srcMem,
  Number(memCorpusOrig[1]),
  '×',
  'SRL corpus normalized arena ratio before the round (136 files, 9,131,341 B)',
  { note: memNote },
)
addFact(
  'memory.corpus-normalized-ratio',
  srcMem,
  Number(memCorpusAfter[2]),
  '×',
  'SRL corpus normalized arena ratio after the round (target ≤ 35×)',
  { note: 'Was ' + memCorpusOrig[1] + '× before.' },
)
addFact(
  'memory.corpus-raw-before-ratio',
  srcMem,
  Number(memCorpusOrig[2]),
  '×',
  'SRL corpus raw arena ratio before the round',
  { note: memNote },
)
addFact(
  'memory.corpus-raw-ratio',
  srcMem,
  Number(memCorpusAfter[4]),
  '×',
  'SRL corpus raw arena ratio after the round (target ≤ 40×)',
  { note: 'Was ' + memCorpusOrig[2] + '× before.' },
)

// ---------------------------------------------------------------------------
// 9. Quiet-window keystroke step (parsanol-rs, rs#1161)
// ---------------------------------------------------------------------------

const ksPath =
  'benchmarks/published/results/2026-12-30-keystroke-step-scan-buckets.md'
const ksMd = readFile('rs', ksPath)
const ksBase = mustMatch(
  ksMd,
  /Base = origin\/main `([0-9a-f]{7,40})` built in a clean worktree/,
  'keystroke-step receipt base commit',
)[1]
const ksQuiet = mustMatch(
  ksMd,
  /\(wall p50 ([\d.]+), cpu p50 ([\d.]+) µs against base ([\d.]+) \/ ([\d.]+)\)/,
  'keystroke-step quiet-window sentence',
)

const srcKs = registerSource({
  id: 'rs-keystroke-step-scan-buckets',
  repo: 'parsanol-rs',
  path: ksPath,
  url: blobUrl('parsanol-rs', ksPath),
  date: '2026-12-30',
  engine: '1.8.35 (levers on base ' + ksBase + ', 1.8.34)',
  engineCommit: ksBase,
  host: 'Apple M-series, macOS 14, 10 cores (shared; 91 users)',
  hostLoad: 'load 57–68 during the pooled interleaved A/B; 44–105 over the session',
})

const ksNote =
  'Pooled interleaved A/B (10 legs, 2,000 steps per arm) on doc0; identity 0 over every step.'

addFact(
  'keystroke.quiet-doc0-wall',
  srcKs,
  Number(ksQuiet[1]),
  'µs',
  'doc0 fast-path step wall p50, quiet-window pooled interleaved A/B',
  { note: ksNote },
)
addFact(
  'keystroke.quiet-doc0-cpu',
  srcKs,
  Number(ksQuiet[2]),
  'µs',
  'doc0 fast-path step CPU p50, quiet-window pooled interleaved A/B',
  { note: ksNote },
)
addFact(
  'keystroke.quiet-doc0-base-wall',
  srcKs,
  Number(ksQuiet[3]),
  'µs',
  'doc0 fast-path step wall p50 before the round (base arm)',
  { note: ksNote },
)
addFact(
  'keystroke.quiet-doc0-base-cpu',
  srcKs,
  Number(ksQuiet[4]),
  'µs',
  'doc0 fast-path step CPU p50 before the round (base arm)',
  { note: ksNote },
)

// ---------------------------------------------------------------------------
// 10. Grammar registry (parsanol/grammars: ledger + lite manifests)
// ---------------------------------------------------------------------------

const ledgerPath = 'coverage/ledger.json'
const ledger = JSON.parse(readFile('grammars', ledgerPath))
const ledgerGenerated = ledger.generated_at
if (typeof ledgerGenerated !== 'string') {
  fail('grammars ledger.json: missing generated_at')
}
const ledgerDate = ledgerGenerated.slice(0, 10)
const liteManifestCount = readdirSync(join(DIRS.grammars, 'lite/manifests')).filter(
  (name) => name.endsWith('.json'),
).length
if (liteManifestCount === 0) {
  fail('grammars checkout has no lite/manifests/*.json files (sparse checkout incomplete?)')
}

const srcLedger = registerSource({
  id: 'grammars-ledger',
  repo: 'grammars',
  path: ledgerPath,
  url: blobUrl('grammars', ledgerPath),
  date: ledgerDate,
  engine: null,
  engineCommit: null,
  host: null,
  hostLoad: null,
})

const srcLite = registerSource({
  id: 'grammars-lite-manifests',
  repo: 'grammars',
  path: 'lite/manifests',
  url: 'https://github.com/parsanol/grammars/tree/main/lite/manifests',
  date: ledgerDate,
  engine: null,
  engineCommit: null,
  host: null,
  hostLoad: null,
})

const ledgerNote =
  'Upstream antlr/grammars-v4 pinned at ' +
  ledger.upstream.commit +
  ' (' +
  ledger.upstream.commit_date.slice(0, 10) +
  '); ledger generated ' +
  ledgerGenerated +
  '.'

const t = ledger.totals
addFact('grammars.units', srcLedger, t.units, 'units', 'ANTLR grammars-v4 ledger units', { note: ledgerNote })
addFact('grammars.parser-ports', srcLedger, t.by_grammar_profile.parser, 'grammars', 'grammars-v4 parser-profile PARG ports (ledger-tracked)', { note: ledgerNote })
addFact('grammars.tokenizer-ports', srcLedger, t.by_grammar_profile.tokenizer, 'grammars', 'grammars-v4 tokenizer-profile ports in the ledger', { note: ledgerNote })
addFact('grammars.compile-ok', srcLedger, t.compile_ok, 'units', 'Ledger units that compile and ship', { note: ledgerNote })
addFact('grammars.examples-checked', srcLedger, t.examples_checked, 'examples', 'Upstream examples checked through the sealed artifacts', { note: ledgerNote })
addFact('grammars.oracle-compared-examples', srcLedger, t.oracle_compared_examples, 'examples', 'Examples compared against the real ANTLR 4.13.2 oracle', { note: ledgerNote })
addFact('grammars.oracle-compared-units', srcLedger, t.oracle_compared_units, 'units', 'Units with ANTLR-oracle-compared examples', { note: ledgerNote })
addFact('grammars.units-accepting-upstream-example', srcLedger, t.units_accepting_upstream_example, 'units', 'Units accepting at least one upstream example', { note: ledgerNote })
addFact('grammars.lite-languages', srcLite, liteManifestCount, 'languages', 'Semalume lite-tier languages (tokenizer grammar manifests)', { note: ledgerNote + ' Counted from lite/manifests/*.json at the checked-out grammars main.' })

// ---------------------------------------------------------------------------
// 11. The constrained-decoding mask_open compile latency, rs#1206 (parsanol-rs)
// ---------------------------------------------------------------------------

const maskOpenPath = 'benchmarks/published/results/2026-12-31-mask-open-compile.md'
const maskOpenMd = readFile('rs', maskOpenPath)

const maskOpenCommit = mustMatch(
  maskOpenMd,
  /merge commit\s+`([0-9a-f]{40})`/,
  'mask-open receipt rs#1217 merge commit',
)[1]
const maskOpenTargets = mustMatch(
  maskOpenMd,
  /Targets: `mask_open` \*\*≤ (\d+) ms at 32k\*\* and \*\*≤ (\d+) ms at 128k\*\*/,
  'mask-open targets',
)
const maskOpenLoad = mustMatch(
  maskOpenMd,
  /load averages ([\d.]+–[\d.]+) during the\s+runs/,
  'mask-open host load',
)[1]

const srcMaskOpen = registerSource({
  id: 'rs-mask-open-compile',
  repo: 'parsanol-rs',
  path: maskOpenPath,
  url: blobUrl('parsanol-rs', maskOpenPath),
  date: '2026-12-31',
  engine:
    '1.8.41 + rs#1206 (candidate build; engine merged in rs#1217, binding parsanol-python#197)',
  engineCommit: maskOpenCommit,
  host: 'Apple M1 Max, macOS arm64 (shared host)',
  hostLoad: `load averages ${maskOpenLoad} during the runs; thread-CPU minimum over legs`,
})

const maskOpenNote =
  'Status at receipt: engine merged, binding PR open (parsanol-python#197; merged since). Candidate = engine + binding; the published 1.8.40.0 wheel is the baseline.'

const maskOpenRow = (vocab, build) =>
  pickRow(
    maskOpenMd,
    (r) => clean(r[0]) === vocab && clean(r[1]) === build,
    `mask-open row ${vocab} / ${build}`,
  )

function msCell(cell, what) {
  const m = clean(cell).match(/^([0-9]+(?:\.[0-9]+)?) ms$/)
  if (!m) fail(`expected "<n> ms" for ${what}, got "${cell}"`)
  return Number(m[1])
}

for (const vocab of ['32k', '128k']) {
  const pub = maskOpenRow(vocab, 'published 1.8.40.0')
  const cand = maskOpenRow(vocab, 'candidate (engine + binding)')
  addFact(
    `constrain.mask-open.${vocab}.candidate-ms`,
    srcMaskOpen,
    msCell(cand[5], `${vocab} mask_open candidate total`),
    'ms',
    `mask_open compile latency, ${vocab} — rs#1206 candidate (engine + binding), thread-CPU min`,
    { note: maskOpenNote },
  )
  addFact(
    `constrain.mask-open.${vocab}.published-ms`,
    srcMaskOpen,
    msCell(pub[5], `${vocab} mask_open published total`),
    'ms',
    `mask_open compile latency, ${vocab} — published 1.8.40.0 wheel, thread-CPU min`,
    { note: maskOpenNote },
  )
  addFact(
    `constrain.mask-open.${vocab}.engine-open-candidate-ms`,
    srcMaskOpen,
    msCell(cand[4], `${vocab} engine open candidate`),
    'ms',
    `Engine open only, ${vocab} — rs#1206 candidate`,
    { note: maskOpenNote },
  )
  addFact(
    `constrain.mask-open.${vocab}.engine-open-published-ms`,
    srcMaskOpen,
    msCell(pub[4], `${vocab} engine open published`),
    'ms',
    `Engine open only, ${vocab} — published 1.8.40.0 wheel`,
    { note: maskOpenNote },
  )
  addFact(
    `constrain.mask-open.${vocab}.target-ms`,
    srcMaskOpen,
    Number(vocab === '32k' ? maskOpenTargets[1] : maskOpenTargets[2]),
    'ms',
    `mask_open target, ${vocab} (met on the candidate build)`,
    { note: maskOpenNote },
  )
}

const maskOpenEngineOnly = mustMatch(
  maskOpenMd,
  /native open ([\d.]+) ms \(32k\) \/ ([\d.]+) ms \(128k\); with the\s+Python wire ([\d.]+) \/ ([\d.]+) ms/,
  'mask-open engine-only sentence',
)
addFact(
  'constrain.mask-open.32k.engine-only-ms',
  srcMaskOpen,
  Number(maskOpenEngineOnly[1]),
  'ms',
  'mask_open engine-only native open (JSON-wire path), 32k — candidate engine',
  { note: maskOpenNote },
)
addFact(
  'constrain.mask-open.128k.engine-only-ms',
  srcMaskOpen,
  Number(maskOpenEngineOnly[2]),
  'ms',
  'mask_open engine-only native open (JSON-wire path), 128k — candidate engine',
  { note: maskOpenNote },
)
addFact(
  'constrain.mask-open.32k.python-wire-ms',
  srcMaskOpen,
  Number(maskOpenEngineOnly[3]),
  'ms',
  'mask_open engine-only with the Python wire, 32k — candidate engine',
  { note: maskOpenNote },
)
addFact(
  'constrain.mask-open.128k.python-wire-ms',
  srcMaskOpen,
  Number(maskOpenEngineOnly[4]),
  'ms',
  'mask_open engine-only with the Python wire, 128k — candidate engine',
  { note: maskOpenNote },
)

const maskOpenOfficial = mustMatch(
  maskOpenMd,
  /candidate compile \*\*([\d–]+) ms\*\*\s+\(32k\) \/ \*\*([\d–]+) ms\*\* \(128k\) vs baseline \*\*([\d–]+) ms\*\* \/ \*\*([\d–]+)\s+ms\*\* \(xgrammar's own compile read ([\d–]+) ms in those windows: the host was\s+loaded; the quiet-host baseline receipt reads ([\d–]+) ms \/ ([\d–]+) ms\)\.\s+Peak RSS candidate \*\*([\d.–]+) MB\*\* vs ([\d.–]+) MB at 32k and\s+\*\*([\d.–]+) MB\*\* vs ([\d.–]+) MB at 128k\./,
  'mask-open official script sentence',
)

for (const [vocab, candIdx, baseIdx, pubRssIdx, candRssIdx] of [
  ['32k', 1, 3, 9, 8],
  ['128k', 2, 4, 11, 10],
]) {
  addFact(
    `constrain.mask-open.${vocab}.official-candidate-ms`,
    srcMaskOpen,
    maskOpenOfficial[candIdx],
    'ms',
    `mask_open official-script compile, ${vocab} — candidate (engine + binding)`,
    { note: maskOpenNote },
  )
  addFact(
    `constrain.mask-open.${vocab}.official-baseline-ms`,
    srcMaskOpen,
    maskOpenOfficial[baseIdx],
    'ms',
    `mask_open official-script compile, ${vocab} — baseline 1.8.40.0`,
    { note: maskOpenNote },
  )
  addFact(
    `constrain.mask-open.${vocab}.candidate-rss-mb`,
    srcMaskOpen,
    maskOpenOfficial[candRssIdx],
    'MB',
    `Peak RSS, ${vocab} — rs#1206 candidate`,
    { note: maskOpenNote },
  )
  addFact(
    `constrain.mask-open.${vocab}.published-rss-mb`,
    srcMaskOpen,
    maskOpenOfficial[pubRssIdx],
    'MB',
    `Peak RSS, ${vocab} — published 1.8.40.0`,
    { note: maskOpenNote },
  )
  addFact(
    `constrain.mask-open.${vocab}.quiet-baseline-ms`,
    srcMaskOpen,
    maskOpenOfficial[vocab === '32k' ? 6 : 7],
    'ms',
    `mask_open compile, ${vocab} — quiet-host 1.8.40.0 baseline receipt`,
    { note: maskOpenNote },
  )
}
addFact(
  'constrain.mask-open.xgrammar-official-ms',
  srcMaskOpen,
  maskOpenOfficial[5],
  'ms',
  "xgrammar's own compile in the same loaded-host official-script windows",
  { note: maskOpenNote },
)

// ---------------------------------------------------------------------------
// 12. WASM small-document fixed overhead and cold start, rs#1209 (parsanol-rs)
// ---------------------------------------------------------------------------

const wasmCandPath =
  'benchmarks/published/results/2026-12-31-wasm-small-doc-cold-start.md'
const wasmCandMd = readFile('rs', wasmCandPath)
const wasmCandBase = mustMatch(
  wasmCandMd,
  /crate 1\.8\.41 on base commit\s+`([0-9a-f]{40})` plus the rs#1209 branch/,
  'wasm-small-doc base commit',
)[1]
const wasmCandBytes = mustNum(
  wasmCandMd,
  /wasm candidate build `parsanol_bg\.wasm` ([\d,]+) B/,
  'wasm candidate binary bytes',
)
const wasmCandLoad = mustMatch(
  wasmCandMd,
  /load average at capture start\s+`([^`]+)`; the interleaved micro-comparisons ran at load\s+([\d]+–[\d]+)/,
  'wasm-small-doc host load',
)

const srcWasmCand = registerSource({
  id: 'rs-wasm-small-doc-cold-start',
  repo: 'parsanol-rs',
  path: wasmCandPath,
  url: blobUrl('parsanol-rs', wasmCandPath),
  date: '2026-12-31',
  engine: '1.8.41 + rs#1209 (candidate build; 1.8.42 train)',
  engineCommit: wasmCandBase,
  host: 'Apple M1 Max, 10 cores, macOS 14.1.1 (Darwin 23.1.0) arm64 (heavily shared)',
  hostLoad: `load at capture start ${wasmCandLoad[1].trim()}; interleaved micro-comparisons at ${wasmCandLoad[2]}; baseline is the quiet 1.8.400 receipt`,
})

const wasmCandNote =
  'Candidate build (engine + TS runtime changes) against the released npm 1.8.400 baseline; the release ride re-captures the cold rows on the combined build. Absolute wall p50s are host-inflated; CPU columns and same-process interleaved A/B are the stable readings.'

const wasmDocRow = (doc) =>
  pickRow(
    wasmCandMd,
    (r) => clean(r[0]) === doc,
    `wasm-small-doc row ${doc}`,
  )

function unitPair(cell, re, what) {
  const m = clean(cell).match(re)
  if (!m) fail(`could not parse ${what} from "${cell}"`)
  return [Number(m[1]), Number(m[2])]
}

const wDoc2 = wasmDocRow('doc2.json')
const wDoc0 = wasmDocRow('doc0.json')
const wDoc3 = wasmDocRow('doc3.json')
const wDoc1 = wasmDocRow('doc1.json')

const [doc2Pmin, doc2Pp50] = unitPair(
  wDoc2[3],
  /\(([\d.]+) \/ ([\d.]+) µs\/B\)/,
  'doc2 parsanol µs/B',
)
const [doc2Tmin, doc2Tp50] = unitPair(
  wDoc2[4],
  /\(([\d.]+) \/ ([\d.]+)\)/,
  'doc2 tree-sitter µs/B',
)
const [doc0Pmin, doc0Pp50] = unitPair(
  wDoc0[3],
  /\(([\d.]+) \/ ([\d.]+) µs\/B\)/,
  'doc0 parsanol µs/B',
)
const [doc0Tmin, doc0Tp50] = unitPair(
  wDoc0[4],
  /\(([\d.]+) \/ ([\d.]+)\)/,
  'doc0 tree-sitter µs/B',
)
const [doc3Pcpu] = unitPair(
  wDoc3[5],
  /\(([\d.]+) \/ ([\d.]+)\)/,
  'doc3 parsanol CPU µs/B',
)
const [doc3Tcpu] = unitPair(
  wDoc3[6],
  /\(([\d.]+) \/ ([\d.]+)\)/,
  'doc3 tree-sitter CPU µs/B',
)
const [doc1Pcpu] = unitPair(
  wDoc1[5],
  /\(([\d.]+) \/ ([\d.]+)\)/,
  'doc1 parsanol CPU µs/B',
)
const [doc1Tcpu] = unitPair(
  wDoc1[6],
  /\(([\d.]+) \/ ([\d.]+)\)/,
  'doc1 tree-sitter CPU µs/B',
)
const doc2Released = mustNum(
  wasmCandMd,
  /the released 1\.8\.400 was ([\d.]+) \([\d.]+ µs, [\d.]+× behind\)/,
  'doc2 released 1.8.400 µs/B',
)
const doc0Ratio = mustNum(
  wasmCandMd,
  /doc0 p50 [\d.]+ vs [\d.]+ \(([\d.]+)×\)/,
  'doc0 candidate vs tree-sitter ratio',
)
const doc1Ratio = mustNum(
  wasmCandMd,
  /doc1 CPU min [\d.]+ vs [\d.]+\s+\(([\d.]+)×\)/,
  'doc1 CPU ratio',
)
const doc3Ratio = mustNum(
  wasmCandMd,
  /doc3 CPU min [\d.]+ vs [\d.]+ \(([\d.]+)×\)/,
  'doc3 CPU ratio',
)
const overallCpu = mustMatch(
  wasmCandMd,
  /overall CPU min ([\d.]+) vs ([\d.]+) µs\/B/,
  'overall CPU min parsanol vs tree-sitter',
)

addFact('wasm.candidate.binary-bytes', srcWasmCand, wasmCandBytes, 'B', 'Candidate wasm binary (npm release ride pending)', { note: wasmCandNote })
addFact('wasm.candidate.doc2-parsanol-p50', srcWasmCand, doc2Pp50, 'µs/B', 'WASM raw parse, doc2 (1,507 B) — candidate wall p50', { note: wasmCandNote })
addFact('wasm.candidate.doc2-parsanol-min', srcWasmCand, doc2Pmin, 'µs/B', 'WASM raw parse, doc2 — candidate wall min', { note: wasmCandNote })
addFact('wasm.candidate.doc2-parsanol-p50-us', srcWasmCand, Number(clean(wDoc2[3]).match(/\/ ([\d.]+) µs \(/)[1]), 'µs', 'WASM raw parse, doc2 — candidate wall p50 in µs', { note: wasmCandNote })
addFact('wasm.candidate.doc2-tree-sitter-p50', srcWasmCand, doc2Tp50, 'µs/B', 'WASM raw parse, doc2 — web-tree-sitter wall p50 (same host)', { note: wasmCandNote })
addFact('wasm.candidate.doc2-tree-sitter-min', srcWasmCand, doc2Tmin, 'µs/B', 'WASM raw parse, doc2 — web-tree-sitter wall min', { note: wasmCandNote })
addFact('wasm.candidate.doc2-released-1.8.400', srcWasmCand, doc2Released, 'µs/B', 'WASM raw parse, doc2 — released 1.8.400 wall p50 before the round', { note: wasmCandNote })
addFact('wasm.candidate.doc0-parsanol-p50', srcWasmCand, doc0Pp50, 'µs/B', 'WASM raw parse, doc0 — candidate wall p50', { note: wasmCandNote })
addFact('wasm.candidate.doc0-parsanol-min', srcWasmCand, doc0Pmin, 'µs/B', 'WASM raw parse, doc0 — candidate wall min', { note: wasmCandNote })
addFact('wasm.candidate.doc0-tree-sitter-p50', srcWasmCand, doc0Tp50, 'µs/B', 'WASM raw parse, doc0 — web-tree-sitter wall p50', { note: wasmCandNote })
addFact('wasm.candidate.doc0-tree-sitter-min', srcWasmCand, doc0Tmin, 'µs/B', 'WASM raw parse, doc0 — web-tree-sitter wall min', { note: wasmCandNote })
addFact('wasm.candidate.doc0-ratio', srcWasmCand, doc0Ratio, '×', 'doc0 wall p50: parsanol ÷ web-tree-sitter (below 1 = parsanol faster)', { note: wasmCandNote })
addFact('wasm.candidate.doc1-cpu-min-parsanol', srcWasmCand, doc1Pcpu, 'µs/B', 'WASM raw parse, doc1 — candidate CPU min', { note: wasmCandNote })
addFact('wasm.candidate.doc1-cpu-min-tree-sitter', srcWasmCand, doc1Tcpu, 'µs/B', 'WASM raw parse, doc1 — web-tree-sitter CPU min', { note: wasmCandNote })
addFact('wasm.candidate.doc1-cpu-ratio', srcWasmCand, doc1Ratio, '×', 'doc1 CPU min: parsanol ÷ web-tree-sitter', { note: wasmCandNote })
addFact('wasm.candidate.doc3-cpu-min-parsanol', srcWasmCand, doc3Pcpu, 'µs/B', 'WASM raw parse, doc3 — candidate CPU min', { note: wasmCandNote })
addFact('wasm.candidate.doc3-cpu-min-tree-sitter', srcWasmCand, doc3Tcpu, 'µs/B', 'WASM raw parse, doc3 — web-tree-sitter CPU min', { note: wasmCandNote })
addFact('wasm.candidate.doc3-cpu-ratio', srcWasmCand, doc3Ratio, '×', 'doc3 CPU min: parsanol ÷ web-tree-sitter', { note: wasmCandNote })
addFact('wasm.candidate.overall-cpu-min-parsanol', srcWasmCand, Number(overallCpu[1]), 'µs/B', 'WASM raw parse, corpus overall CPU min — candidate', { note: wasmCandNote })
addFact('wasm.candidate.overall-cpu-min-tree-sitter', srcWasmCand, Number(overallCpu[2]), 'µs/B', 'WASM raw parse, corpus overall CPU min — web-tree-sitter', { note: wasmCandNote })

const wasmAb = mustMatch(
  wasmCandMd,
  /`PargRuntime\.parseShape\(doc2\)` wall min \*\*([\d.]+) µs \(p10 ([\d.]+)\)\*\* vs\s+baseline ([\d.]+) \(([\d.]+)\); `parseShapeBinaryUtf8` \(engine\) ([\d.]+) µs vs\s+baseline `parseShapeBinary` ([\d.]+); `parseShape\(doc0\)` ([\d.]+) vs ([\d.]+)\./,
  'wasm-small-doc interleaved A/B sentence',
)
addFact('wasm.candidate.ab.doc2-parsanol-min-us', srcWasmCand, Number(wasmAb[1]), 'µs', 'Same-process interleaved A/B, doc2 — candidate parseShape wall min', { note: wasmCandNote })
addFact('wasm.candidate.ab.doc2-released-min-us', srcWasmCand, Number(wasmAb[3]), 'µs', 'Same-process interleaved A/B, doc2 — released 1.8.400 wall min', { note: wasmCandNote })
addFact('wasm.candidate.ab.doc0-parsanol-min-us', srcWasmCand, Number(wasmAb[7]), 'µs', 'Same-process interleaved A/B, doc0 — candidate parseShape wall min', { note: wasmCandNote })
addFact('wasm.candidate.ab.doc0-released-min-us', srcWasmCand, Number(wasmAb[8]), 'µs', 'Same-process interleaved A/B, doc0 — released 1.8.400 wall min', { note: wasmCandNote })

function usValue(cell, what) {
  const s = clean(cell)
  const m = s.match(/^([\d.]+) µs$/)
  if (!m) fail(`expected "<n> µs" for ${what}, got "${cell}"`)
  return Number(m[1])
}

const wasmLoadPrefix = (prefix) =>
  pickRow(
    wasmCandMd,
    (r) => clean(r[0]).startsWith(prefix),
    `wasm-small-doc load row "${prefix}"`,
  )

const wcPackedBytes = wasmLoadPrefix('parsanol packed bytes')
const wcPackedFile = wasmLoadPrefix('parsanol packed file')
const wcJson = wasmLoadPrefix('parsanol JSON text')
const wcPackedFirst = pickRow(
  wasmCandMd,
  (r) => clean(r[0]).startsWith('parsanol loadPacked + first parse'),
  'wasm-small-doc loadPacked + first parse row',
)
const wcTsPath = pickRow(
  wasmCandMd,
  (r) => clean(r[0]) === 'web-tree-sitter Language.load(path)',
  'wasm-small-doc tree-sitter path load row',
)
const wcTsBytes = pickRow(
  wasmCandMd,
  (r) => clean(r[0]) === 'web-tree-sitter Language.load(bytes)',
  'wasm-small-doc tree-sitter bytes load row',
)
const wcTsFirst = pickRow(
  wasmCandMd,
  (r) => clean(r[0]).startsWith('web-tree-sitter Language.load(path) + parser'),
  'wasm-small-doc tree-sitter load+first-parse row',
)

addFact('wasm.candidate.load.packed-bytes-min-us', srcWasmCand, usValue(wcPackedBytes[1], 'candidate packed bytes min'), 'µs', 'WASM load, packed bytes — candidate wall min', { note: wasmCandNote })
addFact('wasm.candidate.load.packed-bytes-p50-us', srcWasmCand, usValue(wcPackedBytes[2], 'candidate packed bytes p50'), 'µs', 'WASM load, packed bytes — candidate wall p50', { note: wasmCandNote })
addFact('wasm.candidate.load.packed-file-min-us', srcWasmCand, usValue(wcPackedFile[1], 'candidate packed file min'), 'µs', 'WASM load, packed file — candidate wall min', { note: wasmCandNote })
addFact('wasm.candidate.load.packed-file-p50-us', srcWasmCand, usValue(wcPackedFile[2], 'candidate packed file p50'), 'µs', 'WASM load, packed file — candidate wall p50', { note: wasmCandNote })
addFact('wasm.candidate.load.json-text-min-us', srcWasmCand, usValue(wcJson[1], 'candidate JSON text min'), 'µs', 'WASM load, JSON text — candidate wall min', { note: wasmCandNote })
addFact('wasm.candidate.load.json-text-p50-us', srcWasmCand, usValue(wcJson[2], 'candidate JSON text p50'), 'µs', 'WASM load, JSON text — candidate wall p50', { note: wasmCandNote })
addFact('wasm.candidate.load.packed-plus-first-parse-min-us', srcWasmCand, usValue(wcPackedFirst[1], 'candidate loadPacked + first parse min'), 'µs', 'WASM loadPacked + first parse { } — candidate wall min', { note: wasmCandNote })
addFact('wasm.candidate.load.packed-plus-first-parse-p50-us', srcWasmCand, usValue(wcPackedFirst[2], 'candidate loadPacked + first parse p50'), 'µs', 'WASM loadPacked + first parse { } — candidate wall p50', { note: wasmCandNote })
addFact('wasm.candidate.load.tree-sitter-path-min-us', srcWasmCand, usValue(wcTsPath[1], 'tree-sitter path load min'), 'µs', 'WASM grammar load, web-tree-sitter Language.load(path) — wall min (host-loaded)', { note: wasmCandNote })
addFact('wasm.candidate.load.tree-sitter-path-p50-us', srcWasmCand, usValue(wcTsPath[2], 'tree-sitter path load p50'), 'µs', 'WASM grammar load, web-tree-sitter Language.load(path) — wall p50 (host-loaded)', { note: wasmCandNote })
addFact('wasm.candidate.load.tree-sitter-bytes-min-us', srcWasmCand, usValue(wcTsBytes[1], 'tree-sitter bytes load min'), 'µs', 'WASM grammar load, web-tree-sitter Language.load(bytes) — wall min', { note: wasmCandNote })
addFact('wasm.candidate.load.tree-sitter-bytes-p50-us', srcWasmCand, usValue(wcTsBytes[2], 'tree-sitter bytes load p50'), 'µs', 'WASM grammar load, web-tree-sitter Language.load(bytes) — wall p50', { note: wasmCandNote })
addFact('wasm.candidate.load.tree-sitter-plus-first-parse-min-us', srcWasmCand, usValue(wcTsFirst[1], 'tree-sitter load + first parse min'), 'µs', 'WASM web-tree-sitter Language.load(path) + parser + first parse — wall min', { note: wasmCandNote })
addFact('wasm.candidate.load.tree-sitter-plus-first-parse-p50-ms', srcWasmCand, mustNum(clean(wcTsFirst[2]), /([\d.]+) ms/, 'tree-sitter load + first parse p50 ms'), 'ms', 'WASM web-tree-sitter Language.load(path) + parser + first parse — wall p50', { note: wasmCandNote })

const wColdReady = pickRow(
  wasmCandMd,
  (r) => clean(r[0]) === 'ready',
  'wasm-small-doc cold ready row',
)
const [coldReadyMin, coldReadyP50] = unitPair(
  clean(wColdReady[1]),
  /([\d.]+) ms min \/ ([\d.]+) p50/,
  'cold ready candidate min/p50',
)
const [coldTsMin, coldTsP50] = unitPair(
  clean(wColdReady[2]),
  /([\d.]+) min \/ ([\d.]+) p50/,
  'cold ready tree-sitter min/p50',
)
const [coldRelMin, coldRelP50] = unitPair(
  clean(wColdReady[3]),
  /([\d.]+) min \/ ([\d.]+) p50/,
  'cold ready released min/p50',
)
addFact('wasm.candidate.cold.ready-min-ms', srcWasmCand, coldReadyMin, 'ms', 'WASM cold start (fresh process, ready), candidate — minimum', { note: wasmCandNote })
addFact('wasm.candidate.cold.ready-p50-ms', srcWasmCand, coldReadyP50, 'ms', 'WASM cold start (fresh process, ready), candidate — p50', { note: wasmCandNote })
addFact('wasm.candidate.cold.tree-sitter-min-ms', srcWasmCand, coldTsMin, 'ms', 'WASM cold start, web-tree-sitter — minimum', { note: wasmCandNote })
addFact('wasm.candidate.cold.tree-sitter-p50-ms', srcWasmCand, coldTsP50, 'ms', 'WASM cold start, web-tree-sitter — p50', { note: wasmCandNote })
addFact('wasm.candidate.cold.released-min-ms', srcWasmCand, coldRelMin, 'ms', 'WASM cold start, released 1.8.400 (quiet receipt) — minimum', { note: wasmCandNote })
addFact('wasm.candidate.cold.released-p50-ms', srcWasmCand, coldRelP50, 'ms', 'WASM cold start, released 1.8.400 (quiet receipt) — p50', { note: wasmCandNote })

const coldCandidateRow = pickRow(
  wasmCandMd,
  (r) => clean(r[0]) === 'candidate',
  'wasm-small-doc interleaved cold candidate row',
)
const coldReleasedRow = pickRow(
  wasmCandMd,
  (r) => clean(r[0]) === 'released 1.8.400',
  'wasm-small-doc interleaved cold released row',
)
const coldTreeSitterRow = pickRow(
  wasmCandMd,
  (r) => clean(r[0]) === 'web-tree-sitter',
  'wasm-small-doc interleaved cold tree-sitter row',
)
addFact('wasm.candidate.cold.interleaved-candidate-min-ms', srcWasmCand, leadingDecimal(coldCandidateRow[1], 'interleaved cold candidate ready'), 'ms', 'Interleaved cold children — candidate ready min', { note: wasmCandNote })
addFact('wasm.candidate.cold.interleaved-released-min-ms', srcWasmCand, leadingDecimal(coldReleasedRow[1], 'interleaved cold released ready'), 'ms', 'Interleaved cold children — released 1.8.400 ready min', { note: wasmCandNote })
addFact('wasm.candidate.cold.interleaved-tree-sitter-min-ms', srcWasmCand, leadingDecimal(coldTreeSitterRow[1], 'interleaved cold tree-sitter ready'), 'ms', 'Interleaved cold children — web-tree-sitter ready min', { note: wasmCandNote })

const coldRatio = mustNum(
  wasmCandMd,
  /Candidate ÷ released-1\.8\.400 ready min \*\*([\d.]+)×\*\*/,
  'cold candidate ÷ released ratio',
)
const coldQuiet = mustMatch(
  wasmCandMd,
  /quiet-host candidate estimate of roughly \*\*([\d–]+) ms\*\*/,
  'cold quiet-host estimate',
)[1]
const coldTarget = mustNum(
  wasmCandMd,
  /\*\*Cold ready ≤ (\d+) ms is not demonstrated\.\*\*/,
  'cold ready target',
)
addFact('wasm.candidate.cold.vs-released', srcWasmCand, coldRatio, '×', 'Cold ready min: candidate ÷ released 1.8.400', { note: wasmCandNote })
addFact('wasm.candidate.cold.quiet-estimate-ms', srcWasmCand, coldQuiet, 'ms', 'Cold ready, quiet-host estimate (scaled from the 1.8.400 split)', { note: wasmCandNote })
addFact('wasm.candidate.cold.target-ms', srcWasmCand, coldTarget, 'ms', 'Cold ready target — not demonstrated on the shared host', { note: 'Residual: cold ready ≤ 12 ms not demonstrated; quiet-host estimate 14–15 ms.' })

// ---------------------------------------------------------------------------
// 13. LR lane loop-tail rewind census, rs#1211 (parsanol-rs)
// ---------------------------------------------------------------------------

const lrPath = 'benchmarks/published/results/2026-12-31-lr-loop-rewind-1211.md'
const lrMd = readFile('rs', lrPath)
const lrBase = mustMatch(
  lrMd,
  /on `main` `([0-9a-f]{7,40})` \(the 1\.8\.41 line\)/,
  'lr-loop-rewind base commit',
)[1]
const lrLoad = mustMatch(
  lrMd,
  /load ~([\d]+-[\d]+)\s+during the runs/,
  'lr-loop-rewind host load',
)[1]

const srcLr = registerSource({
  id: 'rs-lr-loop-rewind-1211',
  repo: 'parsanol-rs',
  path: lrPath,
  url: blobUrl('parsanol-rs', lrPath),
  date: '2026-12-31',
  engine: '1.8.41 + rs#1211 (candidate branch rs-5-6-lr-rewind; 1.8.42 train)',
  engineCommit: lrBase,
  host: 'Apple M1 Max, 10 cores, macOS 23.1.0 (shared host)',
  hostLoad: `load ~${lrLoad} during the runs (release profile)`,
})

const lrNote =
  'LR routing census: structured loop bodies back on the LR machine; the loop-body refusal class is gone.'

const lrRow = (name) =>
  pickRow(lrMd, (r) => clean(r[0]) === name, `lr census row ${name}`)

function fraction(cell, what) {
  const m = clean(cell).match(/^([\d,]+)\/([\d,]+)$/)
  if (!m) fail(`expected "<n>/<d>" for ${what}, got "${cell}"`)
  const n = Number(m[1].replace(/,/g, ''))
  const d = Number(m[2].replace(/,/g, ''))
  return { n, d }
}

for (const [name, id] of [
  ['conformance', 'conformance'],
  ['fleet', 'fleet'],
]) {
  const row = lrRow(name)
  const before = fraction(row[1], `lr census ${name} before`)
  const after = fraction(row[2], `lr census ${name} after`)
  addFact(`lr.census.${id}-before`, srcLr, before.n, `of ${before.d}`, `LR-lowered rule sites, ${name} set — before rs#1211`, { note: lrNote })
  addFact(`lr.census.${id}-after`, srcLr, after.n, `of ${after.d}`, `LR-lowered rule sites, ${name} set — after rs#1211`, { note: lrNote })
}

const lrLoopRefusals = mustNum(
  lrMd,
  /The `loop-body` class is gone \(was (\d+) sites\)\./,
  'lr loop-body refusal count',
)
const lrTotals = mustMatch(
  lrMd,
  /After-run totals: (\d+) grammars, (\d+) rule sites, (\d+) on the LR lane/,
  'lr after-run totals',
)
const lrTests = mustNum(
  lrMd,
  /`cargo test --release -p parsanol --lib`: (\d+) passed, 0 failed/,
  'lr lib test count',
)
addFact('lr.loop-body-refusals-before', srcLr, lrLoopRefusals, 'sites', 'Sites refused by the loop-body class before rs#1211 (now gone)', { note: lrNote })
addFact('lr.grammars', srcLr, Number(lrTotals[1]), 'grammars', 'Grammars in the LR routing census after rs#1211', { note: lrNote })
addFact('lr.rule-sites', srcLr, Number(lrTotals[2]), 'sites', 'Rule sites in the LR routing census after rs#1211', { note: lrNote })
addFact('lr.lr-run-sites', srcLr, Number(lrTotals[3]), 'sites', 'Rule sites lowered onto the LR lane (LrRun) after rs#1211', { note: lrNote })
addFact('lr.lib-tests-passed', srcLr, lrTests, 'tests', 'cargo test --release -p parsanol --lib: passed', { note: lrNote })

// ---------------------------------------------------------------------------
// 14. Incremental wire splice and compaction hiccups, rs#1212 (parsanol-rs)
// ---------------------------------------------------------------------------

const splicePath =
  'benchmarks/published/results/2026-12-31-incremental-wire-splice.md'
const spliceMd = readFile('rs', splicePath)
const spliceMeta = mustMatch(
  spliceMd,
  /geometric_model_schema\.exp`\s+\(([\d,]+) B; (\d+) top-level declarations; wire ([\d,]+) B\)/,
  'wire-splice schema/wire bytes',
)
const spliceFresh = mustMatch(
  spliceMd,
  /\| fresh full pipeline[^|]*\| ([\d.]+) ms \| ([\d.]+) ms \(load [^;]*; ([\d.]+) parse\) \|/,
  'wire-splice fresh full pipeline',
)
const spliceCold = mustMatch(
  spliceMd,
  /\| cold session open[^|]*\| ([\d.]+) ms \(\+([\d.]+)%\) \| \*\*([\d.]+) ms \(\+([\d.]+)%\)\*\* \|/,
  'wire-splice cold session open',
)
const spliceMid = mustMatch(
  spliceMd,
  /\| edit \+ normalize \+ wire, middle insert \| ([\d.]+) ms \| \*\*([\d.]+) ms\*\* \|/,
  'wire-splice middle insert',
)
const spliceRep = mustMatch(
  spliceMd,
  /\| 20 repeated same-region edits \| best [\d.]+ \/ avg [\d.]+ \/ worst [\d.]+ ms \| \*\*best ([\d.]+) \/ avg ([\d.]+) \/ worst ([\d.]+) ms\*\* \|/,
  'wire-splice repeated edits',
)
const spliceSeq = mustMatch(
  spliceMd,
  /\| 25-edit schema sequence \| [^|]*\| \*\*best ([\d.]+) \/ avg ([\d.]+) \/ worst ([\d.]+) ms\*\* \|/,
  'wire-splice sequence edits',
)
const spliceAb = mustMatch(
  spliceMd,
  /\| interleaved A\/B vs fresh \| ([\d.]+)× best \/ ([\d.]+)× median \| \*\*([\d.]+)× best \/ ([\d.]+)× median\*\* \|/,
  'wire-splice interleaved A/B',
)
const spliceLoop = mustMatch(
  spliceMd,
  /\| 200-edit memory loop[^|]*\| avg ([\d.]+) \/ worst ([\d.]+) ms \(no wire\) \| \*\*avg ([\d.]+) \/ worst ([\d.]+) ms\*\* \(with wire\) \|/,
  'wire-splice memory loop',
)
const spliceAbFresh = mustMatch(
  spliceMd,
  /fresh full pipeline\s+best ([\d.]+) \/ median ([\d.]+) ms vs session edit best ([\d.]+) \/ median\s+([\d.]+) ms/,
  'wire-splice interleaved A/B details',
)
const spliceWire = mustMatch(
  spliceMd,
  /Wire phase: ~([\d.]+)–([\d.]+) ms per edit[^\n]*\n[^\n]*vs ([\d.]+)–([\d.]+) ms before\./,
  'wire-splice wire phase',
)
const splicePools = mustMatch(
  spliceMd,
  /pools ([\d,]+) at cold → peak ([\d,]+) \(\+[\d.]+%\) → ([\d,]+) after two\s+compactions; cache ([\d,]+) → ([\d,]+); \*\*(\d+)\/(\d+) edits spliced, (\d+) full\s+emits\*\*, ([\d,]+) fragments reused, (\d+) rebuilt/,
  'wire-splice pools/splice counts',
)
const splicePrefix = mustMatch(
  spliceMd,
  /all prefix edits \(offset-0 insert ([\d.]+), prepend ([\d.]+), real-entity\s+rename ([\d.]+)\)/,
  'wire-splice prefix edits',
)

const srcSplice = registerSource({
  id: 'rs-incremental-wire-splice',
  repo: 'parsanol-rs',
  path: splicePath,
  url: blobUrl('parsanol-rs', splicePath),
  date: '2026-12-31',
  engine: '1.8.41 + rs#1212 (engine legs rs#1225; 1.8.42 train)',
  engineCommit: '2256b06184acd7156fcdc79e50ee7cc7dc108d46',
  host: 'Apple M1 Max, macOS 14.1.1 (Darwin 23.1.0), shared host (56 users)',
  hostLoad: 'load 251–311 during the final run; 135–200 during the baseline run (process CPU time)',
})

const spliceNote =
  'Engine legs: parsanol-rs#1225 (squash-merged 2256b06) + expressir-rs ModelJsonSplice; baseline origin/main f50ecf9 (1.8.41). Wire byte parity asserted after every edit.'

const spliceInt = (s) => Number(s.replace(/,/g, ''))

addFact('incr.splice.schema-bytes', srcSplice, spliceInt(spliceMeta[1]), 'B', 'EXPRESS schema used for the incremental wire-splice receipt (geometric_model_schema.exp)', { note: spliceNote })
addFact('incr.splice.declarations', srcSplice, Number(spliceMeta[2]), 'declarations', 'Top-level declarations in the schema (spliced per declaration)', { note: spliceNote })
addFact('incr.splice.wire-bytes', srcSplice, spliceInt(spliceMeta[3]), 'B', 'Model wire size the splice reuses instead of re-emitting', { note: spliceNote })
addFact('incr.splice.fresh-full-ms', srcSplice, Number(spliceFresh[2]), 'ms', 'Fresh full pipeline on this receipt (baseline 160.96 ms; load 251–311)', { note: spliceNote })
addFact('incr.splice.cold-open-ms', srcSplice, Number(spliceCold[3]), 'ms', 'Cold session open (parse + normalize + spliced wire)', { note: spliceNote })
addFact('incr.splice.cold-open-baseline-ms', srcSplice, Number(spliceCold[1]), 'ms', 'Cold session open baseline (+41.6% over the fresh pipeline)', { note: spliceNote })
addFact('incr.splice.cold-open-overhead-pct', srcSplice, Number(spliceCold[4]), '%', 'Cold session open overhead over the fresh pipeline (was 41.6%; target ~10%)', { note: spliceNote })
addFact('incr.splice.edit-mid-insert-ms', srcSplice, Number(spliceMid[2]), 'ms', 'Edit + normalize + wire, middle insert (was ' + spliceMid[1] + ' ms)', { note: spliceNote })
addFact('incr.splice.edit-mid-insert-baseline-ms', srcSplice, Number(spliceMid[1]), 'ms', 'Edit + normalize + wire, middle insert — baseline origin/main f50ecf9', { note: spliceNote })
addFact('incr.splice.repeated-best-ms', srcSplice, Number(spliceRep[1]), 'ms', '20 repeated same-region edits, best (was 10.87 ms)', { note: spliceNote })
addFact('incr.splice.repeated-avg-ms', srcSplice, Number(spliceRep[2]), 'ms', '20 repeated same-region edits, average (was 12.61 ms)', { note: spliceNote })
addFact('incr.splice.repeated-worst-ms', srcSplice, Number(spliceRep[3]), 'ms', '20 repeated same-region edits, worst (was 16.57 ms)', { note: spliceNote })
addFact('incr.splice.sequence-best-ms', srcSplice, Number(spliceSeq[1]), 'ms', '25-edit schema sequence, best (was 10.86 ms)', { note: spliceNote })
addFact('incr.splice.sequence-avg-ms', srcSplice, Number(spliceSeq[2]), 'ms', '25-edit schema sequence, average (was 12.55 ms)', { note: spliceNote })
addFact('incr.splice.sequence-worst-ms', srcSplice, Number(spliceSeq[3]), 'ms', '25-edit schema sequence, worst (was 16.27 ms)', { note: spliceNote })
addFact('incr.splice.ab-speedup-best', srcSplice, Number(spliceAb[3]), '× faster', 'Edit + normalize + wire vs fresh full pipeline, interleaved A/B best (was 13.4×)', { note: spliceNote })
addFact('incr.splice.ab-speedup-median', srcSplice, Number(spliceAb[4]), '× faster', 'Edit + normalize + wire vs fresh full pipeline, interleaved A/B median (was 13.0×)', { note: spliceNote })
addFact('incr.splice.ab-edit-best-ms', srcSplice, Number(spliceAbFresh[3]), 'ms', 'Interleaved A/B session edit, best', { note: spliceNote })
addFact('incr.splice.ab-edit-median-ms', srcSplice, Number(spliceAbFresh[4]), 'ms', 'Interleaved A/B session edit, median', { note: spliceNote })
addFact('incr.splice.ab-fresh-best-ms', srcSplice, Number(spliceAbFresh[1]), 'ms', 'Interleaved A/B fresh full pipeline, best', { note: spliceNote })
addFact('incr.splice.ab-fresh-median-ms', srcSplice, Number(spliceAbFresh[2]), 'ms', 'Interleaved A/B fresh full pipeline, median', { note: spliceNote })
addFact('incr.splice.loop-avg-ms', srcSplice, Number(spliceLoop[3]), 'ms', '200-edit memory loop, average (parse + normalize + spliced wire)', { note: spliceNote })
addFact('incr.splice.loop-worst-ms', srcSplice, Number(spliceLoop[4]), 'ms', '200-edit memory loop, worst (compaction step; was 24.66 ms)', { note: spliceNote })
addFact('incr.splice.wire-phase-max-ms', srcSplice, Number(spliceWire[2]), 'ms', 'Wire phase per edit, maximum (range ' + spliceWire[1] + '–' + spliceWire[2] + ' ms; was ' + spliceWire[3] + '–' + spliceWire[4] + ' ms)', { note: spliceNote })
addFact('incr.splice.wire-phase-before-min-ms', srcSplice, Number(spliceWire[3]), 'ms', 'Wire phase per edit before the round, minimum (range ' + spliceWire[3] + '–' + spliceWire[4] + ' ms)', { note: spliceNote })
addFact('incr.splice.wire-phase-before-max-ms', srcSplice, Number(spliceWire[4]), 'ms', 'Wire phase per edit before the round, maximum', { note: spliceNote })
addFact('incr.splice.loop-edits', srcSplice, Number(mustNum(spliceMd, /^(\d+) same-region edits \(parse \+ incremental normalize \+ spliced wire\):/m, 'wire-splice loop edit count')), 'edits', 'Same-region edits in the memory loop', { note: spliceNote })
addFact('incr.splice.pool-cold', srcSplice, spliceInt(splicePools[1]), 'entries', 'Arena pool entries at cold session open', { note: spliceNote })
addFact('incr.splice.pool-peak', srcSplice, spliceInt(splicePools[2]), 'entries', 'Arena pool entries at peak (+13.2%)', { note: spliceNote })
addFact('incr.splice.pool-after', srcSplice, spliceInt(splicePools[3]), 'entries', 'Arena pool entries after two ranked compactions', { note: spliceNote })
addFact('incr.splice.cache-before', srcSplice, spliceInt(splicePools[4]), 'entries', 'Normalize cache entries at cold open', { note: spliceNote })
addFact('incr.splice.cache-after', srcSplice, spliceInt(splicePools[5]), 'entries', 'Normalize cache entries after 200 edits', { note: spliceNote })
addFact('incr.splice.edits-spliced', srcSplice, Number(splicePools[6]), 'of ' + splicePools[7], 'Edits spliced in the 200-edit loop', { note: spliceNote })
addFact('incr.splice.full-emits', srcSplice, Number(splicePools[8]), '', 'Full wire emits in the 200-edit loop', { note: spliceNote })
addFact('incr.splice.fragments-reused', srcSplice, spliceInt(splicePools[9]), 'fragments', 'Declaration fragments reused over the 200-edit loop', { note: spliceNote })
addFact('incr.splice.prefix-offset0-ms', srcSplice, Number(splicePrefix[1]), 'ms', 'Prefix edit: insert comment at offset 0 (above the 5 ms box)', { note: spliceNote })
addFact('incr.splice.prefix-prepend-ms', srcSplice, Number(splicePrefix[2]), 'ms', 'Prefix edit: prepend a comment (above the 5 ms box)', { note: spliceNote })
addFact('incr.splice.prefix-rename-ms', srcSplice, Number(splicePrefix[3]), 'ms', 'Prefix edit: rename a first-half declaration (above the 5 ms box)', { note: spliceNote })

// ---------------------------------------------------------------------------
// 15. The constrained-decoding official-cell margin under host load, rs#1207
// ---------------------------------------------------------------------------

const marginPath = 'benchmarks/published/results/2026-12-31-mask-cell-margin.md'
const marginMd = readFile('rs', marginPath)
const marginTargets = mustMatch(
  marginMd,
  /hold \*\*32k median ≤ ([\d.]+)\*\* and \*\*128k median ≤ ([\d.]+) µs\/token\*\*/,
  'mask-cell-margin targets',
)
const marginLoad = mustMatch(
  marginMd,
  /load \*\*([\d]+–[\d]+)\*\* throughout this session, so\s+the load ([\d]+–[\d]+) acceptance run and the published-wheel re-measure could\s+not be taken here/,
  'mask-cell-margin host load',
)
const marginEngineSum = mustMatch(
  marginMd,
  /Whole-trajectory sum at 128k: ([\d.]+) µs tracked vs ([\d.]+) µs direct/,
  'mask-cell-margin engine trajectory sum',
)
const marginWarm32 = mustMatch(
  marginMd,
  /\| 32768 \| ([\d–]+) ns \| \*\*([\d–]+) ns\*\* \| ([\d]+) → \*\*([\d]+) ns\*\* \|/,
  'mask-cell-margin warm 32k row',
)
const marginWarm128 = mustMatch(
  marginMd,
  /\| 131072 \| ([\d–]+) ns \| \*\*([\d–]+) ns\*\* \| ([\d]+) → \*\*([\d]+) ns\*\* \|/,
  'mask-cell-margin warm 128k row',
)
const marginOfficial32 = mustMatch(
  marginMd,
  /\*\*32k, 10 legs per side, load 173–178\*\*: leg-median median candidate\s+\*\*([\d.]+) µs\*\* \(min ([\d.]+)\) vs published \*\*([\d.]+) µs\*\* \(min ([\d.]+)\); pooled\s+per-step median ([\d.]+) vs ([\d.]+) µs; unchanged per-step medians ([\d.]+)–([\d.]+)\s+vs ([\d.]+)–([\d.]+); changed steps equal \(step 0 ([\d.]+) vs ([\d.]+) µs\)\./,
  'mask-cell-margin official 32k leg',
)
const marginOfficial128 = mustMatch(
  marginMd,
  /unchanged\s+steps \*\*([\d.]+)–([\d.]+) µs\*\* vs ([\d.]+)–([\d.]+) published/,
  'mask-cell-margin official 128k unchanged range',
)
const margin128Legs = mustMatch(
  marginMd,
  /10\s+legs at load 169–172 read ([\d.]+) published vs ([\d.]+) candidate; 8 legs at\s+load 328–339 read \*\*([\d.]+) candidate vs ([\d.]+) published\*\*; 4 legs at load\s+346–368 read ([\d.]+) vs ([\d.]+)\./,
  'mask-cell-margin 128k leg-median aggregates',
)
const marginCompile = mustMatch(
  marginMd,
  /candidate compile ([\d–]+) ms at 128k vs baseline ([\d–]+) ms/,
  'mask-cell-margin compile range',
)
const marginRss = mustMatch(
  marginMd,
  /peak RSS ([\d.]+)–([\d.]+) MB at 32k and ([\d.]+)–([\d.]+) MB\s+at 128k/,
  'mask-cell-margin peak RSS range',
)
const marginStateKib = mustNum(
  marginMd,
  /The session adds (\d+) KiB of state at 128k/,
  'mask-cell-margin session state',
)
const marginLeak = mustMatch(
  marginMd,
  /RSS is now flat — (\d+) MB over\s+40 000 alternating calls, the published 1\.8\.40\.0 wheel reads (\d+) MB/,
  'mask-cell-margin leak probe',
)

const srcMargin = registerSource({
  id: 'rs-mask-cell-margin',
  repo: 'parsanol-rs',
  path: marginPath,
  url: blobUrl('parsanol-rs', marginPath),
  date: '2026-12-31',
  engine: '1.8.41 + rs#1207 (engine merged c7f0e50; binding parsanol-python#199)',
  engineCommit: 'c7f0e50e6af7f664f459e59d4dd29ab9ac084385',
  host: 'Apple M1 Max, macOS arm64 (shared host)',
  hostLoad: `load ${marginLoad[1]} throughout (the load ${marginLoad[2]} acceptance run and the published-wheel re-measure could not be taken)`,
})

const marginNote =
  'Tracked sparse mask wire (rs#1224) + binding diet (parsanol-python#199): unchanged steps reuse the cached wire bytes; the load 33–67 acceptance run and published-wheel re-measure follow the release train.'

addFact('constrain.margin.target-32k-us', srcMargin, Number(marginTargets[1]), 'µs/token', 'Official-cell 32k median target (≤)', { note: marginNote })
addFact('constrain.margin.target-128k-us', srcMargin, Number(marginTargets[2]), 'µs/token', 'Official-cell 128k median target (≤)', { note: marginNote })
addFact('constrain.margin.engine-trajectory-tracked-us', srcMargin, Number(marginEngineSum[1]), 'µs', 'Whole 128k trajectory, tracked mask wire (engine-only probe)', { note: marginNote })
addFact('constrain.margin.engine-trajectory-direct-us', srcMargin, Number(marginEngineSum[2]), 'µs', 'Whole 128k trajectory, direct mask_for_wire_into (engine-only probe)', { note: marginNote })
addFact('constrain.margin.warm-32k-candidate-ns', srcMargin, marginWarm32[2], 'ns', 'Warm interleaved A/B 32k pass-median range, candidate (published ' + marginWarm32[1] + ' ns)', { note: marginNote })
addFact('constrain.margin.warm-32k-pooled-before-ns', srcMargin, Number(marginWarm32[3]), 'ns', 'Warm interleaved A/B 32k pooled wall min, published 1.8.40.0', { note: marginNote })
addFact('constrain.margin.warm-32k-pooled-min-ns', srcMargin, Number(marginWarm32[4]), 'ns', 'Warm interleaved A/B 32k pooled wall min, candidate', { note: marginNote })
addFact('constrain.margin.warm-128k-candidate-ns', srcMargin, marginWarm128[2], 'ns', 'Warm interleaved A/B 128k pass-median range, candidate (published ' + marginWarm128[1] + ' ns)', { note: marginNote })
addFact('constrain.margin.warm-128k-pooled-before-ns', srcMargin, Number(marginWarm128[3]), 'ns', 'Warm interleaved A/B 128k pooled wall min, published 1.8.40.0', { note: marginNote })
addFact('constrain.margin.warm-128k-pooled-min-ns', srcMargin, Number(marginWarm128[4]), 'ns', 'Warm interleaved A/B 128k pooled wall min, candidate', { note: marginNote })
addFact('constrain.margin.official-32k-candidate-us', srcMargin, Number(marginOfficial32[1]), 'µs/token', 'Official-shape 32k leg-median median, candidate (min ' + marginOfficial32[2] + ' µs)', { note: marginNote })
addFact('constrain.margin.official-32k-published-us', srcMargin, Number(marginOfficial32[3]), 'µs/token', 'Official-shape 32k leg-median median, published 1.8.40.0 (min ' + marginOfficial32[4] + ' µs)', { note: marginNote })
addFact('constrain.margin.official-32k-pooled-candidate-us', srcMargin, Number(marginOfficial32[5]), 'µs/token', 'Official-shape 32k pooled per-step median, candidate', { note: marginNote })
addFact('constrain.margin.official-32k-pooled-published-us', srcMargin, Number(marginOfficial32[6]), 'µs/token', 'Official-shape 32k pooled per-step median, published 1.8.40.0', { note: marginNote })
addFact('constrain.margin.official-32k-unchanged-candidate-us', srcMargin, marginOfficial32[7] + '–' + marginOfficial32[8], 'µs', 'Official-shape 32k unchanged-step medians, candidate (published ' + marginOfficial32[9] + '–' + marginOfficial32[10] + ' µs)', { note: marginNote })
addFact('constrain.margin.official-32k-unchanged-published-us', srcMargin, marginOfficial32[9] + '–' + marginOfficial32[10], 'µs', 'Official-shape 32k unchanged-step medians, published 1.8.40.0', { note: marginNote })
addFact('constrain.margin.official-32k-step0-candidate-us', srcMargin, Number(marginOfficial32[11]), 'µs', 'Official-shape 32k step 0 (changed step), candidate', { note: marginNote })
addFact('constrain.margin.official-32k-step0-published-us', srcMargin, Number(marginOfficial32[12]), 'µs', 'Official-shape 32k step 0 (changed step), published 1.8.40.0', { note: marginNote })
addFact('constrain.margin.official-128k-unchanged-candidate-us', srcMargin, marginOfficial128[1] + '–' + marginOfficial128[2], 'µs', 'Official-shape 128k unchanged-step medians, candidate (published ' + marginOfficial128[3] + '–' + marginOfficial128[4] + ' µs)', { note: marginNote })
addFact('constrain.margin.official-128k-unchanged-published-us', srcMargin, marginOfficial128[3] + '–' + marginOfficial128[4], 'µs', 'Official-shape 128k unchanged-step medians, published 1.8.40.0', { note: marginNote })
addFact('constrain.margin.official-128k-10legs-published-us', srcMargin, Number(margin128Legs[1]), 'µs/token', '128k leg-median aggregate, published 1.8.40.0 (10 legs, load 169–172)', { note: marginNote })
addFact('constrain.margin.official-128k-10legs-candidate-us', srcMargin, Number(margin128Legs[2]), 'µs/token', '128k leg-median aggregate, candidate (10 legs, load 169–172 — noisy)', { note: marginNote })
addFact('constrain.margin.official-128k-8legs-candidate-us', srcMargin, Number(margin128Legs[3]), 'µs/token', '128k leg-median aggregate, candidate (8 legs, load 328–339)', { note: marginNote })
addFact('constrain.margin.official-128k-8legs-published-us', srcMargin, Number(margin128Legs[4]), 'µs/token', '128k leg-median aggregate, published 1.8.40.0 (8 legs, load 328–339)', { note: marginNote })
addFact('constrain.margin.compile-128k-candidate-ms', srcMargin, marginCompile[1], 'ms', 'Official-leg compile at 128k, candidate (bridge to the rs#1206 mask_open win)', { note: marginNote })
addFact('constrain.margin.compile-128k-baseline-ms', srcMargin, marginCompile[2], 'ms', 'Official-leg compile at 128k, baseline 1.8.40.0 (load 330–390)', { note: marginNote })
addFact('constrain.margin.rss-32k-mb', srcMargin, marginRss[1] + '–' + marginRss[2], 'MB', 'Peak RSS at 32k, candidate', { note: marginNote })
addFact('constrain.margin.rss-128k-mb', srcMargin, marginRss[3] + '–' + marginRss[4], 'MB', 'Peak RSS at 128k, candidate', { note: marginNote })
addFact('constrain.margin.session-state-128k-kib', srcMargin, marginStateKib, 'KiB', 'Session state the tracked wire adds at 128k', { note: marginNote })
addFact('constrain.margin.leak-flat-mb', srcMargin, Number(marginLeak[1]), 'MB', 'RSS over 40,000 alternating calls after the leak fix (flat)', { note: marginNote })
addFact('constrain.margin.leak-published-rss-mb', srcMargin, Number(marginLeak[2]), 'MB', 'Published 1.8.40.0 wheel RSS in the same leak probe', { note: marginNote })

// ---------------------------------------------------------------------------
// Assemble and write / check
// ---------------------------------------------------------------------------

const doc = {
  schemaVersion: 1,
  generatedBy: 'scripts/generate-facts.mjs',
  engine: {
    version: workspaceVersion,
    releaseCommit: engineCompat.engine_commit,
    measuredCommit: sameHostCommit,
    releasedAt: engineCompat.released_at,
    runtimes: {
      crates: engineCompat.crates,
      npm: engineCompat.npm,
      pypi: engineCompat.pypi,
      rubygems: engineCompat.rubygems,
      wasm: engineCompat.wasm,
    },
  },
  sources,
  facts,
}

const serialized = JSON.stringify(doc, null, 2) + '\n'

if (!checkOnly) {
  writeFileSync(OUT_FILE, serialized)
  console.log(
    `generate-facts: wrote src/data/facts.json — ${Object.keys(facts).length} facts from ${sources.length} sources`,
  )
  process.exit(0)
}

// --check: compare against the committed file.
if (!existsSync(OUT_FILE)) {
  console.error('generate-facts --check: src/data/facts.json is missing (run the generator)')
  process.exit(1)
}
const committed = readFileSync(OUT_FILE, 'utf8')
if (committed === serialized) {
  console.log(
    `generate-facts --check: src/data/facts.json is current — ${Object.keys(facts).length} facts match ${sources.length} checked-out sources`,
  )
  process.exit(0)
}

let committedDoc = null
try {
  committedDoc = JSON.parse(committed)
} catch {
  console.error('generate-facts --check: committed src/data/facts.json is not valid JSON')
  process.exit(1)
}

const problems = []
const committedFacts = committedDoc.facts || {}
for (const id of Object.keys(facts)) {
  if (!(id in committedFacts)) {
    problems.push(`missing in committed facts.json: ${id}`)
  } else if (JSON.stringify(committedFacts[id]) !== JSON.stringify(facts[id])) {
    problems.push(
      `changed: ${id} — committed ${JSON.stringify(committedFacts[id].value)} ${committedFacts[id].unit || ''}, receipts say ${JSON.stringify(facts[id].value)} ${facts[id].unit || ''}`,
    )
  }
}
for (const id of Object.keys(committedFacts)) {
  if (!(id in facts)) problems.push(`no longer produced by the generator: ${id}`)
}
if (JSON.stringify(committedDoc.engine) !== JSON.stringify(doc.engine)) {
  problems.push(
    `engine block changed — committed ${JSON.stringify(committedDoc.engine)}, receipts say ${JSON.stringify(doc.engine)}`,
  )
}
if (problems.length === 0) {
  problems.push('the facts match but the committed file formatting differs — re-run the generator')
}
console.error('generate-facts --check: src/data/facts.json is stale against the checked-out receipts:')
for (const p of problems) console.error(`  - ${p}`)
console.error('Re-run: node scripts/generate-facts.mjs (with the same checkout env)')
process.exit(1)
