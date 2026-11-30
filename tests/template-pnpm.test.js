// The vault's pnpm build allowlist lives in pnpm-workspace.yaml (pnpm 11+ no
// longer reads the "pnpm" field in package.json). pnpm 10 reads
// onlyBuiltDependencies and pnpm 11+ reads allowBuilds, so both must list the
// same packages.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const template = join(dirname(fileURLToPath(import.meta.url)), '..', 'template')

function section(yaml, key) {
  const lines = yaml.split('\n')
  const start = lines.indexOf(`${key}:`)
  assert.notEqual(start, -1, `${key} missing from pnpm-workspace.yaml`)
  const out = []
  for (const l of lines.slice(start + 1)) {
    if (!l.startsWith('  ')) break
    out.push(l.trim().replace(/^- /, '').replace(/: true$/, ''))
  }
  return out.sort()
}

describe('template pnpm settings', () => {
  it('keeps no "pnpm" field in package.json', () => {
    const pkg = JSON.parse(readFileSync(join(template, 'package.json'), 'utf8'))
    assert.equal(pkg.pnpm, undefined)
  })

  it('lists the same packages for pnpm 10 and pnpm 11+', () => {
    const yaml = readFileSync(join(template, 'pnpm-workspace.yaml'), 'utf8')
    const only = section(yaml, 'onlyBuiltDependencies')
    assert.ok(only.includes('better-sqlite3'))
    assert.deepEqual(section(yaml, 'allowBuilds'), only)
  })
})
