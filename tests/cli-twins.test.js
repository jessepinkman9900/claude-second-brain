// Phase 2 CLI: the MCP tools' CLI twins (read, log, check-source, write-pages, …),
// csb search, ls/doctor --json, csb rebuild, create flags, and the skill
// install fixes (whole skill folders, retiring old skills).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, describe, it } from 'node:test'

const cli = resolve('bin/create.js')
const page = (type, body = '') => `---\ntype: ${type}\nupdated: 2026-11-30\n---\n${body}`
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' })

function makeVault(dir) {
  mkdirSync(join(dir, 'wiki', 'sources'), { recursive: true })
  writeFileSync(join(dir, 'wiki', 'index.md'), page('admin', '# Index\n\n## Topics\n\n## Sources\n'))
  writeFileSync(join(dir, 'wiki', 'kafka.md'), page('topic', '# Kafka\n\nSee [[wiki/index]].\n'))
  git(dir, 'init', '-q')
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.')
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init')
}

describe('csb CLI twins', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'csb-twins-')))
  after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, '.claude-second-brain')
  const vault = join(root, 'work')
  makeVault(vault)
  const brain = (n, p) => `[[brains]]\nname = "${n}"\npath = "${p}"\nqmd_index = "${p}/.qmd/index.sqlite"\n`
  writeFileSync(join(root, 'config.toml'), `default = "work"\n\n${brain('work', vault)}`)
  const env = {
    ...process.env, HOME: home, CSB_NO_QMD: '1',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  }
  const csb = (args, opts = {}) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', ...opts })

  it('ls --json lists brains with page counts and versions', () => {
    const r = csb(['ls', '--json'])
    assert.equal(r.status, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    assert.equal(out.default, 'work')
    assert.deepEqual(
      out.brains.map(b => [b.name, b.default, b.exists, b.indexed, b.pages, b.version, b.outdated]),
      [['work', true, true, false, 2, null, true]],
    )
  })

  it('doctor --json returns structured checks', () => {
    const r = csb(['doctor', '--json'])
    const out = JSON.parse(r.stdout)
    assert.equal(typeof out.ok, 'boolean')
    assert.equal(r.status, out.ok ? 0 : 1)
    assert.ok(out.tools.every(c => ['ok', 'warn', 'fail'].includes(c.status) && c.message))
    assert.equal(out.brains[0].name, 'work')
    assert.ok(out.brains[0].checks.some(c => c.name === 'index' && c.status === 'warn' && c.fix === 'csb reindex work'))
    assert.ok(['running', 'stopped', 'stale', 'unresponsive'].includes(out.server.state))
  })

  it('read runs the bundled page:read for a vault without the script', () => {
    const r = csb(['read', 'wiki/kafka', '--json'])
    assert.equal(r.status, 0, r.stderr)
    const out = JSON.parse(r.stdout)
    assert.equal(out.path, 'wiki/kafka.md')
    assert.match(out.hash, /^[0-9a-f]{12}$/)
  })

  it('write-pages reads stdin, commits, and log shows it', () => {
    const input = JSON.stringify({ kind: 'edit', title: 'Add Zookeeper', pages: [{ path: 'wiki/zookeeper.md', content: page('entity', '# ZooKeeper\n\n[[wiki/kafka]]\n') }] })
    const r = csb(['write-pages', '--json'], { input })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(JSON.parse(r.stdout).commit, /^[0-9a-f]{7,}$/)
    assert.equal(git(vault, 'log', '-1', '--format=%s').stdout.trim(), 'edit: Add Zookeeper')
    const log = JSON.parse(csb(['log', '--json', '--limit', '1']).stdout)
    assert.equal(log.entries[0].title, 'Add Zookeeper')
  })

  it('reports a script error as JSON with its code', () => {
    const input = JSON.stringify({ kind: 'edit', title: 'x', pages: [{ path: 'wiki/kafka.md', content: page('topic', 'x') }] })
    const r = csb(['write-pages', '--json'], { input })
    assert.notEqual(r.status, 0)
    assert.equal(JSON.parse(r.stdout).error.code, 'CONFLICT')
  })

  it('check-source works against --path and --brain', () => {
    const a = JSON.parse(csb(['check-source', 'https://example.com/a', '--json', '--path', vault]).stdout)
    const b = JSON.parse(csb(['check-source', 'https://example.com/a', '--json', '--brain', 'work']).stdout)
    assert.equal(a.status, 'new')
    assert.deepEqual(a, b)
  })

  it('runs the vault\'s own pnpm script and makes --input absolute', () => {
    const wrapped = join(home, 'wrapped')
    makeVault(wrapped)
    writeFileSync(join(wrapped, 'package.json'), JSON.stringify({ scripts: { 'pages:write': 'node scripts/pages/write.js' } }))
    const bin = join(home, 'bin')
    mkdirSync(bin, { recursive: true })
    const log = join(home, 'pnpm.log')
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 10.8.0; exit 0; fi\necho "$PWD $*" >> "${log}"\n`, { mode: 0o755 })
    const r = spawnSync(process.execPath, [cli, 'write-pages', '--path', wrapped, '--input', 'change.json', '--json'], {
      env: { ...env, PATH: `${bin}:${process.env.PATH}`, CSB_USE_MISE: '' }, encoding: 'utf8', cwd: home,
    })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readFileSync(log, 'utf8').trim(), `${wrapped} --silent pages:write --input ${join(home, 'change.json')} --json`)
  })

  it('prints the script help for --help and csb help <twin>', () => {
    assert.match(csb(['save-conversation', '--help']).stdout, /conversation:save/)
    assert.match(csb(['help', 'ingest-source']).stdout, /source:ingest/)
  })

  it('search skips brains without an index and explains the fix', () => {
    const r = csb(['search', 'kafka', '--json'])
    assert.equal(r.status, 1)
    const out = JSON.parse(r.stdout)
    assert.equal(out.error.code, 'INDEX_MISSING')
    assert.equal(out.error.hint, 'csb reindex work')
    assert.match(csb(['search', 'kafka', '--mode', 'fuzzy', '--json']).stdout, /mode must be one of: keyword, semantic, hybrid/)
  })

  it('rebuild needs --yes without a terminal, then deletes the index and runs setup + reindex', () => {
    const r = csb(['rebuild'])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr + r.stdout, /--yes/)

    const v = join(home, 'rb')
    makeVault(v)
    writeFileSync(join(v, 'package.json'), JSON.stringify({ scripts: { 'qmd:setup': 'x', 'qmd:reindex': 'y' } }))
    mkdirSync(join(v, 'node_modules'))
    mkdirSync(join(v, '.qmd'))
    writeFileSync(join(v, '.qmd', 'index.sqlite'), 'old')
    const bin = join(home, 'bin-rb')
    mkdirSync(bin, { recursive: true })
    const log = join(home, 'pnpm-rb.log')
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 10.8.0; exit 0; fi\necho "$*" >> "${log}"\n`, { mode: 0o755 })
    const ok = spawnSync(process.execPath, [cli, 'rebuild', '--path', v, '--yes'], {
      env: { ...env, PATH: `${bin}:${process.env.PATH}`, CSB_USE_MISE: '' }, encoding: 'utf8',
    })
    assert.equal(ok.status, 0, ok.stderr)
    assert.equal(existsSync(join(v, '.qmd', 'index.sqlite')), false)
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['--silent qmd:setup', '--silent qmd:reindex'])
  })

  it('create checks its flags before doing anything', () => {
    assert.match(csb(['create', '--yes']).stdout + csb(['create', '--yes']).stderr, /needs a brain name/)
    const bad = csb(['create', 'x', '--remote', 'gitlab'])
    assert.match(bad.stdout + bad.stderr, /--remote must be github, cloudflare or none/)
    for (const name of ['search', 'read', 'rebuild', 'write-pages']) {
      const r = csb(['create', name, '--yes'])
      assert.match(r.stdout + r.stderr, /is a csb command/, name)
    }
  })
})

