#!/usr/bin/env node
import { cp, rename, access, readFile, writeFile, mkdir, rm } from "fs/promises"
import { existsSync, readFileSync, readdirSync } from "fs"
import { join, dirname, resolve as resolvePath } from "path"
import { spawn, spawnSync } from "child_process"
import { homedir } from "os"
import * as p from "@clack/prompts"
import pc from "picocolors"
import {
  AGENTS, AGENT_IDS, CANONICAL_GLOBAL_DIR, detectAgents,
  installProjectSkills, linkGlobalSkill, parseAgentFlags, resolveAgents, writeCanonicalSkill,
} from "./agents.js"
import { CSB_CONFIG, CSB_ROOT, parseConfig } from "./config.js"
import {
  GLOBAL_SKILLS, RETIRED_SKILLS, TEMPLATE, commandExists, readSkillVersion, systemPnpmUsable, toDisplayPath, version,
} from "./env.js"
import { cmdMcp, registerMcp } from "./mcp.js"
import { runDoctor } from "./doctor.js"
import { applyRetire, planRetire } from "./retire.js"
import { brainsData, searchBrains, toolError } from "./brains.js"
import { applyUpgrade, compareVersions, managedEntries, planHasChanges, planUpgrade, readManifest, writeManifest } from "./upgrade.js"


// Non-interactive commands — output piped (won't corrupt spinner)
function run(cmd, cwd) {
  const result = spawnSync(cmd[0], cmd.slice(1), { cwd, stdio: "pipe" })
  return result.status === 0
}

// Like `run`, but returns captured stdout/stderr so callers can surface the
// real failure to the user instead of a generic "failed" message.
function runCapture(cmd, cwd) {
  const result = spawnSync(cmd[0], cmd.slice(1), { cwd, stdio: "pipe", encoding: "utf8" })
  return {
    ok: result.status === 0,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  }
}

// Pick the most informative tail of a child process's output for an error message.
function tailForError({ stdout, stderr }, lines = 10) {
  const source = (stderr && stderr.trim()) ? stderr : stdout
  const trimmed = (source || "").trim()
  if (!trimmed) return ""
  return trimmed.split("\n").slice(-lines).join("\n")
}

// Async variant for long-running steps: doesn't block the event loop, so the
// spinner keeps animating. `onLine` receives each non-empty output line.
function runAsync(cmd, cwd, { onLine } = {}) {
  return new Promise(resolve => {
    let stdout = ""
    let stderr = ""
    let child
    try {
      child = spawn(cmd[0], cmd.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"] })
    } catch (err) {
      resolve({ ok: false, stdout, stderr: err.message })
      return
    }
    const feed = chunk => {
      if (!onLine) return
      for (const line of chunk.split(/\r?\n|\r/)) {
        const clean = stripAnsi(line).trim()
        if (clean) onLine(clean)
      }
    }
    child.stdout.on("data", d => { const t = d.toString(); stdout += t; feed(t) })
    child.stderr.on("data", d => { const t = d.toString(); stderr += t; feed(t) })
    child.on("error", err => resolve({ ok: false, stdout, stderr: stderr + err.message }))
    child.on("close", code => resolve({ ok: code === 0, stdout, stderr }))
  })
}

// Run a long step under the spinner, showing elapsed time and the latest
// line of output so it's obvious the CLI isn't stuck.
async function runStep(spin, label, cmd, cwd) {
  const started = Date.now()
  let last = ""
  const render = () => {
    const secs = Math.round((Date.now() - started) / 1000)
    // Keep the spinner on one line: a message that wraps makes the spinner
    // redraw onto a new line every tick in narrower terminals.
    const head = `${label} (${secs}s)`
    const room = Math.min(60, (process.stdout.columns || 80) - head.length - 8)
    const detail = last && room >= 12 ? `  ${pc.dim(truncate(last, room - 1))}` : ""
    spin.message(`${label} ${pc.dim(`(${secs}s)`)}${detail}`)
  }
  spin.start(label)
  const timer = setInterval(render, 1000)
  try {
    const res = await runAsync(cmd, cwd, { onLine: l => { last = l } })
    return { ...res, seconds: Math.round((Date.now() - started) / 1000) }
  } finally {
    clearInterval(timer)
  }
}

// Interactive commands (e.g. gh auth login) — must inherit stdio; call outside spinner
function runInteractive(cmd, cwd) {
  const result = spawnSync(cmd[0], cmd.slice(1), { cwd, stdio: "inherit" })
  return result.status === 0
}

// True when `csb` resolves to a global install. Under npx, PATH also holds the
// package's own temporary bin, so look outside npm's _npx cache.
function globalCsb() {
  const r = spawnSync("which", ["-a", "csb"], { stdio: "pipe", encoding: "utf8" })
  return (r.stdout || "").split("\n").some(p => p.trim() && !p.includes("_npx") && !p.includes("node_modules/.bin"))
}

async function patchVault(targetDir, brainName) {
  // Only __BRAIN_NAME__ is substituted — all path resolution happens at
  // invocation time via the `claude-second-brain` CLI subcommands.
  const readmePath = join(targetDir, "README.md")
  try {
    let readme = await readFile(readmePath, "utf8")
    readme = readme.replaceAll("__BRAIN_NAME__", brainName)
    await writeFile(readmePath, readme, "utf8")
  } catch (err) {
    if (err.code !== "ENOENT") throw err
  }
}

// Resolve the `wrangler` CLI as either an installed binary or `npx wrangler` fallback.
function resolveWranglerCli() {
  if (commandExists("wrangler")) return { cmd: "wrangler", prefix: [] }
  return { cmd: "npx", prefix: ["wrangler"] }
}

// Strip ANSI escape sequences that wrangler injects into stdout.
function stripAnsi(s) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1B\[[0-9;]*[A-Za-z]/g, "")
}

// Wrangler prints a decorative banner (⛅, ❅, etc.) alongside the token.
// Find the actual token line — a long run of Bearer-safe ASCII chars — and ignore the rest.
function extractBearerToken(stdout) {
  const lines = stripAnsi(stdout).split(/\r?\n/)
  const candidates = lines
    .map(l => l.trim())
    .filter(l => /^[A-Za-z0-9._~+/=-]{20,}$/.test(l))
  // Prefer the longest candidate (real tokens are longer than any accidental match).
  candidates.sort((a, b) => b.length - a.length)
  return candidates[0] || null
}

// Spinner wrapper: clack redraws the spinner line in place, which breaks into
// one new line per frame if the message wraps past the terminal width. Clamp
// every start/message to a single line that fits.
function fitLine(msg) {
  const max = Math.max(20, (process.stdout.columns || 80) - 6)
  const oneLine = String(msg).replace(/\s*\n\s*/g, " ")
  const plain = stripAnsi(oneLine)
  return plain.length > max ? plain.slice(0, max - 1) + "…" : oneLine
}
// Ctrl-C (or Esc) at a prompt aborts the whole command. Exit with the shell's
// SIGINT convention (128 + 2) so scripts and `&&` chains see the cancel.
const CANCEL_EXIT_CODE = 130
function exitCancelled(message = "Cancelled.") {
  p.cancel(message)
  process.exit(CANCEL_EXIT_CODE)
}

// clack's spinner installs its own SIGINT handler, which replaces Node's
// default exit, so without onCancel Ctrl-C would print a note and keep going.
function makeSpinner() {
  const spin = p.spinner({ onCancel: () => process.exit(CANCEL_EXIT_CODE) })
  return {
    start: msg => spin.start(fitLine(msg)),
    message: msg => spin.message(fitLine(msg)),
    stop: (msg, code) => spin.stop(msg, code),
  }
}

function truncate(s, n = 80) {
  if (!s) return ""
  return s.length > n ? s.slice(0, n) + "…" : s
}

// End-to-end Cloudflare Artifacts setup: auth, create repo, set remote, push.
// Every failure logs the exact step, exit codes, stderr, and HTTP bodies so the
// user can see where in the flow the break happened.
// Artifacts REST API: https://developers.cloudflare.com/artifacts/api/rest-api/
// Routes are account-scoped under the standard Cloudflare v4 API. (The
// artifacts.cloudflare.net/v1/api host from the beta announcement rejects
// wrangler OAuth tokens with 403 / code 10002.)
// Icons for the git-remote picker. Terminals can't draw SVG inside a prompt
// that redraws on every keypress, so the real logos come from Nerd Font
// glyphs: Ghostty, WezTerm and kitty bundle them, so they're on by default
// there. Anywhere else (iTerm2, Terminal.app, …) we fall back to emoji unless
// CSB_ICONS=nerd says a Nerd Font is installed. CSB_ICONS=emoji|none override.
function iconStyle() {
  const forced = process.env.CSB_ICONS?.trim().toLowerCase()
  if (forced === "nerd" || forced === "emoji" || forced === "none") return forced
  const term = process.env.TERM_PROGRAM?.toLowerCase() || ""
  if (term === "ghostty" || term === "wezterm" || process.env.KITTY_WINDOW_ID || process.env.TERM === "xterm-kitty") return "nerd"
  return "emoji"
}
const CF_ORANGE = (s) => (pc.isColorSupported ? `\x1b[38;2;243;128;32m${s}\x1b[39m` : s)
const REMOTE_ICONS = {
  // nf-fa-github, nf-fa-cloud (filled, in Cloudflare orange — the
  // nf-dev-cloudflare glyph renders tiny), nf-oct-file_directory.
  // Each entry includes its trailing gap: Nerd glyphs are drawn ~1.5 cells
  // wide so one space reads right; emoji are 2 cells and want two.
  nerd: { github: "\uf09b ", cloudflare: CF_ORANGE("\uf0c2") + " ", none: "\uf413 " },
  emoji: { github: "🐙  ", cloudflare: "⛅  ", none: "📁  " },
  none: { github: "", cloudflare: "", none: "" },
}[iconStyle()]

const CF_API = "https://api.cloudflare.com/client/v4"
function artifactsBase(accountId, namespace) {
  return `${CF_API}/accounts/${accountId}/artifacts/namespaces/${namespace}`
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function cfErrorCodes(rawBody) {
  try { return (JSON.parse(rawBody)?.errors || []).map((e) => e?.code) } catch { return [] }
}

function isNamespaceInactive(res, rawBody) {
  return res.status === 404 && (cfErrorCodes(rawBody).includes(10200) || /namespace is not active/i.test(rawBody))
}

// Make sure an Artifacts namespace exists and is usable. Creates it when
// missing; tolerates "already exists" and 409 (activation / deletion in
// progress) by polling until it settles. Returns { ok, error? }.
async function ensureArtifactsNamespace({ accountId, namespace, token }) {
  const url = `${CF_API}/accounts/${accountId}/artifacts/namespaces`
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
  let lastError = "unknown error"
  for (let attempt = 0; attempt < 8; attempt++) {
    let res, body = ""
    try {
      res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ namespace }) })
      body = await res.text()
    } catch (err) {
      return { ok: false, error: `network error: ${err.message}` }
    }
    if (res.ok) return { ok: true, created: true }
    let msg = "unknown error"
    try { msg = JSON.parse(body)?.errors?.[0]?.message || msg } catch {}
    lastError = `HTTP ${res.status}: ${msg}`
    if (res.status === 401 || res.status === 403) return { ok: false, error: lastError }
    // Already exists → fine, the repo-create retry loop handles activation lag.
    if (/already exists/i.test(msg)) return { ok: true, created: false }
    // 409 = activation or deletion in progress; anything else, back off and retry.
    await sleep(Math.min(1000 * 2 ** attempt, 8000))
  }
  return { ok: false, error: lastError }
}

