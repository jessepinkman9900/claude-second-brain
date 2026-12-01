// `csb lint`: runs the wiki lint on registered brains or any vault folder.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, describe, it } from 'node:test'

const cli = resolve('bin/create.js')
const page = (type, body = '') => `---\ntype: ${type}\nupdated: 2026-11-30\n---\n${body}`

function makeVault(dir, broken) {
  mkdirSync(join(dir, 'wiki'), { recursive: true })
  writeFileSync(join(dir, 'wiki', 'index.md'), page('admin', broken ? '[[wiki/missing]]\n' : ''))
}

describe('csb lint', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'csb-lint-cli-')))
  after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, '.claude-second-brain')
  const clean = join(root, 'clean')
  const broken = join(root, 'broken')
  const loose = join(home, 'loose-vault') // not registered
  makeVault(clean, false)
  makeVault(broken, true)
  makeVault(loose, true)
  const brain = (n, p) => `[[brains]]\nname = "${n}"\npath = "${p}"\nqmd_index = "${p}/.qmd/index.sqlite"\n`
  writeFileSync(join(root, 'config.toml'), `default = "clean"\n\n${brain('clean', clean)}\n${brain('broken', broken)}`)
  const env = { ...process.env, HOME: home }
  const run = (...args) => spawnSync(process.execPath, [cli, 'lint', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  it('lints the default brain when not interactive', () => {
    const r = run()
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`checked in ${clean}`))
  })

  it('lints named brains and exits 1 when one has errors', () => {
    const r = run('clean', '--brain', 'broken')
    assert.equal(r.status, 1)
    assert.match(r.stdout, /── clean[\s\S]*── broken/)
    assert.match(r.stdout, /\[\[wiki\/missing\]\] points to no file/)
  })

  it('lints any folder with --path, using the bundled script', () => {
    const r = run('--path', loose, '--json')
    assert.equal(r.status, 1)
    assert.equal(JSON.parse(r.stdout).summary.errors, 1)
  })

  it('returns one JSON array for several targets', () => {
    const r = run('--all', '--json')
    assert.equal(r.status, 1)
    const out = JSON.parse(r.stdout)
    assert.deepEqual(out.map(o => [o.target, o.exitCode, o.report.summary.errors]), [['clean', 0, 0], ['broken', 1, 1]])
  })

  it('rejects unknown options and a missing --path value', () => {
    assert.match(run('--nope').stderr + run('--nope').stdout, /Unknown option: --nope/)
    assert.match(run('--path').stderr + run('--path').stdout, /--path requires a folder path/)
  })

  it('runs the vault\'s own `pnpm wiki:lint`, passing --json through', () => {
    const wrapped = join(home, 'wrapped')
    makeVault(wrapped, false)
    writeFileSync(join(wrapped, 'package.json'), JSON.stringify({ scripts: { 'wiki:lint': 'node scripts/lint/wiki-lint.js', 'lint:wiki': 'node scripts/lint/wiki-lint.js' } }))
    const bin = join(home, 'bin')
    mkdirSync(bin, { recursive: true })
    const log = join(home, 'pnpm.log')
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 10.8.0; exit 0; fi\necho "$PWD $*" >> "${log}"\necho '{"summary":{"errors":0}}'\n`, { mode: 0o755 })
    const r = spawnSync(process.execPath, [cli, 'lint', '--path', wrapped, '--json'], {
      env: { ...env, PATH: `${bin}:${process.env.PATH}`, CSB_USE_MISE: '' }, encoding: 'utf8',
    })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readFileSync(log, 'utf8').trim(), `${wrapped} --silent wiki:lint --json`)
  })

  it('falls back to `pnpm lint:wiki` in 1.x vaults', () => {
    const wrapped = join(home, 'wrapped1x')
    makeVault(wrapped, false)
    writeFileSync(join(wrapped, 'package.json'), JSON.stringify({ scripts: { 'lint:wiki': 'node scripts/lint/wiki-lint.js' } }))
    const bin = join(home, 'bin')
    mkdirSync(bin, { recursive: true })
    const log = join(home, 'pnpm1x.log')
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 10.8.0; exit 0; fi\necho "$PWD $*" >> "${log}"\necho '{"summary":{"errors":0}}'\n`, { mode: 0o755 })
    const r = spawnSync(process.execPath, [cli, 'lint', '--path', wrapped, '--json'], {
      env: { ...env, PATH: `${bin}:${process.env.PATH}`, CSB_USE_MISE: '' }, encoding: 'utf8',
    })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readFileSync(log, 'utf8').trim(), `${wrapped} --silent lint:wiki --json`)
  })

  it('prints help with --help', () => {
    const r = run('--help')
    assert.equal(r.status, 0)
    assert.match(r.stdout, /--path <dir>/)
  })
})