describe('skill install fixes', () => {
  // agents.js reads HOME at import time, so run each check in a child with its own HOME.
  const runIn = (home, code) => spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' }, encoding: 'utf8', cwd: resolve('.'),
  })

  it('writeCanonicalSkill writes nested files (references/…)', () => {
    const home = mkdtempSync(join(tmpdir(), 'csb-c1-'))
    const r = runIn(home, `
      import { writeCanonicalSkill } from ${JSON.stringify(resolve('bin/agents.js'))}
      await writeCanonicalSkill('second-brain', { 'SKILL.md': 'a', 'references/ingest.md': 'b' })`)
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readFileSync(join(home, '.agents/skills/second-brain/references/ingest.md'), 'utf8'), 'b')
    rmSync(home, { recursive: true, force: true })
  })

  it('plans removal of retired skills: unedited copies and our links go, edited ones are flagged', () => {
    const home = mkdtempSync(join(tmpdir(), 'csb-c2-'))
    const template = join(home, 'template') // a "2.0" template that no longer ships the old skills
    mkdirSync(join(template, '.claude', 'skills', 'second-brain'), { recursive: true })
    const shipped = readFileSync(resolve('tests/fixtures/skills-1.4.0/brain-search/SKILL.md'))
    const vault = join(home, 'vault')
    for (const dir of ['.claude/skills/brain-search', '.agents/skills/brain-search', '.claude/skills/lint']) {
      mkdirSync(join(vault, dir), { recursive: true })
    }
    writeFileSync(join(vault, '.claude/skills/brain-search/SKILL.md'), shipped)
    writeFileSync(join(vault, '.agents/skills/brain-search/SKILL.md'), shipped + '\nmy edit\n')
    writeFileSync(join(vault, '.claude/skills/lint/SKILL.md'), 'something csb recorded')
    mkdirSync(join(vault, '.csb'))
    const sha = createHash('sha256').update('something csb recorded').digest('hex')
    writeFileSync(join(vault, '.csb/manifest.json'), JSON.stringify({ version: '1.4.0', files: { '.claude/skills/lint/SKILL.md': sha } }))

    const global = join(home, '.agents/skills/brain-search')
    mkdirSync(global, { recursive: true })
    writeFileSync(join(global, 'SKILL.md'), shipped)
    writeFileSync(join(global, '.csb-version'), '{"version":"1.4.0"}')
    mkdirSync(join(home, '.claude/skills'), { recursive: true })
    symlinkSync('../../.agents/skills/brain-search', join(home, '.claude/skills/brain-search'))
    mkdirSync(join(home, '.claude/skills/brain-ingest')) // not installed by csb: no .csb-version
    writeFileSync(join(home, '.claude/skills/brain-ingest/SKILL.md'), 'mine')

    const r = runIn(home, `
      import { planRetire } from ${JSON.stringify(resolve('bin/retire.js'))}
      const plan = planRetire({ template: ${JSON.stringify(template)}, vault: ${JSON.stringify(vault)}, global: true })
      console.log(JSON.stringify(plan.map(e => [e.path.replace(${JSON.stringify(home + '/')}, ''), e.status]).sort()))`)
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), [
      ['.agents/skills/brain-search', 'unedited'],
      ['.claude/skills/brain-search', 'link'],
      ['vault/.agents/skills/brain-search', 'edited'],
      ['vault/.claude/skills/brain-search', 'unedited'],
      ['vault/.claude/skills/lint', 'unedited'],
    ])
    rmSync(home, { recursive: true, force: true })
  })

  it('retires nothing while the template still ships the skill', () => {
    const r = runIn(mkdtempSync(join(tmpdir(), 'csb-c2b-')), `
      import { retiredSkills } from ${JSON.stringify(resolve('bin/retire.js'))}
      console.log(JSON.stringify(retiredSkills(${JSON.stringify(resolve('template'))})))`)
    assert.equal(r.status, 0, r.stderr)
    assert.ok(Array.isArray(JSON.parse(r.stdout)))
  })
})