// Account ID from a repo remote like https://<ACCOUNT_ID>.artifacts.cloudflare.net/git/<ns>/<repo>.git
function accountIdFromRemote(url) {
  const m = (url || "").match(/^https?:\/\/([0-9a-f]{32})\.artifacts\.cloudflare\.net\//i)
  return m ? m[1] : null
}

// Resolve the Cloudflare account to create the repo in:
// CLOUDFLARE_ACCOUNT_ID, else the token's only account, else ask.
async function resolveCloudflareAccountId(token, { interactive = false } = {}) {
  const fromEnv = process.env.CLOUDFLARE_ACCOUNT_ID?.trim()
  if (fromEnv) return { id: fromEnv }
  let data
  try {
    const res = await fetch(`${CF_API}/accounts?per_page=50`, { headers: { Authorization: `Bearer ${token}` } })
    data = await res.json()
    if (!res.ok || !data?.success) {
      return { error: `listing accounts failed (HTTP ${res.status}): ${data?.errors?.[0]?.message || "unknown error"}` }
    }
  } catch (err) {
    return { error: `listing accounts failed: ${err.message}` }
  }
  const accounts = data.result || []
  if (accounts.length === 0) return { error: "this token can't see any Cloudflare accounts" }
  if (accounts.length === 1) return { id: accounts[0].id, name: accounts[0].name }
  if (!interactive) {
    return { error: `token can access ${accounts.length} accounts — set CLOUDFLARE_ACCOUNT_ID to pick one` }
  }
  const picked = await p.select({
    message: "Which Cloudflare account?",
    options: accounts.map(a => ({ value: a.id, label: a.name, hint: a.id })),
  })
  if (p.isCancel(picked)) exitCancelled()
  return { id: picked, name: accounts.find(a => a.id === picked)?.name }
}

async function setupCloudflareRemote({ targetDir, repoName, namespace, spin }) {
  // Honor an existing API token as a shortcut — skip wrangler entirely.
  let cfApiToken = process.env.CLOUDFLARE_API_TOKEN
  let tokenSource = "CLOUDFLARE_API_TOKEN env"

  if (!cfApiToken) {
    // wrangler login requests artifacts:write by default — use it for auth.
    const wrangler = resolveWranglerCli()
    const wranglerLabel = [wrangler.cmd, ...wrangler.prefix].join(" ")

    p.log.info(`Checking Cloudflare auth via \`${wranglerLabel} whoami\`...`)
    const authCheck = spawnSync(wrangler.cmd, [...wrangler.prefix, "whoami"], { stdio: "pipe" })
    const whoamiOut = stripAnsi(authCheck.stdout?.toString() || "") + "\n" + stripAnsi(authCheck.stderr?.toString() || "")
    let loggedIn = authCheck.status === 0
    // Wrangler's existing session may predate Artifacts — it warns "missing some expected Oauth scopes"
    // and lists "artifacts:write". Detect that and force a re-login.
    const hasArtifactsScope = /^\s*-\s*artifacts\s*\(write\)/im.test(whoamiOut)
    const missingArtifactsScope = /missing some expected Oauth scopes/i.test(whoamiOut)
      && /artifacts:write/i.test(whoamiOut)
    const needsRelogin = loggedIn && (!hasArtifactsScope || missingArtifactsScope)

    if (!loggedIn) {
      const stderr = authCheck.stderr?.toString().trim()
      p.log.info(`wrangler whoami exited ${authCheck.status}${stderr ? ` (${truncate(stderr, 160)})` : ""}`)
    } else if (needsRelogin) {
      p.log.info("Your wrangler session is missing the artifacts:write scope — re-login required.")
    }

    if (!loggedIn || needsRelogin) {
      p.log.info("Starting wrangler login (grants artifacts:write scope)...")
      const loginResult = spawnSync(wrangler.cmd, [...wrangler.prefix, "login"], { stdio: "inherit" })
      loggedIn = loginResult.status === 0
      if (!loggedIn) {
        p.log.warn(`wrangler login exited ${loginResult.status} — set CLOUDFLARE_API_TOKEN and re-run.`)
        return null
      }

      // Verify the new session actually has artifacts:write before proceeding.
      const verify = spawnSync(wrangler.cmd, [...wrangler.prefix, "whoami"], { stdio: "pipe" })
      const verifyOut = stripAnsi(verify.stdout?.toString() || "") + "\n" + stripAnsi(verify.stderr?.toString() || "")
      if (!/^\s*-\s*artifacts\s*\(write\)/im.test(verifyOut)) {
        p.log.warn("wrangler login completed but artifacts:write scope is still missing.")
        p.log.warn("Upgrade wrangler (npm i -g wrangler@latest) or set CLOUDFLARE_API_TOKEN manually.")
        return null
      }
    }

    // Retrieve the OAuth token wrangler stored; it refreshes automatically if expired.
    p.log.info(`Fetching OAuth token via \`${wranglerLabel} auth token\`...`)
    const tokenResult = spawnSync(wrangler.cmd, [...wrangler.prefix, "auth", "token"], { stdio: "pipe" })
    const rawStdout = tokenResult.stdout?.toString() || ""
    const rawStderr = tokenResult.stderr?.toString() || ""

    if (tokenResult.status !== 0) {
      p.log.warn(`wrangler auth token exited ${tokenResult.status}`)
      if (rawStderr.trim()) p.log.warn(`stderr: ${truncate(rawStderr.trim(), 400)}`)
      if (rawStdout.trim()) p.log.warn(`stdout: ${truncate(rawStdout.trim(), 400)}`)
      return null
    }

    cfApiToken = extractBearerToken(rawStdout)
    if (!cfApiToken) {
      p.log.warn("Could not parse a Bearer-safe token from wrangler output.")
      p.log.warn(`raw stdout: ${truncate(rawStdout.trim(), 400)}`)
      if (rawStderr.trim()) p.log.warn(`raw stderr: ${truncate(rawStderr.trim(), 400)}`)
      return null
    }
    tokenSource = "wrangler auth token"
  }

  // Guard against tokens that contain non-ASCII (which would crash fetch's header encoder).
  if (!/^[\x20-\x7E]+$/.test(cfApiToken)) {
    p.log.warn(`Token from ${tokenSource} contains non-ASCII characters — refusing to use it.`)
    p.log.warn(`token preview: ${truncate(cfApiToken, 60)}`)
    return null
  }

  p.log.info(`Using token from ${tokenSource} (length ${cfApiToken.length}, prefix ${cfApiToken.slice(0, 8)}…)`)

  const account = await resolveCloudflareAccountId(cfApiToken, { interactive: Boolean(process.stdin.isTTY) })
  if (!account.id) {
    p.log.warn(`Could not determine your Cloudflare account: ${account.error}`)
    return null
  }
  const baseUrl = artifactsBase(account.id, namespace)
  p.log.info(`Artifacts API: ${pc.dim(baseUrl)}`)
  spin.start(`Creating Cloudflare Artifact ${pc.dim(repoName)}`)

  const createRepo = async () => {
    const r = await fetch(`${baseUrl}/repos`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${cfApiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: repoName, default_branch: "main" }),
    })
    return { res: r, rawBody: await r.text() }
  }

  let res
  let rawBody = ""
  try {
    ;({ res, rawBody } = await createRepo())
    // A namespace that was deleted (or is still being deleted) answers
    // 404 / code 10200 "Namespace is not active". Recreate it, wait for it
    // to become active, and retry the repo create.
    if (isNamespaceInactive(res, rawBody)) {
      spin.message(`Namespace ${pc.dim(namespace)} is not active — creating it`)
      const ns = await ensureArtifactsNamespace({ accountId: account.id, namespace, token: cfApiToken })
      if (!ns.ok) {
        spin.stop(`Could not activate Artifacts namespace "${namespace}": ${ns.error}`, 1)
        p.log.warn([
          "To fix:",
          `  • wait a minute and run ${pc.cyan("csb")} again (a just-deleted namespace can take a moment to clear), or`,
          `  • pick a different namespace when prompted, or`,
          `  • create it in the Cloudflare dashboard (Artifacts → Namespaces → Create "${namespace}")`,
        ].join("\n"))
        return null
      }
      spin.stop(`Cloudflare namespace ${ns.created ? "created" : "reactivated"}: ${namespace}`)
      spin.start(`Creating Cloudflare Artifact ${pc.dim(repoName)}`)
      for (let attempt = 0; attempt < 8; attempt++) {
        spin.message(`Creating Cloudflare Artifact ${pc.dim(repoName)}`)
        ;({ res, rawBody } = await createRepo())
        if (!isNamespaceInactive(res, rawBody)) break
        await sleep(Math.min(1000 * 2 ** attempt, 8000))
      }
    }
  } catch (err) {
    spin.stop(`Network error calling Artifacts API: ${err.message}`, 1)
    return null
  }

  let createData
  try {
    createData = rawBody ? JSON.parse(rawBody) : {}
  } catch {
    spin.stop(`Artifacts API returned non-JSON (HTTP ${res.status})`, 1)
    p.log.warn(`body: ${truncate(rawBody, 400)}`)
    return null
  }

  if (!res.ok || !createData?.success) {
    const errMsg = createData?.errors?.[0]?.message || createData?.message || "unknown error"
    spin.stop(`Artifacts API failed (HTTP ${res.status}): ${errMsg}`, 1)
    p.log.warn(`full response: ${truncate(rawBody, 400)}`)
    if (res.status === 401 || res.status === 403) {
      p.log.warn([
        "Check that:",
        `  • Artifacts is enabled for account ${account.name ? `"${account.name}" ` : ""}(${account.id}) — it needs the Workers Paid plan`,
        "  • your token has Artifacts > Edit (API token) or the artifacts:write scope (wrangler login)",
        "  • CLOUDFLARE_ACCOUNT_ID points at the right account, if you set it",
      ].join("\n"))
    }
    return null
  }

  const { remote, token: repoToken } = createData.result
  if (!remote || !repoToken) {
    spin.stop("Artifacts API succeeded but response is missing remote/token", 1)
    p.log.warn(`response: ${truncate(rawBody, 400)}`)
    return null
  }

  const remoteAddResult = spawnSync("git", ["remote", "add", "origin", remote], { cwd: targetDir, stdio: "pipe" })
  if (remoteAddResult.status !== 0) {
    spin.stop(`git remote add failed (exit ${remoteAddResult.status})`, 1)
    const stderr = remoteAddResult.stderr?.toString().trim()
    if (stderr) p.log.warn(`git stderr: ${truncate(stderr, 400)}`)
    return null
  }

  const pushResult = spawnSync(
    "git",
    ["-c", `http.extraHeader=Authorization: Bearer ${repoToken}`, "push", "-u", "origin", "main"],
    { cwd: targetDir, stdio: "pipe" }
  )
  if (pushResult.status !== 0) {
    spin.stop(`git push to Cloudflare Artifact failed (exit ${pushResult.status})`, 1)
    const stderr = pushResult.stderr?.toString().trim()
    const stdout = pushResult.stdout?.toString().trim()
    if (stderr) p.log.warn(`git stderr: ${truncate(stderr, 400)}`)
    if (stdout) p.log.warn(`git stdout: ${truncate(stdout, 400)}`)
    return { repoToken, remote, accountId: account.id, pushed: false }
  }

  spin.stop(`Cloudflare Artifact created: ${pc.cyan(repoName)}`)
  p.log.info(`Remote: ${pc.dim(remote)}`)
  return { repoToken, remote, accountId: account.id, pushed: true }
}

function parseGithubRepo(url) {
  if (!url) return null
  const m = url.match(/github\.com[:/]([^/\s]+)\/([^/\s.]+)/)
  return m ? `${m[1]}/${m[2]}` : null
}

function parseCloudflareArtifact(url) {
  if (!url || !/artifacts\.cloudflare/.test(url)) return null
  const accountId = accountIdFromRemote(url)
  const explicit = url.match(/namespaces\/([^/]+)\/repos\/([^/.]+)/)
  if (explicit) return { namespace: explicit[1], repo: explicit[2], accountId }
  const parts = url.replace(/\.git$/, "").split("/").filter(Boolean)
  if (parts.length >= 2) return { namespace: parts[parts.length - 2], repo: parts[parts.length - 1], accountId }
  return null
}

async function resolveCloudflareToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) {
    return { token: process.env.CLOUDFLARE_API_TOKEN, source: "CLOUDFLARE_API_TOKEN env" }
  }
  const wrangler = resolveWranglerCli()
  const tokenResult = spawnSync(wrangler.cmd, [...wrangler.prefix, "auth", "token"], { stdio: "pipe" })
  if (tokenResult.status !== 0) return null
  const token = extractBearerToken(tokenResult.stdout?.toString() || "")
  if (!token || !/^[\x20-\x7E]+$/.test(token)) return null
  return { token, source: "wrangler auth token" }
}

function deleteGithubRepo(slug) {
  if (!commandExists("gh")) return { ok: false, error: "gh CLI not installed" }
  const r = spawnSync("gh", ["repo", "delete", slug, "--yes"], { stdio: "pipe" })
  if (r.status !== 0) {
    const stderr = r.stderr?.toString().trim() || `exit ${r.status}`
    return { ok: false, error: truncate(stderr, 200) }
  }
  return { ok: true }
}

async function deleteCloudflareArtifact({ namespace, repo, accountId }) {
  const auth = await resolveCloudflareToken()
  if (!auth) return { ok: false, error: "no Cloudflare API token (set CLOUDFLARE_API_TOKEN or run `wrangler login`)" }
  if (!accountId) {
    const account = await resolveCloudflareAccountId(auth.token, { interactive: Boolean(process.stdin.isTTY) })
    if (!account.id) return { ok: false, error: account.error }
    accountId = account.id
  }
  try {
    const res = await fetch(`${artifactsBase(accountId, namespace)}/repos/${repo}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${auth.token}` },
    })
    if (!res.ok) {
      const body = await res.text()
      return { ok: false, error: `HTTP ${res.status}: ${truncate(body, 200)}` }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

// Vault-local skills: every template skill that isn't global.
const LOCAL_SKILLS = readdirSync(join(TEMPLATE, ".claude", "skills"), { withFileTypes: true })
  .filter(d => d.isDirectory() && !GLOBAL_SKILLS.includes(d.name))
  .map(d => d.name)
// Every agent's project skills dir, for keeping vault-local skill copies current.
const PROJECT_SKILL_DIRS = [...new Set(AGENT_IDS.map(id => AGENTS[id].skillsDir))]
const CANONICAL_PROJECT_DIR_LABEL = ".agents/skills (project) and ~/.agents/skills (global)"

// Installed version of a global skill: the canonical ~/.agents/skills copy,
// falling back to a legacy ~/.claude/skills copy from releases before
// multi-agent install.
async function readInstalledGlobalVersion(name) {
  return (await readSkillVersion(join(CANONICAL_GLOBAL_DIR, name)))
    || (await readSkillVersion(join(homedir(), ".claude", "skills", name)))
}

// Decide whether to (re)install each global skill. Returns a map name→"install"|"skip".
// Interactive mismatch prompts once per run with update-all / skip-all / ask-per-skill.
async function planGlobalSkillInstall({ isInteractive }) {
  const decisions = {}
  const mismatches = []

  for (const name of GLOBAL_SKILLS) {
    const installed = await readInstalledGlobalVersion(name)
    const hasCanonical = await readSkillVersion(join(CANONICAL_GLOBAL_DIR, name))
    if (!installed) {
      decisions[name] = "install"
    } else if (installed === version) {
      // Same version but only a legacy copy exists: migrate to the canonical dir.
      decisions[name] = hasCanonical ? "skip" : "install"
    } else {
      mismatches.push({ name, installed })
    }
  }

  if (mismatches.length === 0) return decisions

  // CI / non-interactive / opt-out: silently update.
  if (!isInteractive || process.env.CSB_SKIP_SKILL_UPDATES === "1") {
    for (const m of mismatches) decisions[m.name] = "install"
    return decisions
  }

  const mode = await p.select({
    message: `${mismatches.length} global skill${mismatches.length === 1 ? "" : "s"} at a different version than this release (v${version}). Update?`,
    options: [
      { value: "update-all", label: "Update all" },
      { value: "skip-all", label: "Keep existing (skip all)" },
      { value: "ask", label: "Ask per skill" },
    ],
    initialValue: "update-all",
  })
  if (p.isCancel(mode)) exitCancelled()

  if (mode === "update-all") {
    for (const m of mismatches) decisions[m.name] = "install"
  } else if (mode === "skip-all") {
    for (const m of mismatches) decisions[m.name] = "skip"
  } else {
    for (const m of mismatches) {
      const ok = await p.confirm({
        message: `Update "${m.name}" from v${m.installed} → v${version}?`,
        initialValue: true,
      })
      if (p.isCancel(ok)) exitCancelled()
      decisions[m.name] = ok ? "install" : "skip"
    }
  }
  return decisions
}

function listFilesRecursive(dir, prefix = "") {
  const out = []
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${d.name}` : d.name
    if (d.isDirectory()) out.push(...listFilesRecursive(join(dir, d.name), rel))
    else if (d.isFile()) out.push(rel)
  }
  return out
}

// Install the global skills for each selected agent, the way `npx skills` does:
// one real copy in ~/.agents/skills/<name>, then a symlink (or copy, with
// --copy or when symlinks fail) in every agent's own global skills dir.
// Universal agents (Codex, Cursor, Copilot, …) read ~/.agents/skills directly.
async function installGlobalSkills({ isInteractive, agents, copy = false }) {
  const decisions = await planGlobalSkillInstall({ isInteractive })

  const installed = []
  const skipped = []
  const sameVersion = []
  const links = []

  for (const name of GLOBAL_SKILLS) {
    const decision = decisions[name]
    const canonical = join(CANONICAL_GLOBAL_DIR, name)

    if (decision === "skip") {
      // Differentiate "already at this version" from "user declined update" for logging.
      const current = await readInstalledGlobalVersion(name)
      if (current === version) sameVersion.push(name)
      else skipped.push(name)
      // A declined update with only a legacy copy: leave everything untouched.
      if (!(await readSkillVersion(canonical))) continue
    } else {
      // The whole skill folder (SKILL.md plus references/ …), not just SKILL.md.
      const src = join(TEMPLATE, ".claude/skills", name)
      const files = {}
      for (const rel of listFilesRecursive(src)) files[rel] = await readFile(join(src, rel))
      files[".csb-version"] = JSON.stringify({ version, installed: new Date().toISOString() }, null, 2) + "\n"
      await writeCanonicalSkill(name, files)
      installed.push(name)
    }

    // (Re)link for every selected agent — idempotent, so newly added agents
    // pick up skills even when the canonical copy is already current.
    for (const id of agents) {
      links.push({ name, ...(await linkGlobalSkill(id, name, { copy })) })
    }
  }

  return { installed, skipped, sameVersion, links }
}

function summarizeAgentInstall(agents, links, toDisplayPath) {
  return agents.map(id => {
    const own = links.filter(l => l.agent === id)
    const mode = own.some(l => l.mode === "copy") ? "copy"
      : own.some(l => l.mode === "symlink") ? "symlink" : "canonical"
    const where = mode === "canonical"
      ? toDisplayPath(CANONICAL_GLOBAL_DIR)
      : toDisplayPath(dirname(own[0]?.path || ""))
    return `  ${AGENTS[id].displayName.padEnd(15)} ${pc.dim(`${where}${mode === "canonical" ? "" : ` (${mode})`}`)}`
  }).join("\n")
}

// "Next steps" lines for the agents the user picked: how to open each one in
// the vault. Agents without a CLI get an "open this folder in …" hint.
function agentLaunchSteps(agents) {
  const lines = agents.map(id => {
    const { launch, displayName } = AGENTS[id]
    return launch?.cmd
      ? `${pc.cyan(launch.cmd.padEnd(16))}  open ${displayName} and start ingesting sources`
      : `${pc.dim("# ")}open this folder in ${launch?.app || displayName}${displayName !== launch?.app && launch?.app ? ` (${displayName})` : ""}`
  })
  return lines.length ? lines : [`${pc.cyan("claude".padEnd(16))}  open Claude Code and start ingesting sources`]
}

// Mint a repo-scoped Artifacts git token and store it as an http.extraHeader
// for that remote in the brain's .git/config (local only, never committed),
// so plain `git push` / `git pull` work until it expires.
// Artifacts git tokens: minimum 60s, maximum 1 year (API limit). We default
// to 90 days so a brain keeps syncing for a season without renewing.
const GIT_TOKEN_TTL_DEFAULT = 90 * 86400
const GIT_TOKEN_TTL_MAX = 365 * 86400

// "90d", "12h", "30m", "1y", or plain seconds → seconds.
function parseTtl(v) {
  const m = String(v ?? "").trim().match(/^(\d+)\s*([smhdwy]?)$/i)
  if (!m) return NaN
  const mult = { "": 1, s: 1, m: 60, h: 3600, d: 86400, w: 604800, y: 31536000 }[m[2].toLowerCase()]
  return parseInt(m[1], 10) * mult
}

function formatTtl(secs) {
  if (secs % 31536000 === 0) return `${secs / 31536000} year${secs === 31536000 ? "" : "s"}`
  if (secs % 86400 === 0) return `${secs / 86400} day${secs === 86400 ? "" : "s"}`
  if (secs % 3600 === 0) return `${secs / 3600}h`
  return `${Math.round(secs / 60)} min`
}

async function mintArtifactsGitToken({ remote, cwd, ttl = GIT_TOKEN_TTL_DEFAULT, scope = "write", interactive = false }) {
  const parsed = parseCloudflareArtifact(remote)
  if (!parsed) return { ok: false, error: `not a Cloudflare Artifacts remote: ${remote || "(none)"}` }
  const auth = await resolveCloudflareToken()
  if (!auth) return { ok: false, error: "no Cloudflare credentials — run `wrangler login` or set CLOUDFLARE_API_TOKEN" }
  let accountId = parsed.accountId
  if (!accountId) {
    const account = await resolveCloudflareAccountId(auth.token, { interactive })
    if (!account.id) return { ok: false, error: account.error }
    accountId = account.id
  }
  let data
  try {
    const res = await fetch(`${artifactsBase(accountId, parsed.namespace)}/tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ repo: parsed.repo, scope, ttl }),
    })
    data = await res.json().catch(() => ({}))
    if (!res.ok || !data?.success) {
      return { ok: false, error: `Artifacts API (HTTP ${res.status}): ${data?.errors?.[0]?.message || "unknown error"}` }
    }
  } catch (err) {
    return { ok: false, error: err.message }
  }
  const token = data.result?.plaintext || data.result?.token
  if (!token) return { ok: false, error: "Artifacts API response had no token" }
  const expiresAt = data.result?.expires_at || null
  if (cwd) setGitAuthHeader(cwd, remote, token)
  return { ok: true, token, expiresAt, ...parsed, accountId }
}

