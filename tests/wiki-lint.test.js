// The vault's deterministic wiki lint (template/scripts/lint/wiki-lint.js),
// which the /lint skill runs before its judgment-based checks.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const script = join(root, 'template', 'scripts', 'lint', 'wiki-lint.js')
const { lintVault, extractLinks, parseFrontmatter } = await import(script)

const fm = (type, extra = '') => `---\ntype: ${type}\n${extra}updated: 2026-11-30\n---\n`

function vault(files) {
  const dir = mkdtempSync(join(tmpdir(), 'csb-lint-'))
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true })
    writeFileSync(join(dir, p), body)
  }
  return dir
}

const run = (dir, ...args) => spawnSync(process.execPath, [script, '--vault', dir, ...args], { encoding: 'utf8' })

describe('wiki-lint', () => {
  const dirs = []
  after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })))

  it('passes the empty template wiki', () => {
    const r = run(join(root, 'template'))
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /0 errors, 0 warnings/)
  })

  const dir = vault({
    'wiki/index.md': fm('admin') + '- [[wiki/kafka]]\n- [[wiki/sources/kafka-paper|Kafka paper]]\n- [[wiki/zookeeper]]\n',
    'wiki/log.md': fm('admin') + '[[wiki/lonely]] [[wiki/sources/kafka-paper]]\n',
    'wiki/overview.md': fm('overview') + 'See [[wiki/kafka#Design]].\n',
    'wiki/kafka.md': fm('entity', 'sources: ["[[wiki/sources/kafka-paper]]"]\n') +
      'Uses [[wiki/zookeeper]] and [[wiki/raft]].\nShort form: [[kafka-paper]].\n' +
      '```\n[[wiki/inside-code-fence]]\n```\nInline `[[wiki/inline-code]]` is ignored.\n' +
      '> [!WARNING] Contradiction\n> two sources disagree\n',
    'wiki/sources/kafka-paper.md': fm('source-summary') + 'About [[wiki/kafka]]. Also [[wiki/raft]].\n',
    'wiki/lonely.md': fm('topic') + 'Nobody links here except the log.\n',
    'wiki/zookeeper.md': '# No frontmatter\n',
    'wiki/bad-type.md': '---\ntype: note\nupdated: 2026-13-45\n---\n[[wiki/kafka]]\n',
  })
  dirs.push(dir)
  const report = lintVault(dir)
  const of = check => report.issues.filter(i => i.check === check)

  it('reports broken links with line numbers, ignoring code', () => {
    const broken = of('broken-link')
    assert.deepEqual(broken.map(i => `${i.page}:${i.line} ${i.target}`).sort(), [
      'wiki/kafka.md:6 wiki/raft',
      'wiki/sources/kafka-paper.md:5 wiki/raft',
    ])
    assert.deepEqual(report.missing_pages, [
      { target: 'wiki/raft', count: 2, from: ['wiki/kafka.md', 'wiki/sources/kafka-paper.md'] },
    ])
  })

  it('flags bare-name links that only resolve by file name', () => {
    assert.deepEqual(of('short-link').map(i => [i.page, i.target, i.resolved]), [
      ['wiki/kafka.md', 'kafka-paper', 'wiki/sources/kafka-paper.md'],
    ])
  })

  it('finds orphans, not counting links from the log', () => {
    assert.deepEqual(of('orphan').map(i => i.page).sort(), ['wiki/bad-type.md', 'wiki/lonely.md'])
  })

  it('checks frontmatter type and updated', () => {
    assert.deepEqual(of('frontmatter').map(i => `${i.page} ${i.message}`).sort(), [
      'wiki/bad-type.md invalid type "note" (expected one of: overview, topic, entity, source-summary, qa, admin)',
      'wiki/bad-type.md invalid updated date "2026-13-45" (expected YYYY-MM-DD)',
      'wiki/zookeeper.md missing frontmatter (needs at least `type` and `updated`)',
    ])
  })

  it('lists contradiction callouts', () => {
    assert.deepEqual(of('contradiction').map(i => `${i.page}:${i.line}`), ['wiki/kafka.md:12'])
  })

  it('exits 1 on errors and emits JSON with --json', () => {
    const r = run(dir, '--json')
    assert.equal(r.status, 1)
    const json = JSON.parse(r.stdout)
    assert.deepEqual(json.summary, { errors: 5, warnings: 3, info: 1 })
  })

  it('exits 2 when there is no wiki/', () => {
    const empty = vault({ 'README.md': 'hi' })
    dirs.push(empty)
    assert.equal(run(empty).status, 2)
  })

  it('parses links and frontmatter edge cases', () => {
    assert.deepEqual(extractLinks('[[#same-page]] ![[wiki/img.png]] [[wiki/a\\|alias]] [[wiki/b^block]]').map(l => l.target),
      ['wiki/img.png', 'wiki/a', 'wiki/b'])
    assert.equal(parseFrontmatter('no frontmatter'), null)
    assert.deepEqual(parseFrontmatter('---\ntype: "topic"\nupdated: 2026-01-01 # note\n---\n').fields,
      { type: 'topic', updated: '2026-01-01' })
  })
})
