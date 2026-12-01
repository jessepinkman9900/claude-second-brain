// Ctrl-C at any interactive prompt must abort the command with exit code 130
// (128 + SIGINT) and a "Cancelled" note, not exit 0 as if it had succeeded.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, describe, it } from 'node:test'

const cli = resolve('bin/create.js')
const fakeTty = resolve('tests/fixtures/fake-tty.js')
const CTRL_C = '\x03'

describe('Ctrl-C at a prompt', () => {
  const home = mkdtempSync(join(tmpdir(), 'csb-cancel-'))
  after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, '.claude-second-brain')
  const brain = n => `[[brains]]\nname = "${n}"\npath = "${join(root, n)}"\nqmd_index = "${join(root, n)}/.qmd/index.sqlite"\n`
  mkdirSync(join(root, 'notes'), { recursive: true })

  // An old-looking brain so `csb upgrade` has changes to confirm.
  const legacy = join(root, 'legacy')
  cpSync(resolve('template'), legacy, { recursive: true })
  renameSync(join(legacy, '.gitignore.template'), join(legacy, '.gitignore'))
  writeFileSync(join(legacy, 'CLAUDE.md'), 'old schema\n')
  for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'init']]) {
    spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: legacy })
  }
  writeFileSync(join(root, 'config.toml'), `default = "notes"\n\n${brain('notes')}\n${brain('legacy')}`)

  // Run csb as if in a terminal and press Ctrl-C at the first prompt.
  const press = (...args) => spawnSync(process.execPath, ['--import', fakeTty, cli, ...args], {
    env: { ...process.env, HOME: home, CI: '', CSB_AGENTS: '' },
    input: CTRL_C,
    encoding: 'utf8',
    timeout: 20_000,
  })

  const cases = [
    ['lint', ['lint'], /Which brain\(s\) to lint\?/, /Cancelled\./],
    ['reindex', ['reindex'], /Which brain\(s\) to reindex\?/, /Cancelled\./],
    ['rm', ['rm', 'notes'], /Remove 1 brain\?/, /Cancelled\./],
    ['create', ['create'], /Name of the brain\?/, /Setup cancelled\./],
    ['skills', ['skills'], /Install skills for which agents\?/, /Cancelled\./],
    ['upgrade', ['upgrade', 'legacy'], /Apply these changes to legacy\?/, /Cancelled\./],
  ]
  for (const [name, args, prompt, message] of cases) {
    it(`${name} exits 130`, () => {
      const r = press(...args)
      assert.equal(r.status, 130, `status ${r.status} signal ${r.signal}\n${r.stdout}${r.stderr}`)
      assert.match(r.stdout, prompt)
      assert.match(r.stdout, message)
    })
  }

  it('leaves the brains untouched', () => {
    assert.ok(existsSync(join(root, 'notes')))
    assert.match(readFileSync(join(root, 'config.toml'), 'utf8'), /name = "notes"/)
    assert.equal(readFileSync(join(legacy, 'CLAUDE.md'), 'utf8'), 'old schema\n')
  })
})