function setGitAuthHeader(cwd, remote, token) {
  const key = `http.${remote}.extraHeader`
  spawnSync("git", ["config", "--local", "--unset-all", key], { cwd, stdio: "pipe" })
  const r = spawnSync("git", ["config", "--local", "--add", key, `Authorization: Bearer ${token}`], { cwd, stdio: "pipe" })
  return r.status === 0
}

// `csb git-token [--brain <name>] [--ttl <duration>] [--read] [--print]`
async function cmdGitToken(args) {
  let brainName = null
  let ttl = GIT_TOKEN_TTL_DEFAULT
  let scope = "write"
  let printOnly = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--brain") { brainName = brainFlagValue(args, i); i++ }
    else if (a === "--ttl") ttl = parseTtl(args[++i])
    else if (a.startsWith("--ttl=")) ttl = parseTtl(a.slice(6))
    else if (a === "--read") scope = "read"
    else if (a === "--print") printOnly = true
    else if (!a.startsWith("-") && !brainName) brainName = a
    else throw new Error(`Unknown option: ${a}. Run \`csb git-token --help\`.`)
  }
  if (!Number.isFinite(ttl) || ttl < 60 || ttl > GIT_TOKEN_TTL_MAX) {
    throw new Error("--ttl must be between 60s and 1 year, e.g. 3600, 12h, 90d, 1y")
  }
  const brain = await resolveBrain(brainName)
  let remote = brain.git_remote
  if (!remote) {
    const r = spawnSync("git", ["remote", "get-url", "origin"], { cwd: brain.path, stdio: "pipe", encoding: "utf8" })
    remote = r.status === 0 ? r.stdout.trim() : ""
  }
  const result = await mintArtifactsGitToken({
    remote, cwd: printOnly ? null : brain.path, ttl, scope, interactive: Boolean(process.stdin.isTTY),
  })
  if (!result.ok) throw new Error(`Could not mint a git token for "${brain.name}": ${result.error}`)
  if (printOnly) {
    process.stdout.write(result.token + "\n")
    return
  }
  const until = result.expiresAt ? new Date(result.expiresAt).toLocaleString() : `${formatTtl(ttl)} from now`
  console.log(`${pc.green("✓")} ${scope} token for ${pc.cyan(`${result.namespace}/${result.repo}`)} saved to ${pc.dim(`${brain.path}/.git/config`)} — git push/pull work until ${until}.`)
}

function globalSkillSummary({ installed, skipped }) {
  return [
    installed.length > 0 ? `installed ${installed.length}` : null,
    skipped.length > 0 ? `kept ${skipped.length}` : null,
  ].filter(Boolean).join(", ") || "already up to date"
}

// `csb skills [--agent <ids>] [--copy] [--brain <name>] [--list]`
// Install / update the global skills for more agents without creating a brain,
// and copy the vault-local skills into the brain for agents that need them.
async function cmdSkills(args) {
  const { agents: explicit, copy, rest } = parseAgentFlags(args)

  if (rest.includes("--list") || rest[0] === "ls" || rest[0] === "list") {
    const detected = detectAgents()
    const lines = AGENT_IDS.map(id => {
      const a = AGENTS[id]
      const global = a.globalSkillsDir ? toDisplayPath(a.globalSkillsDir) : `${toDisplayPath(CANONICAL_GLOBAL_DIR)} (shared)`
      const mark = detected.includes(id) ? pc.green("●") : pc.dim("○")
      return `${mark} ${id.padEnd(15)} ${pc.dim(`project: ${a.skillsDir.padEnd(17)} global: ${global}`)}`
    })
    console.log(lines.join("\n"))
    console.log(pc.dim(`\n● detected on this machine. Universal agents read ${CANONICAL_PROJECT_DIR_LABEL} directly.`))
    return
  }

  let brainName = null
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--brain") { brainName = brainFlagValue(rest, i); i++ }
  }

  const isInteractive = Boolean(process.stdin.isTTY)
  p.intro(`${pc.bgCyan(pc.black(" csb skills "))} v${version}`)
  const agents = await resolveAgents({ explicit, isInteractive, prompts: p })
  if (!agents) exitCancelled()

  await retireSkills({ global: true, interactive: isInteractive })
  const spin = makeSpinner()
  spin.start("Installing global skills")
  const result = await installGlobalSkills({ isInteractive, agents, copy })
  spin.stop(`Global skills ${globalSkillSummary(result)}`)
  p.log.message(summarizeAgentInstall(agents, result.links, toDisplayPath))

  let brain = null
  try { brain = await resolveBrain(brainName) } catch (err) {
    if (brainName) throw err
  }
  if (brain) {
    await retireSkills({ vault: brain.path, interactive: isInteractive })
    try {
      await access(join(brain.path, ".claude", "skills"))
      const dirs = await installProjectSkills(brain.path, join(brain.path, ".claude", "skills"), LOCAL_SKILLS, agents)
      if (dirs.length > 0) {
        p.log.step(`Vault skills for ${pc.cyan(brain.name)} copied to ${dirs.map(d => pc.dim(d)).join(", ")} — commit them in the vault to sync.`)
      }
    } catch {
      p.log.warn(`No .claude/skills in ${toDisplayPath(brain.path)} — skipped vault skills.`)
    }
  }
  p.outro("done")
}

// Remove retired skills (see bin/retire.js). Unedited copies and our symlinks
// go without asking; an edited copy is removed only with --force, or when the
// user says so at the prompt. Returns { removed, kept }.
async function retireSkills({ vault = null, global = false, interactive = false, force = false, dryRun = false }) {
  const plan = planRetire({ template: TEMPLATE, vault, global })
  const removed = [], kept = []
  if (!plan.length) return { removed, kept }
  const label = e => toDisplayPath(e.path)
  if (dryRun) {
    for (const e of plan) p.log.info(`${pc.dim("-")} ${label(e)} ${pc.dim(`(retired skill${e.status === "edited" ? ", you edited it" : ""})`)}`)
    return { removed, kept }
  }
  const go = []
  for (const e of plan) {
    if (e.status !== "edited" || force) { go.push(e); continue }
    if (!interactive) { kept.push(e); continue }
    const ok = await p.confirm({ message: `${label(e)} is a retired skill (${e.name}) that you edited. Remove it?`, initialValue: false })
    if (p.isCancel(ok)) exitCancelled()
    if (ok) go.push(e)
    else kept.push(e)
  }
  removed.push(...await applyRetire(go))
  if (removed.length) p.log.success(`Removed ${removed.length} retired skill cop${removed.length === 1 ? "y" : "ies"}: ${[...new Set(go.map(e => e.name))].join(", ")}`)
  if (kept.length) p.log.warn(`Kept retired skills you edited: ${kept.map(label).join(", ")}. Delete them by hand, or re-run with --force.`)
  return { removed, kept }
}

// Show a file's diff against the template version with git (works outside repos).
async function showTemplateDiff(vaultFile, templateFile) {
  spawnSync("git", ["--no-pager", "diff", "--no-index", "--", vaultFile, templateFile], { stdio: "inherit" })
}

const UPGRADE_LABELS = {
  add: f => `${pc.green("+")} ${f.rel} ${pc.dim("(new)")}`,
  update: f => `${pc.cyan("~")} ${f.rel}`,
  conflict: f => `${pc.yellow("!")} ${f.rel} ${pc.dim("(you edited it)")}`,
  deleted: f => `${pc.dim("-")} ${pc.dim(`${f.rel} (you removed it, left removed)`)}`,
  kept: f => `${pc.dim("=")} ${pc.dim(`${f.rel} (your edits, kept earlier)`)}`,
}

function describeUpgradePlan(plan) {
  const lines = []
  for (const status of ["update", "add", "conflict", "kept", "deleted"]) {
    for (const f of plan.files.filter(f => f.status === status)) lines.push(UPGRADE_LABELS[status](f))
  }
  if (plan.gitignore.length > 0) {
    lines.push(`${pc.cyan("~")} .gitignore ${pc.dim(`(append ${plan.gitignore.join(", ")})`)}`)
  }
  if (plan.untrack.length > 0) {
    const shown = plan.untrack.slice(0, 3).join(", ") + (plan.untrack.length > 3 ? `, … ${plan.untrack.length - 3} more` : "")
    lines.push(`${pc.cyan("~")} stop tracking in git ${pc.dim(`(files stay on disk): ${shown}`)}`)
  }
  if (!plan.hasManifest) lines.push(`${pc.green("+")} ${pc.dim(".csb/manifest.json (records what csb shipped, for future upgrades)")}`)
  return lines
}

