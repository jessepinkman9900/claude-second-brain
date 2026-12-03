// `csb reindex`: runs `pnpm --silent qmd:reindex` in registered brains or any vault folder.
// A fake pnpm on PATH records each call instead of downloading models.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, beforeEach, describe, it } from 'node:test'

const cli = resolve('bin/create.js')

describe('csb reindex', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'csb-reindex-')))
  after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, '.claude-second-brain')
  const vault = (dir, { deps = true } = {}) => {
    mkdirSync(join(dir, 'scripts', 'qmd'), { recursive: true })
    writeFileSync(join(dir, 'scripts', 'qmd', 'reindex.ts'), '')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { 'qmd:reindex': 'tsx scripts/qmd/reindex.ts' } }))
    if (deps) mkdirSync(join(dir, 'node_modules'), { recursive: true })
    return dir
  }
  const a = vault(join(root, 'a'))
  const b = vault(join(root, 'b'), { deps: false })
  const loose = vault(join(home, 'loose'))
  const notVault = join(home, 'empty'); mkdirSync(notVault)
  const brain = (n, p) => `[[brains]]\nname = "${n}"\npath = "${p}"\nqmd_index = "${p}/.qmd/index.sqlite"\n`
  writeFileSync(join(root, 'config.toml'), `default = "a"\n\n${brain('a', a)}\n${brain('b', b)}`)

  const bin = join(home, 'bin'); mkdirSync(bin)
  const log = join(home, 'pnpm.log')
  writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 10.8.0; exit 0; fi\necho "$PWD $*" >> "${log}"\n`, { mode: 0o755 })
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CSB_USE_MISE: '' }
  const run = (...args) => spawnSync(process.execPath, [cli, 'reindex', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
  beforeEach(() => rmSync(log, { force: true }))

  it('reindexes the default brain when not interactive', () => {
    const r = run()
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.deepEqual(calls(), [`${a} --silent qmd:reindex`])
  })

  it('installs dependencies first when node_modules is missing', () => {
    assert.equal(run('--all').status, 0)
    assert.deepEqual(calls(), [`${a} --silent qmd:reindex`, `${b} install`, `${b} --silent qmd:reindex`])
  })

  it('reindexes any vault folder with --path', () => {
    assert.equal(run('--path', loose).status, 0)
    assert.deepEqual(calls(), [`${loose} --silent qmd:reindex`])
  })

  it('fails for a folder that is not a brain vault, but still runs the others', () => {
    const r = run('--path', notVault, 'a')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /not a brain vault: no "qmd:reindex" script/)
    assert.deepEqual(calls(), [`${a} --silent qmd:reindex`])
  })

  it('rejects unknown options and prints help', () => {
    assert.match(run('--json').stderr + run('--json').stdout, /Unknown option: --json/)
    const h = run('--help')
    assert.equal(h.status, 0)
    assert.match(h.stdout, /pnpm qmd:reindex/)
  })
})