// `csb upgrade [<name>…] [--all] [--dry-run] [-y|--yes] [--force]`
async function cmdUpgrade(args) {
  let all = false, dryRun = false, yes = false, force = false
  const names = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--all") all = true
    else if (a === "--dry-run" || a === "-n") dryRun = true
    else if (a === "-y" || a === "--yes") yes = true
    else if (a === "--force") force = true
    else if (a === "--brain") { names.push(brainFlagValue(args, i)); i++ }
    else if (!a.startsWith("-")) names.push(a)
    else throw new Error(`Unknown option: ${a}. Run \`csb upgrade --help\`.`)
  }
  if (all && names.length > 0) throw new Error("Pass brain names or --all, not both.")

  const isInteractive = Boolean(process.stdin.isTTY)
  if (!dryRun && !yes && !isInteractive) {
    dryRun = true
    process.stderr.write(`${pc.yellow("note:")} not a terminal, showing the plan only. Re-run with --yes to apply.\n`)
  }

  let brains
  if (all) {
    const { brains: registered } = await readConfigStatus()
    if (registered.length === 0) throw new Error(`No brains registered in ${CSB_CONFIG}.`)
    brains = registered
  } else if (names.length > 0) {
    brains = []
    for (const n of names) brains.push(await resolveBrain(n))
  } else {
    brains = [await resolveBrain(null)]
  }

  p.intro(`${pc.bgCyan(pc.black(" csb upgrade "))} v${version}${dryRun ? pc.dim("  (dry run)") : ""}`)
  let failed = 0
  let fromV1 = false

  for (const brain of brains) {
    try {
      await access(brain.path)
    } catch {
      failed++
      p.log.error(`${brain.name}: path missing (${toDisplayPath(brain.path)}). Skipped.`)
      continue
    }
    const plan = planUpgrade({
      vault: brain.path, template: TEMPLATE, version, localSkills: LOCAL_SKILLS, skillDirs: PROJECT_SKILL_DIRS,
    })
    const from = plan.fromVersion ? `v${plan.fromVersion}` : "unknown version"
    if (!plan.fromVersion || /^[01]\./.test(plan.fromVersion)) fromV1 = true
    if (plan.newerVault && !force) {
      failed++
      p.log.warn(`${pc.cyan(brain.name)} was upgraded by csb v${plan.fromVersion}, newer than this v${version}. Update csb (${pc.cyan("npm i -g claude-second-brain@latest")}) or pass --force. Skipped.`)
      continue
    }
    const forceKept = force && plan.files.some(f => f.status === "kept")
    if (!planHasChanges(plan) && !forceKept) {
      await retireSkills({ vault: brain.path, interactive: isInteractive && !yes, force, dryRun })
      p.log.success(`${pc.cyan(brain.name)} is up to date (v${version})`)
      continue
    }
    p.note(describeUpgradePlan(plan).join("\n") || pc.dim("only the recorded version changes"), `${brain.name}: ${from} → v${version}`)
    if (dryRun) { await retireSkills({ vault: brain.path, dryRun: true }); continue }

    if (!yes) {
      const ok = await p.confirm({ message: `Apply these changes to ${brain.name}?`, initialValue: true })
      if (p.isCancel(ok)) exitCancelled()
      if (!ok) { p.log.info(`${brain.name}: skipped`); continue }
    }

    const overwrite = new Set()
    for (const f of plan.files.filter(f => f.status === "conflict" || f.status === "kept")) {
      if (force) { overwrite.add(f.rel); continue }
      if (f.status === "kept") continue
      if (yes || !isInteractive) continue
      for (;;) {
        const choice = await p.select({
          message: `You edited ${f.rel}. Keep your version or take v${version}'s?`,
          options: [
            { value: "keep", label: "Keep mine", hint: "default" },
            { value: "take", label: `Take v${version}'s`, hint: "your edits stay in git history" },
            { value: "diff", label: "Show the diff first" },
          ],
          initialValue: "keep",
        })
        if (p.isCancel(choice)) exitCancelled()
        if (choice === "keep") break
        if (choice === "take") { overwrite.add(f.rel); break }
        await showTemplateDiff(join(brain.path, f.rel), f.src)
      }
    }

    // Before applyUpgrade rewrites the manifest that tells our copies from edited ones.
    await retireSkills({ vault: brain.path, interactive: isInteractive && !yes, force })
    const result = await applyUpgrade(plan, { overwrite })
    const keptFiles = plan.files.filter(f => f.status === "conflict" && !overwrite.has(f.rel))
    const kept = keptFiles.map(f => f.rel)
    const summary = [
      `${result.written.length} file${result.written.length === 1 ? "" : "s"} updated`,
      plan.gitignore.length ? ".gitignore extended" : null,
      result.untracked.length ? `${result.untracked.length} untracked` : null,
    ].filter(Boolean).join(", ")
    p.log.success(`${pc.cyan(brain.name)} upgraded to v${version}: ${summary}`)
    if (kept.length > 0) {
      p.log.warn(`Kept your edits to ${kept.join(", ")}. Compare with ${pc.cyan(`git diff --no-index ${join(brain.path, keptFiles[0].rel)} ${keptFiles[0].src}`)}, or run ${pc.cyan(`csb upgrade ${brain.name} --force`)} to take the new versions.`)
    }
    if (result.packageChanged) {
      p.log.info(`Dependencies changed: run ${pc.cyan(`csb exec --brain ${brain.name} -- pnpm install`)}`)
    }
    if (plan.inGit) {
      p.log.info(`Review with ${pc.cyan(`git -C ${toDisplayPath(brain.path)} status`)}, then commit (obsidian-git also commits it on its next sync).`)
    }
  }

  // Global skills are shared by every brain: retire old ones and refresh them once.
  // Agents that had csb's global skills (current or retired) get the new ones linked;
  // universal agents read ~/.agents/skills. Decided before retiring removes the old links.
  const linkAgents = AGENT_IDS.filter(id => AGENTS[id].globalSkillsDir
    && [...GLOBAL_SKILLS, ...RETIRED_SKILLS].some(n => existsSync(join(AGENTS[id].globalSkillsDir, n))))
  if (AGENT_IDS.some(id => AGENTS[id].globalSkillsDir && RETIRED_SKILLS.some(n => existsSync(join(AGENTS[id].globalSkillsDir, n))))) fromV1 = true
  await retireSkills({ global: true, interactive: isInteractive && !yes, force, dryRun })
  const outdated = []
  for (const name of GLOBAL_SKILLS) {
    const v = await readInstalledGlobalVersion(name)
    if (v !== version) outdated.push(`${name} ${pc.dim(v ? `v${v}` : "not installed")}`)
  }
  if (outdated.length > 0) {
    if (dryRun) {
      p.log.info(`Global skills to update to v${version}: ${outdated.join(", ")}`)
    } else {
      const result = await installGlobalSkills({ isInteractive: false, agents: linkAgents })
      p.log.success(`Global skills ${globalSkillSummary(result)} ${pc.dim(`(${toDisplayPath(CANONICAL_GLOBAL_DIR)})`)}`)
    }
  }

  // 1.x had no MCP server, and the 2.0 skill works only through it: register csb with
  // the agents found here, once, when moving off 1.x. Later upgrades leave the
  // registration alone (it may carry --read-only or --http).
  if (fromV1) {
    if (dryRun) {
      p.log.info(`Would register the ${pc.cyan("csb")} MCP server with the agents found here (${pc.cyan("csb mcp install")})`)
    } else {
      try {
        const { results } = registerMcp({})
        if (results.length) {
          p.log.step(`MCP server ${pc.cyan("csb")} registered (the second-brain skill uses it)\n${results.map(r => r.ok ? pc.dim(`${r.agent} (${r.detail})`) : pc.yellow(`${r.agent}: ${r.detail}`)).join("\n")}`)
        } else {
          p.log.warn(`No MCP agent found to register with. The second-brain skill needs the csb MCP server: run ${pc.cyan("csb mcp install")}.`)
        }
      } catch (err) {
        p.log.warn(`Couldn't register the MCP server (${err.message}). Run ${pc.cyan("csb mcp install")}.`)
      }
    }
  }

  p.outro(dryRun ? "Dry run: nothing was changed." : failed > 0 ? pc.yellow(`${failed} brain${failed === 1 ? "" : "s"} skipped`) : "done")
  if (failed > 0) process.exitCode = 1
}

function hasHelpFlag(args, forwardAfterSeparator = false) {
  const separator = forwardAfterSeparator ? args.indexOf("--") : -1
  const ownArgs = separator === -1 ? args : args.slice(0, separator)
  return ownArgs.some(a => a === "--help" || a === "-h")
}

async function readConfigStatus() {
  try {
    const content = await readFile(CSB_CONFIG, "utf8")
    const { defaultBrain, brains } = parseConfig(content)
    return { defaultBrain, brains }
  } catch {
    return { defaultBrain: null, brains: [] }
  }
}

function printHelp(topic = "top") {
  if (TWINS[topic]) {
    spawnSync(process.execPath, [join(TEMPLATE, "scripts", TWINS[topic].rel), "--help"], { stdio: "inherit" })
    return
  }
  const c = pc.cyan
  const topics = {
    top: async () => {
      const { defaultBrain, brains } = await readConfigStatus()
      const lines = [
        `${pc.bold("claude-second-brain")} v${version}  ${pc.dim("(alias: csb)")}`,
        "",
        "Usage:",
        `  ${c("csb create [<name>]")}              create a new brain (prompts for what you leave out)`,
        `  ${c("csb <name>")}                       shortcut for \`csb create <name>\``,
        `  ${c("csb ls [--json]")}                  list all brains (default marked with *)`,
        `  ${c("csb use <name>")}                   set the default brain`,
        `  ${c("csb rm [<name>…]")}                 remove brains + their folders`,
        `  ${c("csb path [qmd|config|root]")}       print a path (default: root)`,
        `  ${c("csb qmd [--brain N] <qmd args…>")}  run qmd against the resolved brain`,
        `  ${c("csb exec [--brain N] -- <cmd…>")}   run a command inside the resolved brain`,
        `  ${c("csb skills [--agent <ids>]")}       install/update skills for more agents`,
        `  ${c("csb git-token [<name>]")}           renew a Cloudflare Artifacts git token`,
        `  ${c("csb lint [<name>…] [--path <dir>]")} check wikis for broken links and orphans`,
        `  ${c("csb reindex [<name>…] [--path <dir>]")}  refresh the qmd search index`,
        `  ${c("csb rebuild [<name>…] [--yes]")}    delete the search index and build it again`,
        `  ${c("csb search <query> [--brain N]")}   search every brain (keyword, semantic or hybrid)`,
        `  ${c("csb read <path> [--brain N]")}      read a wiki page with its hash, links and backlinks`,
        `  ${c("csb log [--kind K] [--limit N]")}   recent wiki activity, newest first`,
        `  ${c("csb check-source <path|url>")}      has a source been ingested already?`,
        `  ${c("csb save-source < in.json")}        save a source into raw-sources/ (no overwrite)`,
        `  ${c("csb ingest-source < in.json")}      file a source and its wiki pages as one commit`,
        `  ${c("csb write-pages < in.json")}        write wiki pages as one logged commit`,
        `  ${c("csb save-conversation < in.json")}  remember decisions and learnings from a conversation`,
        `  ${c("csb upgrade [<name>…|--all]")}      update a brain's schema, skills and scripts`,
        `  ${c("csb mcp <command>")}                local MCP server: serve, start, stop, status, install`,
        `  ${c("csb doctor [--json]")}              verify your setup and suggest fixes`,
        `  ${c("csb help [<command>]")}             show help for a command`,
        "",
        "Create options:",
        `  ${c("--agent, -a <ids>")}  agents to install skills for (comma-separated, or \`all\`; env: CSB_AGENTS)`,
        `  ${c("--copy")}             copy skills into each agent dir instead of symlinking`,
        `  ${c("-y, --yes")}          no prompts: take the defaults (no remote unless --remote)`,
        `  ${c("--remote <where>")}   github, cloudflare or none (--no-remote = none)`,
        `  ${c("--no-skills")}        don't install agent skills`,
        `  ${c("--no-mcp")}           don't register the csb MCP server with your agents`,
        "",
        "The write commands (save-source, ingest-source, write-pages, save-conversation) read JSON",
        `on stdin or ${c("--input <file>")}; run one with ${c("--help")} for its fields.`,
        "",
        "Environment:",
        `  ${c("CSB_USE_MISE=1")}          always fetch node + pnpm with mise, even if pnpm 10+ is installed`,
        `  ${c("CSB_ICONS=nerd|emoji|none")}  icons in the git-remote picker`,
        `  ${c("CLOUDFLARE_API_TOKEN")}, ${c("CLOUDFLARE_ACCOUNT_ID")}  Cloudflare Artifacts credentials / account`,
        "",
        "Examples:",
        `  ${c('csb qmd query -c wiki "distributed systems"')}`,
        `  ${c("csb path qmd")}`,
        `  ${c("csb use work")}`,
        `  ${c("csb reindex")}`,
        "",
        `Config: ${pc.dim(CSB_CONFIG)}`,
        brains.length === 0
          ? pc.dim("No brains registered yet.")
          : `Default brain: ${defaultBrain ? pc.cyan(defaultBrain) : pc.yellow("(none set — run `csb use <name>`)")}  ${pc.dim(`(${brains.length} registered)`)}`,
      ]
      console.log(lines.join("\n"))
    },
    create: () => console.log([
      `${pc.bold("csb create")} — create a new brain`,
      "",
      "Usage:",
      `  ${c("csb create [<name>] [--agent <ids>] [--copy] [--yes] [--remote <where>|--no-remote] [--no-skills] [--no-mcp]")}`,
      `  ${c("csb [<name>] …")}  ${pc.dim("(shortcut)")}`,
      "",
      "Scaffolds the brain at ~/.claude-second-brain/<name>, installs dependencies,",
      "registers qmd collections, sets up git, installs agent skills and registers the",
      "csb MCP server with the agents it finds (Claude Code, Codex, …).",
      "Without a name it asks for one. A name can't be a csb command (ls, lint, …).",
      "",
      "Options:",
      `  ${c("--agent, -a <ids>")}  agents to install skills for (comma-separated, or \`all\`; env: CSB_AGENTS)`,
      `  ${c("--copy")}             copy skills into each agent dir instead of symlinking`,
      `  ${c("-y, --yes")}          no prompts: take the defaults (needs a name; no remote unless --remote)`,
      `  ${c("--remote <where>")}   github, cloudflare or none, without asking`,
      `  ${c("--no-remote")}        same as --remote none`,
      `  ${c("--no-skills")}        don't install agent skills`,
      `  ${c("--no-mcp")}           don't register the MCP server (later: csb mcp install)`,
      "",
      "Examples:",
      `  ${c("csb create work")}`,
      `  ${c("csb create work --agent claude-code,codex")}`,
      `  ${c("csb create work --yes --no-remote")}`,
    ].join("\n")),
    path: () => console.log([
      `${pc.bold("csb path")} — print a path for the default (or named) brain`,
      "",
      "Usage:",
      `  ${c("csb path [qmd|config|root] [--brain <name>]")}`,
      "",
      "Positional (canonical):",
      `  ${c("root")}    the brain's directory (default)`,
      `  ${c("qmd")}     the brain's qmd SQLite index`,
      `  ${c("config")}  the central config.toml`,
      "",
      "Flags:",
      `  ${c("--brain <name>")}  target a specific brain instead of the default`,
      `  ${c("--root | --qmd | --config")}  ${pc.dim("(deprecated — use positional form)")}`,
    ].join("\n")),
    qmd: () => console.log([
      `${pc.bold("csb qmd")} — run qmd against the default (or named) brain`,
      "",
      "Usage:",
      `  ${c("csb qmd [--brain <name>] [--] <qmd args…>")}`,
      "",
      `${pc.dim("`--` is optional; use it only to pass a literal `--brain` through to qmd.")}`,
      "",
      "Examples:",
      `  ${c('csb qmd query -c wiki "kafka"')}`,
      `  ${c("csb qmd --brain work search -c wiki kafka")}`,
    ].join("\n")),
    exec: () => console.log([
      `${pc.bold("csb exec")} — run a command inside the resolved brain's directory`,
      "",
      "Usage:",
      `  ${c("csb exec [--brain <name>] -- <cmd…>")}`,
      "",
      `Sets ${c("INDEX_PATH")} to the brain's qmd index and ${c("cwd")} to the brain's root.`,
      "",
      "Examples:",
      `  ${c("csb exec -- pnpm qmd:reindex")}`,
      `  ${c("csb exec --brain work -- git status")}`,
    ].join("\n")),
    lint: () => console.log([
      `${pc.bold("csb lint")} — check wikis for broken links, orphans and bad frontmatter`,
      "",
      "Usage:",
      `  ${c("csb lint [<name>…] [--brain <name>] [--path <dir>] [--all] [--json]")}`,
      "",
      "With no target, pick brains from a multi-select (default brain preselected).",
      "Non-interactive (no TTY, or --json) with no target, it lints the default brain.",
      "",
      "Flags:",
      `  ${c("<name>, --brain <name>")}  lint a registered brain (repeatable)`,
      `  ${c("--path <dir>")}            lint any vault folder, registered or not (repeatable; alias --vault)`,
      `  ${c("--all")}                   lint every registered brain`,
      `  ${c("--json")}                  JSON report; an array of {target, path, exitCode, report} for several targets`,
      "",
      "Checks:",
      `  ${c("broken-link")}    error    [[wikilink]] that points to no file`,
      `  ${c("frontmatter")}    error    missing frontmatter, or missing/invalid type or updated`,
      `  ${c("orphan")}         warning  no other wiki page links here`,
      `  ${c("short-link")}     warning  link resolves only by bare name, not [[wiki/...]]`,
      `  ${c("contradiction")}  info     open [!WARNING] Contradiction callout`,
      "",
      "Exits 0 with no errors, 1 when any target has errors, 2 on bad usage or a folder with no wiki/.",
      `Runs ${c("pnpm wiki:lint")} in each vault (older vaults without it use the bundled script).`,
      "",
      "Examples:",
      `  ${c("csb lint")}`,
      `  ${c("csb lint work personal")}`,
      `  ${c("csb lint --path ~/notes/my-vault --json")}`,
      `  ${c("csb lint --all")}`,
    ].join("\n")),
    reindex: () => console.log([
      `${pc.bold("csb reindex")} — refresh the qmd search index (new/changed files + embeddings)`,
      "",
      "Usage:",
      `  ${c("csb reindex [<name>…] [--brain <name>] [--path <dir>] [--all]")}`,
      "",
      "With no target, pick brains from a multi-select (default brain preselected).",
      "Non-interactive (no TTY) with no target, it reindexes the default brain.",
      "",
      "Flags:",
      `  ${c("<name>, --brain <name>")}  reindex a registered brain (repeatable)`,
      `  ${c("--path <dir>")}            reindex any brain vault folder (repeatable; alias --vault)`,
      `  ${c("--all")}                   reindex every registered brain`,
      "",
      `Runs ${c("pnpm qmd:reindex")} inside each vault, after ${c("pnpm install")} if node_modules is missing.`,
      "The first run downloads ~2GB of embedding models. Exits 1 if any target fails.",
      "",
      "Examples:",
      `  ${c("csb reindex")}`,
      `  ${c("csb reindex --all")}`,
      `  ${c("csb reindex --path ~/notes/my-vault")}`,
    ].join("\n")),
    use: () => console.log([
      `${pc.bold("csb use")} — set the default brain`,
      "",
      "Usage:",
      `  ${c("csb use <name>")}           ${pc.dim("(aliases: default, switch)")}`,
      "",
      "Rewrites the `default = …` line in config.toml. Affects every command that resolves the default brain (path, qmd, exec, global skills).",
    ].join("\n")),
    rm: () => console.log([
      `${pc.bold("csb rm")} — remove one or more brains`,
      "",
      "Usage:",
      `  ${c("csb rm [<name>…] [-y|--yes] [--delete-remote|--keep-remote]")}  ${pc.dim("(alias: remove)")}`,
      "",
      "Flags:",
      `  ${c("-y, --yes")}         skip the confirmation prompt`,
      `  ${c("--delete-remote")}   also delete GitHub/Cloudflare remotes (no prompt)`,
      `  ${c("--keep-remote")}     keep remotes (no prompt)`,
      "",
      `${pc.dim("With -y and no remote flag, remotes are preserved (safe default).")}`,
      `${pc.dim("Without -y and no remote flag, you'll be prompted per brain.")}`,
    ].join("\n")),
    ls: () => console.log([
      `${pc.bold("csb ls")} — list all brains  ${pc.dim("(alias: list)")}`,
      "",
      "Usage:",
      `  ${c("csb ls [--json]")}`,
      "",
      "Prints each registered brain with its path, creation date, and remote.",
      "The default brain is shown in bold with a `*` marker.",
      `${c("--json")} prints {config, default, brains: [{name, path, default, exists, indexed, pages,`,
      "version, outdated, created, git_remote}]}, the same data as the MCP list_brains tool.",
    ].join("\n")),
    search: () => console.log([
      `${pc.bold("csb search")} — search your brains with qmd`,
      "",
      "Usage:",
      `  ${c("csb search <query…> [--brain <name>] [--mode keyword|semantic|hybrid] [--collection wiki|raw-sources|all] [--limit N] [--json]")}`,
      "",
      "Searches every brain unless --brain is given. Modes:",
      `  ${c("keyword")}   BM25 full text (default, fast, no models)`,
      `  ${c("semantic")}  vector search`,
      `  ${c("hybrid")}    both, with LLM reranking (best, slowest)`,
      "Semantic and hybrid need the embedding models (csb reindex downloads them); without",
      "them the search runs as keyword and says so. Brains without an index are skipped with a fix.",
      `${c("--json")} prints {query, mode, collection, results: [{brain, path, wikilink, title, score, snippet}], skipped}.`,
      "",
      "Examples:",
      `  ${c("csb search kafka retention")}`,
      `  ${c('csb search "how does the log compact" --mode hybrid --brain work')}`,
    ].join("\n")),
    rebuild: () => console.log([
      `${pc.bold("csb rebuild")} — delete a brain's search index and build it again`,
      "",
      "Usage:",
      `  ${c("csb rebuild [<name>…] [--brain <name>] [--path <dir>] [--all] [-y|--yes]")}`,
      "",
      `Deletes .qmd/index.sqlite, then runs ${c("pnpm qmd:setup")} and ${c("pnpm qmd:reindex")} in the vault.`,
      "Every page is embedded again, which takes a while on a big wiki. Asks first in a",
      "terminal; needs --yes otherwise. For a routine refresh use csb reindex instead.",
    ].join("\n")),
    skills: () => console.log([
      `${pc.bold("csb skills")} — install or update the wiki skills for any agent`,
      "",
      "Usage:",
      `  ${c("csb skills [--agent <ids>] [--copy] [--brain <name>]")}`,
      `  ${c("csb skills --list")}   list supported agents and their skills dirs`,
      "",
      "Global skills (brain-ingest, brain-remember, brain-search, brain-refresh) are written once to",
      `${pc.dim("~/.agents/skills/<name>")} and symlinked into each agent's own global skills dir`,
      `(e.g. ${pc.dim("~/.claude/skills")}). Codex, Cursor, Copilot, Gemini CLI, OpenCode, Amp and Cline`,
      `read ${pc.dim("~/.agents/skills")} directly. Vault-local skills (lint, brain-rebuild) are copied`,
      "into the default brain's per-agent skills dir (e.g. .agents/skills).",
      "",
      "Options:",
      `  ${c("--agent, -a <ids>")}  agents to install for, comma-separated, or \`all\``,
      `                      ${pc.dim(`(default: claude-code + detected; env: CSB_AGENTS)`)}`,
      `  ${c("--copy")}             copy instead of symlink`,
      `  ${c("--brain <name>")}     brain whose vault-local skills to update (default brain otherwise)`,
      "",
      `Agents: ${pc.dim(AGENT_IDS.join(", "))}`,
    ].join("\n")),
    "git-token": () => console.log([
      `${pc.bold("csb git-token")} — renew the git token for a Cloudflare Artifacts brain`,
      "",
      "Usage:",
      `  ${c("csb git-token [<name>] [--ttl <duration>] [--read] [--print]")}`,
      "",
      "Artifacts git tokens expire (90 days by default, 1 year max). This mints a new one with",
      "your wrangler login (or CLOUDFLARE_API_TOKEN) and stores it as an http.extraHeader",
      "for the brain's remote in its .git/config, so plain `git push` / `git pull` work.",
      "",
      "Options:",
      `  ${c("--brain <name>")}   brain to renew (default: the default brain; also positional)`,
      `  ${c("--ttl <duration>")}  token lifetime: seconds or 12h / 90d / 1y (default 90d, max 1y)`,
      `  ${c("--read")}           read-only token instead of write`,
      `  ${c("--print")}          print the token instead of saving it to .git/config`,
    ].join("\n")),
    upgrade: () => console.log([
      `${pc.bold("csb upgrade")} — update existing brains to this release (v${version})`,
      "",
      "Usage:",
      `  ${c("csb upgrade [<name>…] [--all] [--dry-run] [-y|--yes] [--force]")}`,
      "",
      "Updates the files csb ships with every brain: CLAUDE.md, AGENTS.md, the skills in",
      ".claude/skills (and other agents' copies already in the vault), scripts/,",
      "package.json, pnpm-workspace.yaml and mise.toml. Appends missing .gitignore lines, untracks the qmd",
      "index and per-device Obsidian files if git still tracks them, and updates the",
      "global skills. Never touches wiki/, raw-sources/ or README.md.",
      "",
      `A file you edited is kept and reported as a conflict. ${pc.dim(".csb/manifest.json")} records`,
      "what csb last shipped so it can tell your edits apart from old template files.",
      "",
      "Options:",
      `  ${c("<name>…")}      brains to upgrade (default: the default brain)`,
      `  ${c("--all")}        upgrade every registered brain`,
      `  ${c("--dry-run")}    show what would change and exit`,
      `  ${c("-y, --yes")}    apply without asking (required when not in a terminal)`,
      `  ${c("--force")}      also overwrite files you edited, and allow downgrades`,
    ].join("\n")),
    mcp: () => console.log([
      `${pc.bold("csb mcp")} — a local MCP server over all your brains`,
      "",
      "Usage:",
      `  ${c("csb mcp serve [--http] [--port <n>] [--read-only]")}   run the server in the foreground (stdio by default)`,
      `  ${c("csb mcp start [--port <n>] [--read-only]")}            run one shared HTTP server in the background`,
      `  ${c("csb mcp stop")}                          stop the background server`,
      `  ${c("csb mcp restart [--port <n>] [--read-only|--read-write]")}  stop, then start (keeps port and mode)`,
      `  ${c("csb mcp status [--json]")}               pid, url, uptime, mode, brains; exits 3 when not running`,
      `  ${c("csb mcp logs [-n <lines>] [-f]")}        show (or follow) the background server's log`,
      `  ${c("csb mcp install [--agent <ids>] [--http] [--port <n>] [--read-only]")}`,
      `                                        register csb with Claude Code, Codex, Claude Desktop and Cursor`,
      `  ${c("csb mcp uninstall [--agent <ids>]")}     remove that registration`,
      "",
      "Read tools:  list_brains, check_setup, search_pages, read_page, read_log, check_source, lint_wiki",
      "Write tools: save_source, ingest_source, write_pages, save_conversation, create_brain",
      "Prompts:     ingest, remember",
      "",
      "Every write is checked (paths, frontmatter, secrets, base_hash), logged in wiki/log.md and committed",
      "on its own (no push). --read-only hides the write tools; calling one returns READ_ONLY.",
      "Brains are read from config.toml on each call, so new brains show up without a restart.",
      "",
      "Two ways to connect an agent:",
      `  ${pc.dim("stdio")}  the agent launches ${c("csb mcp serve")} itself, one per session. Nothing to start.`,
      `  ${pc.dim("http")}   ${c("csb mcp start")} runs one server at ${c("http://127.0.0.1:7878/mcp")} that every agent shares.`,
      "",
      "Local only, no auth: HTTP binds to 127.0.0.1 and rejects requests with a non-local Host or Origin.",
      `State lives in ${pc.dim("~/.claude-second-brain/mcp/")} (server.json, server.log).`,
      "",
      "Options:",
      `  ${c("--port <n>")}         HTTP port (default 7878; env: CSB_MCP_PORT)`,
      `  ${c("--agent, -a <ids>")}  install for: claude, codex, claude-desktop, cursor, or all (default: the ones found)`,
      `  ${c("--http")}             (install) point agents at the background server instead of stdio`,
      `  ${c("--read-only")}        no write tools`,
      "",
      "Examples:",
      `  ${c("csb mcp install")}                ${pc.dim("# agents launch csb mcp serve over stdio")}`,
      `  ${c("csb mcp start && csb mcp install --http")}`,
      `  ${c("npx @modelcontextprotocol/inspector csb mcp serve")}`,
    ].join("\n")),
    doctor: () => console.log([
      `${pc.bold("csb doctor")} — verify your setup and suggest fixes`,
      "",
      "Usage:",
      `  ${c("csb doctor [--brain <name>] [--json]")}`,
      "",
      "Checks required and optional tools (gh, mise, pnpm, wrangler),",
      "the central config, each registered brain's path and qmd index, and whether",
      "the global skills in ~/.agents/skills match this release,",
      "and whether the background `csb mcp` server is healthy.",
      "Prints a `Fix:` hint under each failing check. Exits 1 on any failure.",
      `${c("--json")} prints {version, ok, failures, warnings, tools, config, brains, skills, server};`,
      "every check is {name, status: ok|warn|fail, message, fix}. The MCP check_setup tool returns the same.",
    ].join("\n")),
  }
  const renderer = topics[topic] || topics.top
  const out = renderer()
  if (out && typeof out.then === "function") return out
}

// Resolve a brain entry from config. Name defaults to the `default` field.
async function resolveBrain(name) {
  let content
  try {
    content = await readFile(CSB_CONFIG, "utf8")
  } catch {
    throw new Error(`No config at ${CSB_CONFIG}. Run \`claude-second-brain create <name>\` to create your first brain.`)
  }
  const { defaultBrain, brains } = parseConfig(content)
  const target = name || defaultBrain
  if (!target) {
    const available = brains.map(b => b.name).join(", ")
    const hint = available
      ? `Quick fix: \`csb use <name>\` (available: ${available}), or pass --brain <name>.`
      : `Run \`csb create <name>\` to create your first brain.`
    throw new Error(`No default brain set in config.toml. ${hint}`)
  }
  const entry = brains.find(b => b.name === target)
  if (!entry) {
    const available = brains.map(b => b.name).join(", ") || "(none)"
    throw new Error(`No brain named "${target}". Available: ${available}. Run \`claude-second-brain ls\` to list brains.`)
  }
  return entry
}

// Rewrites config.toml so `name` is the new default. Returns {previous, current}.
// Strips any existing `active = …` / `default = …` line from the header first.
async function setDefaultBrain(name) {
  let content
  try {
    content = await readFile(CSB_CONFIG, "utf8")
  } catch {
    throw new Error(`No config at ${CSB_CONFIG}. Run \`csb create <name>\` to create your first brain.`)
  }
  const { defaultBrain, brains, header } = parseConfig(content)
  if (!brains.find(b => b.name === name)) {
    const available = brains.map(b => b.name).join(", ") || "(none)"
    throw new Error(`No brain named "${name}". Available: ${available}.`)
  }
  if (defaultBrain === name) {
    return { previous: name, current: name, changed: false }
  }
  const blocks = content.split(/\n(?=\[\[brains\]\])/)
  let newHeader = (blocks[0] || "")
    .replace(/^active\s*=\s*"[^"]*"\s*\n?/m, "")
    .replace(/^default\s*=\s*"[^"]*"\s*\n?/m, "")
    .replace(/^\s+|\s+$/g, "")
  newHeader = `default = "${name}"${newHeader ? "\n" + newHeader : ""}`
  const entries = blocks.slice(1).map(b => b.replace(/^\s+|\s+$/g, ""))
  const out = [newHeader, ...entries].filter(Boolean).join("\n\n").trimEnd() + "\n"
  await writeFile(CSB_CONFIG, out, "utf8")
  return { previous: defaultBrain, current: name, changed: true }
}

async function cmdUse(args) {
  const name = args.find(a => !a.startsWith("-"))
  if (!name) {
    throw new Error("Usage: csb use <name>")
  }
  const { previous, current, changed } = await setDefaultBrain(name)
  if (!changed) {
    console.log(`default is already ${pc.cyan(current)}`)
    return
  }
  if (previous) {
    console.log(`default: ${pc.dim(previous)} → ${pc.cyan(current)}`)
  } else {
    console.log(`default set to ${pc.cyan(current)}`)
  }
}

function brainFlagValue(args, index) {
  const value = args[index + 1]
  if (!value || value.startsWith("-")) {
    throw new Error("--brain requires a brain name.")
  }
  return value
}

async function cmdPath(args) {
  // Canonical:  csb path [qmd|config|root] [--brain <name>]
  // Deprecated: csb path --qmd | --config | --root
  let name = null
  let mode = null
  let sawLegacyFlag = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--brain") { name = brainFlagValue(args, i); i++; continue }
    if (a === "--root")   { mode = "root";   sawLegacyFlag = true; continue }
    if (a === "--qmd")    { mode = "qmd";    sawLegacyFlag = true; continue }
    if (a === "--config") { mode = "config"; sawLegacyFlag = true; continue }
    if (a === "root" || a === "qmd" || a === "config") { mode = a; continue }
    throw new Error(`Unknown path arg: ${a}. Run \`csb help path\` for usage.`)
  }
  if (!mode) mode = "root"
  if (sawLegacyFlag) {
    process.stderr.write(`${pc.yellow("warning:")} \`--${mode}\` is deprecated — use \`csb path ${mode}\` instead.\n`)
  }
  if (mode === "config") {
    process.stdout.write(CSB_CONFIG + "\n")
    return
  }
  const brain = await resolveBrain(name)
  const out = mode === "qmd" ? brain.qmd_index : brain.path
  process.stdout.write(out + "\n")
}

// Parse [--brain <name>] [--] <rest…>. `--` is optional; use it only to pass a
// literal `--brain` through to the inner command.
function parseBrainAndRest(args) {
  let name = null
  const rest = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--brain") { name = brainFlagValue(args, i); i++; continue }
    if (a === "--") { rest.push(...args.slice(i + 1)); break }
    rest.push(a)
  }
  return { name, rest }
}

async function runInBrain(brain, cmd) {
  if (cmd.length === 0) {
    throw new Error("No command to run. Usage: csb exec [--brain <name>] -- <cmd…>")
  }
  const result = spawnSync(cmd[0], cmd.slice(1), {
    cwd: brain.path,
    stdio: "inherit",
    env: { ...process.env, INDEX_PATH: brain.qmd_index },
  })
  process.exit(result.status ?? 1)
}

async function cmdQmd(args) {
  const { name, rest } = parseBrainAndRest(args)
  const brain = await resolveBrain(name)
  await runInBrain(brain, ["npx", "-y", "@tobilu/qmd", ...rest])
}

async function cmdExec(args) {
  const { name, rest } = parseBrainAndRest(args)
  const brain = await resolveBrain(name)
  await runInBrain(brain, rest)
}

// Targets for `csb lint` / `csb reindex`: `[<name>…] [--brain <name>] [--path <dir>]
// [--all]`. With no target, picks from the registered brains (multi-select,
// default preselected) when interactive, else the default brain.
async function pickTargets(args, { verb, flags = [] }) {
  const names = []
  const paths = []
  const extra = new Set()
  let all = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--brain") { names.push(brainFlagValue(args, i)); i++ }
    else if (a === "--path" || a === "--vault") {
      const v = args[i + 1]
      if (!v || v.startsWith("-")) throw new Error(`${a} requires a folder path.`)
      paths.push(v); i++
    }
    else if (a.startsWith("--path=") || a.startsWith("--vault=")) paths.push(a.slice(a.indexOf("=") + 1))
    else if (a === "--all") all = true
    else if (flags.includes(a)) extra.add(a)
    else if (!a.startsWith("-")) names.push(a)
    else throw new Error(`Unknown option: ${a}. Run \`csb ${verb} --help\`.`)
  }

  const targets = paths.map(dir => ({ label: dir, path: resolvePath(dir) }))
  if (all || names.length || !paths.length) {
    let content = ""
    try { content = await readFile(CSB_CONFIG, "utf8") } catch {}
    const { defaultBrain, brains } = parseConfig(content)
    let picked = names
    if (all) picked = brains.map(b => b.name)
    else if (!names.length && !paths.length) {
      if (brains.length > 1 && process.stdin.isTTY && !extra.has("--json")) {
        const pick = await p.multiselect({
          message: `Which brain(s) to ${verb}? (space to toggle, a for all, enter to confirm)`,
          options: brains.map(b => ({
            value: b.name,
            label: b.name === defaultBrain ? `${b.name} ${pc.dim("(default)")}` : b.name,
            hint: b.path,
          })),
          initialValues: defaultBrain ? [defaultBrain] : [],
          required: true,
        })
        if (p.isCancel(pick)) exitCancelled()
        picked = pick
      } else {
        picked = [(await resolveBrain(null)).name]
      }
    }
    for (const n of picked) {
      const brain = await resolveBrain(n)
      targets.push({ label: brain.name, path: brain.path })
    }
  }
  return { targets, flags: extra }
}

// Vault commands are thin wrappers over the vault's own pnpm scripts: the
// script in template/package.json defines the behavior, csb only picks the
// vaults (pickTargets) and runs `pnpm <script>` in each. See the repo skill
// .claude/skills/cli-conventions/SKILL.md.
function vaultPnpm() {
  const useSystemPnpm = process.env.CSB_USE_MISE !== "1" && systemPnpmUsable()
  if (!useSystemPnpm && !commandExists("mise"))
    throw new Error("Need pnpm 10+ or mise on PATH. Install pnpm (npm i -g pnpm) and retry.")
  return useSystemPnpm ? ["pnpm"] : ["mise", "exec", "--", "pnpm"]
}

function vaultHasScript(dir, script) {
  try {
    return Boolean(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts?.[script])
  } catch {
    return false
  }
}

// Run `pnpm --silent <script> [args]` in a vault. --silent keeps pnpm's banner
// and lifecycle errors out of the output, so `--json` stays parseable.
function runVaultScript(pnpmCmd, dir, script, args = [], { capture = false, silent = true } = {}) {
  return spawnSync(pnpmCmd[0], [...pnpmCmd.slice(1), ...(silent ? ["--silent"] : []), script, ...args], {
    cwd: dir,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  })
}

// `csb lint [targets] [--json]` → `pnpm wiki:lint [--json]` in each vault
// (`lint:wiki` in 1.x vaults). Vaults without either fall back to the script bundled
// with this package, run with node.
async function cmdLint(args) {
  const { targets, flags } = await pickTargets(args, { verb: "lint", flags: ["--json"] })
  const json = flags.has("--json")
  const extra = json ? ["--json"] : []
  let pnpmCmd = null
  const run = (t, capture) => {
    const script = ["wiki:lint", "lint:wiki"].find(s => vaultHasScript(t.path, s))
    if (script) {
      pnpmCmd ??= vaultPnpm()
      return runVaultScript(pnpmCmd, t.path, script, extra, { capture })
    }
    const bundled = join(TEMPLATE, "scripts", "lint", "wiki-lint.js")
    return spawnSync(process.execPath, [bundled, "--vault", t.path, ...extra], {
      encoding: "utf8",
      stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    })
  }
  let status = 0
  const reports = []
  for (const [i, t] of targets.entries()) {
    if (json && targets.length > 1) {
      const r = run(t, true)
      let report = null
      try { report = JSON.parse(r.stdout) } catch {}
      reports.push({ target: t.label, path: t.path, exitCode: r.status, report })
      status = Math.max(status, r.status ?? 2)
      continue
    }
    if (targets.length > 1 && !json) console.log(`${i ? "\n" : ""}${pc.bold(`── ${t.label}`)}`)
    status = Math.max(status, run(t, false).status ?? 2)
  }
  if (reports.length) console.log(JSON.stringify(reports, null, 2))
  process.exit(status)
}

// `csb reindex [targets]` → `pnpm qmd:reindex` in each vault (after
// `pnpm install` when node_modules is missing).
async function cmdReindex(args) {
  const { targets } = await pickTargets(args, { verb: "reindex" })
  const pnpmCmd = vaultPnpm()
  const failed = []
  for (const [i, t] of targets.entries()) {
    console.log(`${i ? "\n" : ""}${pc.bold(`── ${t.label}`)} ${pc.dim(t.path)}`)
    if (!vaultHasScript(t.path, "qmd:reindex")) {
      console.error(pc.red(`  not a brain vault: no "qmd:reindex" script in ${join(t.path, "package.json")}`))
      failed.push(t.label)
      continue
    }
    if (!existsSync(join(t.path, "node_modules")) && runVaultScript(pnpmCmd, t.path, "install", [], { silent: false }).status !== 0) {
      failed.push(t.label)
      continue
    }
    if (runVaultScript(pnpmCmd, t.path, "qmd:reindex").status !== 0) failed.push(t.label)
  }
  if (failed.length) {
    console.error(pc.red(`\nReindex failed for: ${failed.join(", ")}`))
    process.exit(1)
  }
}

// `csb rebuild [targets] [--yes]`: throw the search index away and build it
// again from the vault (pnpm qmd:setup, then pnpm qmd:reindex). For a corrupt
// or confused index; a normal refresh is `csb reindex`.
async function cmdRebuild(args) {
  const { targets, flags } = await pickTargets(args, { verb: "rebuild", flags: ["--yes", "-y"] })
  const yes = flags.has("--yes") || flags.has("-y")
  if (!yes && !process.stdin.isTTY) throw new Error("csb rebuild deletes the search index. Re-run with --yes to confirm.")
  const pnpmCmd = vaultPnpm()
  const failed = []
  for (const [i, t] of targets.entries()) {
    console.log(`${i ? "\n" : ""}${pc.bold(`── ${t.label}`)} ${pc.dim(t.path)}`)
    if (!vaultHasScript(t.path, "qmd:setup") || !vaultHasScript(t.path, "qmd:reindex")) {
      console.error(pc.red(`  not a brain vault: no "qmd:setup" / "qmd:reindex" scripts in ${join(t.path, "package.json")}`))
      failed.push(t.label)
      continue
    }
    if (!yes) {
      const ok = await p.confirm({ message: `Delete ${t.label}'s search index and rebuild it? Every page is embedded again.`, initialValue: false })
      if (p.isCancel(ok)) exitCancelled()
      if (!ok) { console.log(pc.dim("  skipped")); continue }
    }
    const index = join(t.path, ".qmd", "index.sqlite")
    for (const suffix of ["", "-wal", "-shm"]) await rm(index + suffix, { force: true })
    console.log(pc.dim(`  deleted ${toDisplayPath(index)}`))
    if (!existsSync(join(t.path, "node_modules")) && runVaultScript(pnpmCmd, t.path, "install", [], { silent: false }).status !== 0) {
      failed.push(t.label)
      continue
    }
    if (runVaultScript(pnpmCmd, t.path, "qmd:setup").status !== 0 || runVaultScript(pnpmCmd, t.path, "qmd:reindex").status !== 0) {
      failed.push(t.label)
    }
  }
  if (failed.length) {
    console.error(pc.red(`\nRebuild failed for: ${failed.join(", ")}`))
    process.exit(1)
  }
}

// ── CLI twins of the MCP tools ──────────────────────────────────────────────
// Each wraps one vault script (cli-conventions): csb picks one brain, then runs
// `pnpm <script>` in it, or the bundled copy for vaults that predate it. Flags
// and stdin pass straight through, so `--json` and `--input` work as in the script.
const TWINS = {
  read:                { script: "page:read",         rel: "page/read.js" },
  log:                 { script: "log:read",          rel: "log/read.js" },
  "check-source":      { script: "source:check",      rel: "source/check.js" },
  "save-source":       { script: "source:save",       rel: "source/save.js" },
  "save-conversation": { script: "conversation:save", rel: "conversation/save.js" },
  "write-pages":       { script: "pages:write",       rel: "pages/write.js" },
  "ingest-source":     { script: "source:ingest",     rel: "source/ingest.js" },
}

// Pull --brain / --path out of args; everything else is the script's.
function splitTargetArgs(args) {
  let brain = null, path = null
  const rest = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--brain") { brain = brainFlagValue(args, i); i++ }
    else if (a === "--path" || a === "--vault") {
      const v = args[i + 1]
      if (!v || v.startsWith("-")) throw new Error(`${a} requires a folder path.`)
      path = v; i++
    }
    else if (a.startsWith("--brain=")) brain = a.slice(8)
    else if (a.startsWith("--path=") || a.startsWith("--vault=")) path = a.slice(a.indexOf("=") + 1)
    else rest.push(a)
  }
  if (brain && path) throw new Error("Pass --brain or --path, not both.")
  return { brain, path, rest }
}

async function oneTarget({ brain, path }) {
  if (path) return { label: path, path: resolvePath(path) }
  const b = await resolveBrain(brain)
  return { label: b.name, path: b.path }
}

async function cmdTwin(cmd, args) {
  const { script, rel } = TWINS[cmd]
  const bundled = join(TEMPLATE, "scripts", rel)
  if (hasHelpFlag(args)) {
    spawnSync(process.execPath, [bundled, "--help"], { stdio: "inherit" })
    return
  }
  const { brain, path, rest } = splitTargetArgs(args)
  // Scripts run from the vault root, so make an --input file absolute first.
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--input" && rest[i + 1] && rest[i + 1] !== "-") rest[i + 1] = resolvePath(rest[i + 1])
    else if (rest[i].startsWith("--input=") && rest[i] !== "--input=-") rest[i] = `--input=${resolvePath(rest[i].slice(8))}`
  }
  const t = await oneTarget({ brain, path })
  if (!existsSync(t.path)) throw new Error(`Brain folder is missing: ${t.path}`)
  const r = vaultHasScript(t.path, script)
    ? runVaultScript(vaultPnpm(), t.path, script, rest)
    : spawnSync(process.execPath, [bundled, "--vault", t.path, ...rest], { cwd: t.path, stdio: "inherit" })
  process.exit(r.status ?? 1)
}

// `csb search <query…> [--brain <name>] [--mode keyword|semantic|hybrid]
//   [--collection wiki|raw-sources|all] [--limit N] [--json]`
// Searches every brain unless --brain is given. Shares searchBrains() with the
// MCP search_pages tool.
async function cmdSearch(args) {
  const opts = { mode: "keyword", collection: "wiki", limit: 10 }
  let json = false
  const words = []
  const value = (i, flag) => {
    const v = args[i + 1]
    if (!v || v.startsWith("--")) throw new Error(`${flag} requires a value.`)
    return v
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--json") json = true
    else if (a === "--brain") { opts.brain = brainFlagValue(args, i); i++ }
    else if (a === "--mode") { opts.mode = value(i, a); i++ }
    else if (a === "--collection" || a === "-c") { opts.collection = value(i, a); i++ }
    else if (a === "--limit" || a === "-n") { opts.limit = value(i, a); i++ }
    else if (a === "--") { words.push(...args.slice(i + 1)); break }
    else if (a.startsWith("-") && a.length > 1) throw new Error(`Unknown option: ${a}. Run \`csb search --help\`.`)
    else words.push(a)
  }
  opts.query = words.join(" ")
  let out
  try {
    out = await searchBrains(opts)
  } catch (err) {
    if (json) { console.log(JSON.stringify({ error: toolError(err) }, null, 2)); process.exit(1) }
    throw new Error(`${err.message}${err.hint ? ` Fix: ${err.hint}` : ""}`)
  }
  if (json) { console.log(JSON.stringify(out, null, 2)); return }
  for (const n of out.notes || []) console.error(pc.yellow(`note: ${n}`))
  for (const s of out.skipped) console.error(pc.yellow(`skipped ${s.brain}: ${s.reason} Fix: ${s.fix}`))
  if (!out.results.length) { console.log(pc.dim("No results.")); return }
  for (const r of out.results) {
    const score = r.score == null ? "" : pc.dim(` ${Math.round(r.score * 100)}%`)
    console.log(`${pc.cyan(r.brain)} ${r.path}${score}${r.title ? `  ${pc.bold(r.title)}` : ""}`)
    const snippet = String(r.snippet || "").replace(/\s+/g, " ").trim()
    if (snippet) console.log(`  ${pc.dim(truncate(snippet, 160))}`)
  }
}

// `csb doctor [--json] [--brain <name>]`: the checks live in bin/doctor.js
// (shared with the MCP check_setup tool); this renders them.
async function cmdDoctor(args = []) {
  let json = false, brain = null
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--json") json = true
    else if (args[i] === "--brain") { brain = brainFlagValue(args, i); i++ }
    else throw new Error(`Unknown option: ${args[i]}. Run \`csb doctor --help\`.`)
  }
  const report = await runDoctor({ brain })
  if (json) {
    console.log(JSON.stringify(report, null, 2))
    if (!report.ok) process.exit(1)
    return
  }
  const icon = { ok: pc.green("✓"), warn: pc.yellow("⚠"), fail: pc.red("✗") }
  const line = c => `  ${icon[c.status]} ${c.message}${c.fix ? `\n    ${pc.dim("Fix:")} ${c.fix}` : ""}`
  const lines = [pc.bold("Tools"), ...report.tools.map(line), "", pc.bold("Config"), ...report.config.map(line)]
  if (report.brains.length) {
    lines.push("", pc.bold("Brains"))
    for (const b of report.brains) lines.push(pc.cyan(b.name), ...b.checks.map(line))
  }
  lines.push("", pc.bold("Skills"), ...report.skills.map(line), "", pc.bold("MCP server"), ...report.server.checks.map(line))

  p.intro(`${pc.bgCyan(pc.black(" csb doctor "))} v${version}`)
  p.note(lines.join("\n"), "Checks")
  const { failures, warnings } = report
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`
  if (failures > 0) {
    p.outro(`${pc.red(plural(failures, "failure"))}${warnings > 0 ? `, ${pc.yellow(plural(warnings, "warning"))}` : ""}`)
    process.exit(1)
  }
  p.outro(warnings > 0 ? pc.yellow(plural(warnings, "warning")) : pc.green("all checks passed"))
}

async function listBrains(args = []) {
  const unknown = args.find(a => a !== "--json")
  if (unknown) throw new Error(`Unknown option: ${unknown}. Run \`csb ls --help\`.`)
  if (args.includes("--json")) {
    console.log(JSON.stringify(await brainsData(), null, 2))
    return
  }
  let content
  try {
    content = await readFile(CSB_CONFIG, "utf8")
  } catch {
    p.intro(`${pc.bgCyan(pc.black(" claude-second-brain "))} v${version}`)
    p.log.info("No brains yet. Run `claude-second-brain create <name>` to create one.")
    p.outro("")
    return
  }

  const { defaultBrain, brains } = parseConfig(content)
  p.intro(`${pc.bgCyan(pc.black(" claude-second-brain "))} v${version}`)

  if (brains.length === 0) {
    p.log.info("No brains registered in config.toml.")
    p.outro("")
    return
  }

  const rows = brains.map(b => {
    const marker = b.name === defaultBrain ? pc.green("*") : " "
    const name = b.name === defaultBrain ? pc.bold(b.name) : b.name
    const remote = b.git_remote || pc.dim("—")
    return `${marker} ${name}\n  path:    ${pc.dim(toDisplayPath(b.path))}\n  created: ${pc.dim(b.created || "—")}\n  remote:  ${pc.dim(remote)}`
  })

  p.note(rows.join("\n\n"), `${brains.length} brain${brains.length === 1 ? "" : "s"}`)
  p.outro(defaultBrain ? `default: ${pc.cyan(defaultBrain)}` : "no default brain")
}

async function removeBrain(names, { yes = false, remoteMode = "ask" } = {}) {
  p.intro(`${pc.bgCyan(pc.black(" claude-second-brain "))} v${version}`)

  let content
  try {
    content = await readFile(CSB_CONFIG, "utf8")
  } catch {
    p.cancel(`No config at ${CSB_CONFIG} — nothing to remove.`)
    process.exit(1)
  }

  const { defaultBrain, brains, header } = parseConfig(content)

  if (brains.length === 0) {
    p.cancel("No brains registered in config.toml.")
    process.exit(1)
  }


  if (!names || names.length === 0) {
    const pick = await p.multiselect({
      message: "Which brain(s) to remove? (space to toggle, a for all, enter to confirm)",
      options: brains.map(b => ({
        value: b.name,
        label: b.name === defaultBrain ? `${b.name} ${pc.dim("(default)")}` : b.name,
        hint: toDisplayPath(b.path),
      })),
      required: true,
    })
    if (p.isCancel(pick)) exitCancelled()
    names = pick
  }

  const targets = names.map(n => {
    const t = brains.find(b => b.name === n)
    if (!t) {
      p.cancel(`No brain named "${n}". Run \`claude-second-brain ls\` to see registered brains.`)
      process.exit(1)
    }
    return t
  })

  if (!yes) {
    const list = targets.map(t => `  • ${t.name} ${pc.dim(toDisplayPath(t.path))}`).join("\n")
    const ok = await p.confirm({
      message: `Remove ${targets.length} brain${targets.length === 1 ? "" : "s"}? This deletes the ${targets.length === 1 ? "directory" : "directories"} and config ${targets.length === 1 ? "entry" : "entries"}.\n${list}`,
      initialValue: false,
    })
    if (p.isCancel(ok)) exitCancelled()
    if (!ok) { p.outro("Nothing removed."); return }
  }

  // Decide per-target whether to also delete the remote.
  //   remoteMode === "keep"    → never delete remotes
  //   remoteMode === "delete"  → always delete remotes (no prompt)
  //   remoteMode === "ask"     → default: prompt unless -y (then keep)
  const remoteDecisions = new Map()
  const resolvedRemoteMode =
    remoteMode === "keep" ? "keep"
      : remoteMode === "delete" ? "delete"
        : yes ? "keep" : "ask"

  if (resolvedRemoteMode !== "keep") {
    for (const target of targets) {
      const gh = parseGithubRepo(target.git_remote)
      const cf = parseCloudflareArtifact(target.git_remote)
      if (!gh && !cf) continue
      if (resolvedRemoteMode === "delete") {
        remoteDecisions.set(target.name, gh
          ? { kind: "github", slug: gh }
          : { kind: "cloudflare", namespace: cf.namespace, repo: cf.repo })
        continue
      }
      const label = gh ? `GitHub repo ${pc.cyan(gh)}` : `Cloudflare Artifact ${pc.cyan(`${cf.namespace}/${cf.repo}`)}`
      const ok = await p.confirm({
        message: `Also delete ${label} for "${target.name}"?`,
        initialValue: false,
      })
      if (p.isCancel(ok)) exitCancelled()
      if (ok) {
        remoteDecisions.set(target.name, gh
          ? { kind: "github", slug: gh }
          : { kind: "cloudflare", namespace: cf.namespace, repo: cf.repo })
      }
    }
  }

  const spin = makeSpinner()

  for (const target of targets) {
    spin.start(`Deleting ${toDisplayPath(target.path)}`)
    if (target.path) {
      try {
        await rm(target.path, { recursive: true, force: true })
        spin.stop(`Removed ${pc.dim(toDisplayPath(target.path))}`)
      } catch (err) {
        spin.stop(`Failed to remove ${target.name}: ${err.message}`, 1)
      }
    } else {
      spin.stop(`${target.name}: no path on config entry — skipping directory removal`, 1)
    }
  }

  for (const [name, decision] of remoteDecisions) {
    if (decision.kind === "github") {
      spin.start(`Deleting GitHub repo ${decision.slug}`)
      const result = deleteGithubRepo(decision.slug)
      if (result.ok) {
        spin.stop(`Removed GitHub repo ${pc.dim(decision.slug)}`)
      } else {
        spin.stop(`Failed to delete GitHub repo ${decision.slug}: ${result.error}`, 1)
        p.log.warn(`Delete it manually: ${pc.cyan(`gh repo delete ${decision.slug} --yes`)} (or via https://github.com/${decision.slug}/settings)`)
      }
    } else {
      spin.start(`Deleting Cloudflare Artifact ${decision.namespace}/${decision.repo}`)
      const result = await deleteCloudflareArtifact(decision)
      if (result.ok) {
        spin.stop(`Removed Cloudflare Artifact ${pc.dim(`${decision.namespace}/${decision.repo}`)}`)
      } else {
        spin.stop(`Failed to delete Cloudflare Artifact for ${name}: ${result.error}`, 1)
        p.log.warn(`Delete it manually:\n  ${pc.cyan(`TOKEN=$(wrangler auth token)`)}\n  ${pc.cyan(`curl -X DELETE https://api.cloudflare.com/client/v4/accounts/${decision.accountId || "<ACCOUNT_ID>"}/artifacts/namespaces/${decision.namespace}/repos/${decision.repo} \\`)}\n  ${pc.cyan(`  -H "Authorization: Bearer $TOKEN"`)}`)
      }
    }
  }

  // Rewrite config.toml without the removed brains.
  const removedSet = new Set(names)
  const remaining = brains.filter(b => !removedSet.has(b.name))
  const removedDefault = removedSet.has(defaultBrain)
  // Strip both legacy `active = …` and current `default = …` from the header;
  // we rewrite it from scratch below.
  let newHeader = header
    .replace(/^active\s*=\s*"[^"]*"\s*\n?/m, "")
    .replace(/^default\s*=\s*"[^"]*"\s*\n?/m, "")
    .replace(/^\s+|\s+$/g, "")
  if (removedDefault) {
    if (remaining.length > 0) {
      newHeader = `default = "${remaining[0].name}"${newHeader ? "\n" + newHeader : ""}`
    }
  } else if (defaultBrain) {
    newHeader = `default = "${defaultBrain}"${newHeader ? "\n" + newHeader : ""}`
  }

  const entries = remaining.map(b => b.raw.replace(/^\s+|\s+$/g, ""))
  const out = [newHeader, ...entries].filter(Boolean).join("\n\n").trimEnd() + "\n"
  await writeFile(CSB_CONFIG, out, "utf8")

  const defaultNow = parseConfig(out).defaultBrain
  const n = targets.length
  const removedMsg = `Removed ${n} brain${n === 1 ? "" : "s"}.`
  p.outro(
    removedDefault
      ? (defaultNow ? `${removedMsg} Default brain is now ${pc.cyan(defaultNow)}.` : `${removedMsg} No brains left.`)
      : removedMsg
  )
}

async function writeConfig(brainName, brainPath, qmdPath, gitRemote) {
  const entry = [
    `[[brains]]`,
    `name = "${brainName}"`,
    `path = "${brainPath}"`,
    `qmd_index = "${qmdPath}"`,
    `created = "${new Date().toISOString().slice(0, 10)}"`,
    `git_remote = "${gitRemote}"`,
  ].join("\n")

  let existing = null
  try {
    existing = await readFile(CSB_CONFIG, "utf8")
  } catch {
    // Config doesn't exist yet — create fresh
  }

  if (!existing || !existing.trim()) {
    await writeFile(CSB_CONFIG, `default = "${brainName}"\n\n${entry}\n`, "utf8")
    return
  }

  // Upsert: remove existing entry for this brain name, then append updated entry.
  // Also migrate legacy `active = …` to `default = …` on any write.
  // If the header lacks any default/active key (e.g. user hand-edited an empty
  // file, or earlier versions of this CLI wrote entries without one), inject
  // `default = "${brainName}"` so CLI subcommands can resolve a default.
  const blocks = existing.split(/\n(?=\[\[brains\]\])/)
  let header = blocks[0].replace(/^active\s*=/m, "default =")
  if (!/^default\s*=/m.test(header)) {
    header = `default = "${brainName}"\n\n${header.trimStart()}`
  }
  const otherBrains = blocks.slice(1).filter(b => !b.includes(`name = "${brainName}"`))
  await writeFile(CSB_CONFIG, [header, ...otherBrains, entry].join("\n").trimEnd() + "\n", "utf8")
}

// options: agents (--agent), copy, yes (no prompts, take defaults), remote
// ("github" | "cloudflare" | "none"; --no-remote = "none"), skills (false with
// --no-skills), mcp (false with --no-mcp: don't register csb with agents).
async function createBrain(initialName, {
  agents: explicitAgents = null, copy = false, yes = false, remote = null, skills = true, mcp = true,
} = {}) {
  const isInteractive = Boolean(process.stdin.isTTY) && !yes

  p.intro(`${pc.bgCyan(pc.black(" claude-second-brain "))} v${version}`)

  let targetName = initialName
  if (!targetName) {
    const answer = await p.text({
      message: "Name of the brain?",
      placeholder: "my-brain",
      defaultValue: "my-brain",
      validate: v => RESERVED_NAMES.has((v || "").trim().toLowerCase()) ? `"${v.trim()}" is a csb command. Pick another name.` : undefined,
    })
    if (p.isCancel(answer)) exitCancelled("Setup cancelled.")
    targetName = answer
  } else {
    p.log.step(`Name of the brain?\n${pc.dim(targetName)}`)
  }

  // The name is both a directory component and a TOML string. Reject path
  // separators, traversal components and characters that corrupt the config.
  if (!targetName.trim() || targetName === "." || targetName === ".." || /[/\\"\x00-\x1f\x7f]/.test(targetName)) {
    throw new Error("Brain name must be a single directory name without quotes or control characters.")
  }
  // A brain named after a command can't be reached with the `csb <name>`
  // shortcut and is usually a typo (`csb create lint`), so refuse it in every form.
  const lowered = targetName.trim().toLowerCase()
  if (RESERVED_NAMES.has(lowered)) {
    throw new Error(`"${targetName}" is a csb command, so it can't be a brain name. Pick another, e.g. \`csb create my-${lowered}\`.`)
  }

  const qmdPath = join(CSB_ROOT, targetName, ".qmd", "index.sqlite")

  let remoteProvider = remote || "none"
  let repoName = remote && remote !== "none" ? targetName : null
  let cfNamespace = "default"
  if (isInteractive && !remote) {
    const provider = await p.select({
      message: "Where to host the Git remote?",
      options: [
        { value: "github", label: `${REMOTE_ICONS.github}GitHub`, hint: "private repo via gh · default" },
        { value: "cloudflare", label: `${REMOTE_ICONS.cloudflare}Cloudflare Artifacts`, hint: "git remote via wrangler" },
        { value: "none", label: `${REMOTE_ICONS.none}Skip — I'll add a remote later`, hint: "local git only" },
      ],
      initialValue: "github",
    })
    if (p.isCancel(provider)) exitCancelled("Setup cancelled.")
    remoteProvider = provider

    if (remoteProvider !== "none") {
      const answer = await p.text({
        message: "Repo name?",
        placeholder: targetName,
        defaultValue: targetName,
      })
      if (p.isCancel(answer)) exitCancelled("Setup cancelled.")
      repoName = answer
    }

    if (remoteProvider === "cloudflare") {
      const ns = await p.text({
        message: "Artifacts namespace?",
        placeholder: "default",
        defaultValue: "default",
      })
      if (p.isCancel(ns)) exitCancelled("Setup cancelled.")
      cfNamespace = ns
    }
  }

  // Ask every question before the slow steps, so setup can run unattended.
  let doQmdSetup = true
  if (isInteractive) {
    const ok = await p.confirm({
      message: "Register qmd collections after install? (wiki + raw-sources)",
      initialValue: true,
    })
    if (p.isCancel(ok)) exitCancelled("Setup cancelled.")
    doQmdSetup = ok
  }

  let agents = []
  if (skills) {
    agents = await resolveAgents({ explicit: explicitAgents, isInteractive, prompts: p })
    if (!agents) exitCancelled("Setup cancelled.")
    if (!isInteractive || explicitAgents) {
      p.log.step(`Install skills for which agents?\n${pc.dim(agents.map(id => AGENTS[id].displayName).join(", "))}`)
    }
  } else {
    p.log.step(`Install skills for which agents?\n${pc.dim("none (--no-skills)")}`)
  }

  await mkdir(CSB_ROOT, { recursive: true })
  const targetDir = join(CSB_ROOT, targetName)

  // Fail fast if target already exists
  try {
    await access(targetDir)
    p.cancel(`"${targetName}" already exists. Choose a different name or delete it first.`)
    process.exit(1)
  } catch {
    // Directory doesn't exist — good to go
  }

  const spin = p.spinner({ onCancel: () => process.exit(CANCEL_EXIT_CODE) })

  // Scaffold
  spin.start("Scaffolding project")
  await cp(TEMPLATE, targetDir, { recursive: true })
  try {
    await rename(
      join(targetDir, ".gitignore.template"),
      join(targetDir, ".gitignore")
    )
  } catch {
    // .gitignore.template not present (e.g. running locally where npm didn't strip it)
  }
  spin.stop(`${pc.dim(toDisplayPath(targetDir))} created`)

  // Patch vault README (__BRAIN_NAME__). All other paths are resolved at
  // runtime via `claude-second-brain path` / `claude-second-brain qmd`.
  spin.start("Patching README")
  await patchVault(targetDir, targetName)
  spin.stop("README patched")

  // Toolchain: reuse a system pnpm (>= 10) when there is one; otherwise let
  // mise install node + pnpm from the vault's mise.toml.
  const useSystemPnpm = process.env.CSB_USE_MISE !== "1" && systemPnpmUsable()
  const pnpmCmd = useSystemPnpm ? ["pnpm"] : ["mise", "exec", "--", "pnpm"]
  const fmt = secs => pc.dim(`(${secs}s)`)

  if (useSystemPnpm) {
    p.log.step(`Using system node ${process.versions.node} + pnpm ${pc.dim("(set CSB_USE_MISE=1 to use mise instead)")}`)
  } else {
    if (!commandExists("mise")) {
      const r = await runStep(spin, "Installing mise", ["npm", "install", "-g", "@jdxcode/mise"])
      if (r.ok) spin.stop(`mise installed ${fmt(r.seconds)}`)
      else spin.stop("Failed to install mise — run: npm install -g @jdxcode/mise", 1)
    }
    run(["mise", "trust"], targetDir)
    const r = await runStep(spin, "Installing node + pnpm via mise", ["mise", "install"], targetDir)
    if (r.ok) spin.stop(`node + pnpm installed ${fmt(r.seconds)}`)
    else spin.stop("mise install failed — run it manually inside your vault", 1)
  }

  // Install vault dependencies via pnpm
  const install = await runStep(spin, "Installing vault dependencies", [...pnpmCmd, "install", "--prefer-offline"], targetDir)
  const pnpmOk = install.ok
  if (pnpmOk) spin.stop(`dependencies installed ${fmt(install.seconds)}`)
  else {
    spin.stop("pnpm install failed — run it manually inside your vault", 1)
    const tail = tailForError(install)
    if (tail) p.log.warn(`pnpm install output:\n${tail}`)
  }

  // Register qmd collections + contexts. Skip reindex — first reindex downloads
  // ~2GB of GGUF models; user runs it explicitly when ready.
  if (pnpmOk) {
    if (doQmdSetup) {
      const qmdRes = await runStep(spin, "Registering qmd collections (wiki, raw-sources)", [...pnpmCmd, "qmd:setup"], targetDir)
      if (qmdRes.ok) {
        spin.stop(`qmd collections registered ${fmt(qmdRes.seconds)}`)
      } else {
        spin.stop("pnpm qmd:setup failed — run it manually inside your vault", 1)
        const tail = tailForError(qmdRes)
        if (tail) p.log.warn(`qmd:setup output:\n${tail}`)
      }
    } else {
      p.log.info("Skipped qmd:setup — run `pnpm qmd:setup` from the vault root when ready.")
    }
  }

  // Vault-local skills for agents that don't read .claude/skills
  const projectDirs = await installProjectSkills(targetDir, join(targetDir, ".claude", "skills"), LOCAL_SKILLS, agents)
  if (projectDirs.length > 0) {
    p.log.step(`Vault skills copied to ${projectDirs.map(d => pc.dim(d)).join(", ")}`)
  }
  // Baseline for `csb upgrade`: what this release shipped, so later upgrades
  // can tell the user's edits apart from untouched template files.
  await writeManifest(targetDir, managedEntries({ vault: targetDir, template: TEMPLATE, localSkills: LOCAL_SKILLS, skillDirs: PROJECT_SKILL_DIRS }), version)

  // Install global skills (version-aware — prompts to update when versions differ)
  if (skills) {
    spin.start("Installing global skills")
    const skillResult = await installGlobalSkills({ isInteractive, agents, copy })
    spin.stop(`Global skills ${globalSkillSummary(skillResult)}`)
    p.log.message(summarizeAgentInstall(agents, skillResult.links, toDisplayPath))
  }

  // Git init
  spin.start("Initializing git repo")
  const gitOk = run(["git", "init"], targetDir)
  if (gitOk) {
    run(["git", "add", "."], targetDir)
    run(["git", "commit", "-m", "initial commit"], targetDir)
    spin.stop("git repo initialized")
  } else {
    spin.stop("git init failed — run it manually inside your vault", 1)
  }

  // Remote setup outcome, surfaced in Next steps / outro instead of a silent
  // success-looking finish. null = no remote requested.
  let remoteProblem = null

  // GitHub repo (optional)
  if (remoteProvider === "github") {
    if (!commandExists("gh")) {
      p.log.warn(`gh CLI not found — install from https://cli.github.com, then run:\n  gh repo create ${repoName} --private --source=. --remote=origin --push`)
      remoteProblem = "GitHub repo not created (gh CLI not found)"
    } else {
      const authCheck = spawnSync("gh", ["auth", "status"], { stdio: "pipe" })
      let loggedIn = authCheck.status === 0

      if (!loggedIn && isInteractive) {
        p.log.info("Not logged in to GitHub. Starting login...")
        loggedIn = runInteractive(["gh", "auth", "login"], targetDir)
      }

      if (loggedIn) {
        spin.start(`Creating GitHub repo ${pc.dim(repoName)}`)
        const ghOk = run(
          ["gh", "repo", "create", repoName, "--private", "--source=.", "--remote=origin", "--push"],
          targetDir
        )
        if (ghOk) {
          spin.stop(`GitHub repo created (private): ${pc.cyan(repoName)}`)
        } else {
          spin.stop(`gh repo create failed — run: gh repo create ${repoName} --private --source=. --remote=origin --push`, 1)
          remoteProblem = "GitHub repo not created (gh repo create failed)"
        }
      } else {
        remoteProblem = "GitHub repo not created (not logged in to gh)"
      }
    }
  }

  // Cloudflare Artifacts repo (optional)
  let gitRemote = remoteProvider === "github"
    ? (() => {
        const r = spawnSync("git", ["remote", "get-url", "origin"], { cwd: targetDir, stdio: "pipe" })
        return r.status === 0 ? r.stdout.toString().trim() : ""
      })()
    : ""
  let cfAccountId = null
  if (remoteProvider === "cloudflare") {
    const result = await setupCloudflareRemote({ targetDir, repoName, namespace: cfNamespace, spin })
    gitRemote = result?.remote || ""
    cfAccountId = result?.accountId || null
    if (result?.remote && result?.repoToken) {
      // The create response carries a 24h token; swap it for a long-lived one.
      setGitAuthHeader(targetDir, result.remote, result.repoToken)
      const long = await mintArtifactsGitToken({ remote: result.remote, cwd: targetDir, interactive: false })
      if (long.ok) {
        const until = long.expiresAt ? ` (until ${new Date(long.expiresAt).toLocaleDateString()})` : ""
        p.log.info(`Git token saved to the vault's .git/config — push/pull work for ${formatTtl(GIT_TOKEN_TTL_DEFAULT)}${until}; renew with ${pc.cyan("csb git-token")}`)
      } else {
        p.log.warn(`Could not mint a ${formatTtl(GIT_TOKEN_TTL_DEFAULT)} git token (${long.error}); using the 24h one. Run ${pc.cyan("csb git-token")} to get a longer one.`)
      }
    }
    if (!result) remoteProblem = "Cloudflare Artifact not created (see the error above)"
    else if (!result.pushed) remoteProblem = "Cloudflare Artifact created, but the initial push failed (see the error above)"
  }

  // Write central config
  spin.start("Registering brain in config")
  await writeConfig(targetName, targetDir, qmdPath, gitRemote)
  spin.stop(`Config updated → ${pc.dim(toDisplayPath(CSB_CONFIG))}`)

  // Register the csb MCP server (stdio) with the agents found on this machine,
  // so they can search and write every brain. Idempotent across brains.
  if (mcp) {
    try {
      const { results } = registerMcp({})
      if (results.length) {
        p.log.step(`MCP server ${pc.cyan("csb")} registered\n${results.map(r => r.ok ? pc.dim(`${r.agent} (${r.detail})`) : pc.yellow(`${r.agent}: ${r.detail}`)).join("\n")}`)
      } else {
        p.log.info(`No MCP agent found to register with. Later: ${pc.cyan("csb mcp install")}`)
      }
    } catch (err) {
      p.log.warn(`Couldn't register the MCP server (${err.message}). Run ${pc.cyan("csb mcp install")} later.`)
    }
  }

  // Next steps. `csb` only exists after a global install; npx users get the
  // npx form so the command they copy works.
  const csbBin = process.env.npm_command === "exec" && !globalCsb() ? "npx claude-second-brain" : "csb"
  // Next steps
  const brainDisplayPath = toDisplayPath(targetDir)
  const remoteSteps = remoteProblem
    ? [
        `${pc.yellow("⚠")}  ${pc.yellow(remoteProblem)}`,
        ...(remoteProvider === "github"
          ? [`${pc.cyan(`gh repo create ${repoName} --private --source=. --remote=origin --push`)}  retry`]
          : [
              `${pc.dim("# fix the error above, then delete this brain and re-run, or add any git remote:")}`,
              `${pc.cyan(`csb rm ${targetName} && csb ${targetName}`)}`,
            ]),
        `${pc.cyan("git remote add origin <url> && git push -u origin main")}  any other remote`,
      ]
    : remoteProvider === "cloudflare"
    ? [
        `${pc.cyan(`${csbBin} git-token${targetName ? ` ${targetName}` : ""}`)}  ${pc.dim("# renew the git push/pull token (expires in 90 days)")}`,
      ]
    : remoteProvider === "none"
      ? [
          `${pc.cyan("git remote add origin <url>")}  connect to a remote for sync`,
          `${pc.cyan("git push -u origin main")}`,
        ]
      : []

  const nextSteps = [
    `${pc.cyan(`${csbBin} reindex${targetName ? ` ${targetName}` : ""}`)}  ${pc.dim("# first run downloads ~2GB of models")}`,
    `${pc.cyan(`cd ${brainDisplayPath}`)}`,
    ...agentLaunchSteps(agents),
    ...remoteSteps,
  ].join("\n")

  p.note(nextSteps, "Next steps")
  if (remoteProblem) {
    p.outro(pc.yellow(`Brain created, but the git remote isn't set up: ${remoteProblem}.`))
    process.exitCode = 1
  } else {
    p.outro("Happy knowledge building!")
  }
}

const SUBCOMMANDS = new Set([
  "help", "--help", "-h",
  "create",
  "ls", "list",
  "rm", "remove",
  "path",
  "qmd",
  "exec",
  "use", "default", "switch",
  "doctor",
  "lint",
  "reindex",
  "skills",
  "git-token",
  "upgrade",
  "mcp",
  "rebuild",
  "search",
  ...Object.keys(TWINS),
])
// Words a brain can't be named: every subcommand and alias, plus a few
// likely future ones, so `csb <name>` never shadows a command.
const RESERVED_NAMES = new Set([
  ...[...SUBCOMMANDS].filter(c => !c.startsWith("-")),
  "new", "upgrade", "version",
])

async function main() {
  const [, , cmd, ...rest] = process.argv

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    // `csb help <topic>` or `csb help`
    const topic = rest[0]
    await printHelp(topic || "top")
    return
  }

  // The twins print their vault script's own help.
  if (TWINS[cmd]) {
    await cmdTwin(cmd, rest)
    return
  }

  // Per-subcommand --help / -h — intercept before any prompts run.
  if (SUBCOMMANDS.has(cmd) && hasHelpFlag(rest, cmd === "exec" || cmd === "qmd")) {
    const topicMap = { list: "ls", remove: "rm", default: "use", switch: "use" }
    await printHelp(topicMap[cmd] || cmd)
    return
  }

  if (cmd === "ls" || cmd === "list") {
    await listBrains(rest)
    return
  }
  if (cmd === "rm" || cmd === "remove") {
    const names = rest.filter(a => !a.startsWith("-"))
    const yes = rest.some(a => a === "-y" || a === "--yes")
    const deleteRemote = rest.some(a => a === "--delete-remote")
    const keepRemote = rest.some(a => a === "--keep-remote")
    if (deleteRemote && keepRemote) {
      throw new Error("Cannot use --delete-remote and --keep-remote together.")
    }
    const remoteMode = deleteRemote ? "delete" : keepRemote ? "keep" : "ask"
    await removeBrain(names, { yes, remoteMode })
    return
  }
  if (cmd === "path") {
    await cmdPath(rest)
    return
  }
  if (cmd === "qmd") {
    await cmdQmd(rest)
    return
  }
  if (cmd === "exec") {
    await cmdExec(rest)
    return
  }
  if (cmd === "use" || cmd === "default" || cmd === "switch") {
    await cmdUse(rest)
    return
  }
  if (cmd === "git-token") {
    await cmdGitToken(rest)
    return
  }
  if (cmd === "doctor") {
    await cmdDoctor(rest)
    return
  }
  if (cmd === "lint") {
    await cmdLint(rest)
    return
  }
  if (cmd === "reindex") {
    await cmdReindex(rest)
    return
  }
  if (cmd === "rebuild") {
    await cmdRebuild(rest)
    return
  }
  if (cmd === "search") {
    await cmdSearch(rest)
    return
  }
  if (cmd === "skills") {
    await cmdSkills(rest)
    return
  }
  if (cmd === "upgrade") {
    await cmdUpgrade(rest)
    return
  }
  if (cmd === "mcp") {
    await cmdMcp(rest, { printHelp })
    return
  }
  // `csb create [<name>] [--agent <ids>] [--copy]`, or the `csb [<name>] …` shortcut
  const createArgs = cmd === undefined || cmd === "create" ? rest : [cmd, ...rest]
  const { agents, copy, rest: afterAgents } = parseAgentFlags(createArgs)
  const opts = { agents, copy, yes: false, remote: null, skills: true, mcp: true }
  const positional = []
  for (let i = 0; i < afterAgents.length; i++) {
    const a = afterAgents[i]
    if (a === "-y" || a === "--yes") opts.yes = true
    else if (a === "--no-remote") opts.remote = "none"
    else if (a === "--remote" || a.startsWith("--remote=")) {
      const v = a.includes("=") ? a.slice(9) : afterAgents[++i]
      if (!["github", "cloudflare", "none"].includes(v)) throw new Error("--remote must be github, cloudflare or none.")
      opts.remote = v
    }
    else if (a === "--no-skills") opts.skills = false
    else if (a === "--no-mcp") opts.mcp = false
    else if (a.startsWith("-")) throw new Error(`Unknown option: ${a}. Run \`csb help create\`.`)
    else positional.push(a)
  }
  if (opts.yes && !positional[0]) throw new Error("csb create --yes needs a brain name.")
  await createBrain(positional[0], opts)
}

main().catch(err => {
  p.cancel(err.message)
  process.exit(1)
})
