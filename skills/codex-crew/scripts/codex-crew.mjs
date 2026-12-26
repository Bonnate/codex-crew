#!/usr/bin/env node
// codex-crew: run many Codex CLI jobs from Claude Code (or any agent) without losing them.
// Every job lives in its own folder under CODEX_CREW_HOME (default ~/.codex-crew/jobs/<id>):
// the prompt, every Codex event, the final message, the changed files and a summary.
// A detached runner owns each Codex process, so a job keeps going when the calling agent,
// its shell or its context goes away, and any agent can later wait on it, read it or continue it.
import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const VERSION = '1.0.0'
const SELF = fileURLToPath(import.meta.url)
const WIN = process.platform === 'win32'
const HOME = resolve(process.env.CODEX_CREW_HOME || join(homedir(), '.codex-crew'))
const JOBS = join(HOME, 'jobs')
const SLOTS = join(HOME, 'slots')
const LOCKS = join(HOME, 'locks')
const MAX_PARALLEL = Math.max(1, Number(process.env.CODEX_CREW_MAX_PARALLEL) || 6)
const HEARTBEAT_MS = 10_000
const STALE_MS = 45_000
const ACTIVE = new Set(['queued', 'running'])
const FINAL = new Set(['done', 'failed', 'cancelled', 'timeout', 'lost'])

const WORKER_NOTE = [
  'You are a worker delegated by another coding agent (the caller). The caller cannot see your screen,',
  'only your final message, so make that message a complete handoff:',
  '1. What you did and why, in a few lines.',
  '2. Files you created, changed or deleted.',
  '3. Commands, builds or tests you ran and their results (say plainly if something failed or was not run).',
  '4. Anything unfinished, risky or needing a decision.',
  'Stay inside the task below. Do not commit, push or publish unless the task says so.',
  '', '--- TASK ---', ''
].join('\n')

// ---------- small helpers ----------
const now = () => new Date().toISOString()
const sleep = ms => new Promise(r => setTimeout(r, ms))
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const ensureDir = d => { mkdirSync(d, { recursive: true }); return d }
const readJson = (p, fallback = null) => {
  // A writer may be mid-replace on Windows; retry briefly before giving up.
  for (let i = 0; i < 20; i++) {
    try { return JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')) } catch (e) {
      if (e.code === 'ENOENT' && !existsSync(dirname(p))) return fallback
      if (i === 19) return fallback
      sleepSync(25 + i * 10)
    }
  }
}
const writeJson = (p, v) => {
  const tmp = `${p}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(v, null, 2))
  for (let i = 0; ; i++) {
    try { renameSync(tmp, p); return } catch (e) {
      // Windows refuses a rename while another process (a reader, antivirus, indexer) has the
      // target open. Retry with backoff for ~6s, then fall back to an in-place write.
      if (i < 60) { sleepSync(20 + i * 3); continue }
      try { writeFileSync(p, readFileSync(tmp)); rmSync(tmp, { force: true }); return } catch {}
      rmSync(tmp, { force: true }); throw e
    }
  }
}
const readText = (p, fallback = '') => { try { return readFileSync(p, 'utf8') } catch { return fallback } }
const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more chars)` : s || '')
const oneLine = (s, n = 160) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t }
const normPath = p => { const r = resolve(p); return WIN ? r.toLowerCase() : r }
const pidAlive = pid => {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}
const die = (msg, code = 1) => { process.stderr.write(`codex-crew: ${msg}\n`); process.exit(code) }
const ago = iso => {
  if (!iso) return '-'
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000)
  return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`
}

function lockDir(path, timeoutMs = 15_000) {
  const start = Date.now()
  for (;;) {
    try {
      mkdirSync(path)
      writeFileSync(join(path, 'owner'), String(process.pid))
      return () => rmSync(path, { recursive: true, force: true })
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      const owner = Number(readText(join(path, 'owner')))
      let age = 0
      try { age = Date.now() - statSync(path).mtimeMs } catch {}
      if ((owner && !pidAlive(owner)) || (!owner && age > 5000)) {
        rmSync(path, { recursive: true, force: true }); continue
      }
      if (Date.now() - start > timeoutMs) throw new Error(`lock busy: ${path}`)
      sleepSync(50)
    }
  }
}

// ---------- arguments ----------
function parseArgs(argv, spec) {
  // spec: { flagName: 'bool' | 'str' | 'list' }, short aliases via spec._alias
  const out = { _: [] }
  for (const [k, t] of Object.entries(spec)) if (t === 'list') out[k] = []
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i]
    if (a === '--') { out._.push(...argv.slice(i + 1)); break }
    if (a.startsWith('-') && a !== '-') {
      let val
      if (a.includes('=') && a.startsWith('--')) { [a, val] = [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] }
      const key = (spec._alias || {})[a] || a.replace(/^--?/, '')
      const t = spec[key]
      if (!t) die(`unknown option ${a}`)
      if (t === 'bool') { out[key] = true; continue }
      if (val === undefined) { val = argv[++i]; if (val === undefined) die(`${a} needs a value`) }
      if (t === 'list') out[key].push(val); else out[key] = val
    } else out._.push(a)
  }
  return out
}

function readPrompt(args, positional) {
  if (args['prompt-file']) return readFileSync(resolve(args['prompt-file']), 'utf8').replace(/^\uFEFF/, '')
  if (positional.length === 1 && positional[0] === '-' || positional.length === 0 && !process.stdin.isTTY) {
    try { return readFileSync(0, 'utf8') } catch { return '' }
  }
  return positional.join(' ')
}

// ---------- codex discovery ----------
function findCodex() {
  const override = process.env.CODEX_CREW_CODEX
  if (override) {
    return /\.(m?js|cjs)$/i.test(override)
      ? { cmd: process.execPath, pre: [resolve(override)], shell: false }
      : { cmd: override, pre: [], shell: WIN && /\.(cmd|bat)$/i.test(override) }
  }
  const pathKey = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') || 'PATH'
  const dirs = (process.env[pathKey] || '').split(delimiter).filter(Boolean)
  for (const d of dirs) {
    // npm installs put a JS entry next to the shim; calling it with node avoids cmd.exe quoting trouble.
    const js = join(d, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    if ((existsSync(join(d, 'codex.cmd')) || existsSync(join(d, 'codex'))) && existsSync(js)) {
      return { cmd: process.execPath, pre: [js], shell: false }
    }
  }
  for (const d of dirs) {
    for (const name of WIN ? ['codex.exe'] : ['codex']) {
      if (existsSync(join(d, name))) return { cmd: join(d, name), pre: [], shell: false }
    }
  }
  if (WIN) for (const d of dirs) if (existsSync(join(d, 'codex.cmd'))) return { cmd: join(d, 'codex.cmd'), pre: [], shell: true }
  return { cmd: 'codex', pre: [], shell: WIN }
}

// ---------- job storage ----------
const jobDir = id => join(JOBS, id)
const jobFile = id => join(jobDir(id), 'job.json')
const turnDir = (id, n) => join(jobDir(id), 'turns', String(n))
const loadJob = id => readJson(jobFile(id))
const saveJob = job => writeJson(jobFile(job.id), job)

function allJobs() {
  if (!existsSync(JOBS)) return []
  return readdirSync(JOBS).map(loadJob).filter(Boolean).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

function resolveId(ref) {
  if (!ref) die('job id required')
  if (existsSync(jobFile(ref))) return ref
  const hits = existsSync(JOBS) ? readdirSync(JOBS).filter(d => d.startsWith(ref) || d.endsWith(ref)) : []
  if (hits.length === 1) return hits[0]
  const byName = allJobs().filter(j => j.name === ref)
  if (byName.length) return byName[byName.length - 1].id
  die(hits.length ? `ambiguous id ${ref}: ${hits.join(', ')}` : `no job ${ref}`)
}

function newId(name) {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  const stamp = `${String(d.getFullYear()).slice(2)}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  const slug = (name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24)
  return [stamp, slug, randomBytes(2).toString('hex')].filter(Boolean).join('-')
}

// A job is "really" running only while its runner process is alive and heartbeating.
function liveness(job) {
  if (!ACTIVE.has(job.status)) return job.status
  const fresh = job.heartbeatAt && Date.now() - Date.parse(job.heartbeatAt) < STALE_MS
  if (pidAlive(job.runnerPid) && fresh) return job.status
  if (!job.heartbeatAt && Date.now() - Date.parse(job.updatedAt || job.createdAt) < STALE_MS) return job.status // just launched
  return 'lost'
}

function markLostIfDead(job) {
  if (liveness(job) !== 'lost' || !ACTIVE.has(job.status)) return job
  const release = lockDir(join(jobDir(job.id), 'turn.lock'))
  try {
    job = loadJob(job.id)
    if (liveness(job) === 'lost' && ACTIVE.has(job.status)) {
      if (pidAlive(job.codexPid)) killTree(job.codexPid)
      const t = job.turns[job.turns.length - 1]
      if (t && !t.endedAt) Object.assign(t, { endedAt: now(), status: 'lost', error: 'runner stopped without finishing (machine sleep, reboot, crash or kill)' })
      job.status = 'lost'
      job.updatedAt = now()
      saveJob(job)
      writeSummary(job)
    }
  } finally { release() }
  return job
}

function killTree(pid) {
  if (!pid) return
  if (WIN) spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  else { try { process.kill(-pid, 'SIGTERM') } catch { try { process.kill(pid, 'SIGTERM') } catch {} } }
}

// ---------- git helpers ----------
function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true })
  return r.status === 0 ? r.stdout : null
}
const gitStatus = cwd => {
  const out = git(cwd, ['status', '--porcelain=v1', '-uall'])
  return out === null ? null : out.split('\n').filter(Boolean)
}

// ---------- summary (the handoff the caller reads) ----------
function turnStats(id, n) {
  const stats = { commands: [], files: new Map(), messages: [], errors: [], usage: null, todo: null }
  const lines = readText(join(turnDir(id, n), 'events.jsonl')).split('\n')
  for (const line of lines) {
    if (!line.trim()) continue
    let ev; try { ev = JSON.parse(line) } catch { continue }
    const it = ev.item
    if (ev.type === 'item.completed' && it) {
      if (it.type === 'command_execution') stats.commands.push({ cmd: it.command, exit: it.exit_code, out: it.aggregated_output })
      else if (it.type === 'file_change') for (const c of it.changes || []) stats.files.set(c.path, c.kind || 'update')
      else if (it.type === 'agent_message') stats.messages.push(it.text)
      else if (it.type === 'error') stats.errors.push(it.message)
      else if (it.type === 'todo_list') stats.todo = it.items
    }
    if (ev.type === 'item.updated' && it?.type === 'todo_list') stats.todo = it.items
    if (ev.type === 'turn.completed') stats.usage = ev.usage
    if (ev.type === 'turn.failed') stats.errors.push(ev.error?.message || 'turn failed')
    if (ev.type === 'error') stats.errors.push(ev.message)
  }
  return stats
}

function writeSummary(job) {
  try { writeFileSync(join(jobDir(job.id), 'summary.md'), summarize(job)) } catch {}
}

function summarize(job, { full = false } = {}) {
  const t = job.turns[job.turns.length - 1]
  const n = t?.n ?? 0
  const s = n ? turnStats(job.id, n) : null
  const last = n ? readText(join(turnDir(job.id, n), 'last.md')).trim() || s.messages.at(-1) || '' : ''
  const out = []
  out.push(`# ${job.id}${job.name ? ` (${job.name})` : ''}`)
  out.push(`status: ${liveness(job)}   turn: ${n}/${job.turns.length}   codex session: ${job.threadId || '-'}`)
  out.push(`folder: ${job.workdir}${job.worktree ? `   (worktree, branch ${job.worktree.branch})` : ''}`)
  if (job.owner) out.push(`owner: ${job.owner}`)
  if (t) out.push(`turn started ${t.startedAt}${t.endedAt ? `, ended ${t.endedAt}` : `, last activity ${ago(job.lastEventAt)} ago`}${t.exitCode != null ? `, exit ${t.exitCode}` : ''}`)
  if (t?.error) out.push(`error: ${t.error}`)
  if (s?.errors.length) out.push(`codex errors: ${s.errors.slice(-3).map(e => oneLine(e, 300)).join(' | ')}`)
  if (s?.usage) out.push(`tokens: in ${s.usage.input_tokens ?? '?'} (cached ${s.usage.cached_input_tokens ?? 0}), out ${s.usage.output_tokens ?? '?'}`)
  if (t?.changes?.length) out.push('', '## Changed files (git)', ...t.changes.slice(0, 80).map(l => `  ${l}`), t.changes.length > 80 ? `  … ${t.changes.length - 80} more` : '')
  else if (s?.files.size) out.push('', '## Changed files (reported by codex)', ...[...s.files].slice(0, 80).map(([p, k]) => `  ${k} ${p}`))
  if (s?.commands.length) {
    out.push('', `## Commands (${s.commands.length})`)
    for (const c of s.commands.slice(full ? 0 : -12)) out.push(`  [${c.exit ?? '?'}] ${oneLine(c.cmd, 200)}`)
  }
  if (s?.todo?.length) out.push('', '## Plan', ...s.todo.map(i => `  [${i.completed ? 'x' : ' '}] ${i.text}`))
  out.push('', '## Final message', last ? (full ? last : clip(last, 6000)) : liveness(job) === 'running' ? '(still running)' : '(none)')
  if (FINAL.has(liveness(job)) && liveness(job) !== 'done' && job.threadId) {
    out.push('', `To continue with full codex context: codex-crew send ${job.id} "<follow-up>"`)
  }
  return out.join('\n') + '\n'
}

// ---------- runner (detached; one per turn) ----------
async function runTurn(id, n) {
  const dir = jobDir(id)
  let job = loadJob(id)
  const turn = job.turns.find(t => t.n === n)
  const tdir = turnDir(id, n)
  const update = mut => {
    // Only the runner writes job.json while the turn runs; the caller signals via files (cancel).
    // A failed save must never kill the runner (and with it the Codex process): log and go on.
    try {
      const fresh = loadJob(id)
      if (fresh) job = fresh
      const t = job.turns.find(x => x.n === n)
      mut(job, t); job.updatedAt = now(); saveJob(job)
    } catch (e) {
      try { appendFileSync(join(tdir, 'runner.log'), `${now()} state save failed: ${e.message}\n`) } catch {}
    }
  }
  const cancelled = () => existsSync(join(dir, 'cancel'))
  const heartbeat = setInterval(() => update(j => { j.heartbeatAt = now(); j.runnerPid = process.pid }), HEARTBEAT_MS)
  update(j => { j.runnerPid = process.pid; j.heartbeatAt = now() })

  // Wait for a free parallel slot so a burst of agents cannot start 30 Codex processes at once.
  let slot = null
  ensureDir(SLOTS)
  while (!slot) {
    if (cancelled()) break
    for (let i = 0; i < MAX_PARALLEL && !slot; i++) {
      const p = join(SLOTS, String(i))
      try { mkdirSync(p); writeFileSync(join(p, 'owner'), JSON.stringify({ pid: process.pid, id })); slot = p } catch {
        const o = readJson(join(p, 'owner'))
        let age = 0; try { age = Date.now() - statSync(p).mtimeMs } catch {}
        if ((o && !pidAlive(o.pid)) || (!o && age > 10_000)) rmSync(p, { recursive: true, force: true })
      }
    }
    if (!slot) await sleep(1500)
  }
  if (!slot) {
    clearInterval(heartbeat)
    update((j, t) => { j.status = 'cancelled'; Object.assign(t, { status: 'cancelled', endedAt: now() }) })
    writeSummary(job); rmSync(join(dir, 'cancel'), { force: true }); return
  }

  const before = gitStatus(job.workdir)
  const codex = job.codex
  const lastFile = join(tdir, 'last.md')
  const args = [...codex.pre, 'exec']
  if (job.threadId) args.push('resume', job.threadId)
  args.push('--json', '--skip-git-repo-check', '-o', lastFile)
  if (!job.threadId) args.push('-C', job.workdir)
  if (job.model) args.push('-m', job.model)
  if (job.effort) args.push('-c', `model_reasoning_effort="${job.effort}"`)
  if (job.sandbox) {
    if (job.threadId) args.push('-c', `sandbox_mode="${job.sandbox}"`); else args.push('-s', job.sandbox)
  }
  for (const c of job.config || []) args.push('-c', c)
  for (const img of turn.images || []) args.push('-i', img)
  args.push('-')

  const stdout = openSync(join(tdir, 'events.jsonl'), 'a')
  const stderrFd = openSync(join(tdir, 'stderr.log'), 'a')
  const child = spawn(codex.cmd, args, {
    cwd: job.workdir, windowsHide: true, shell: codex.shell, detached: !WIN,
    stdio: ['pipe', 'pipe', stderrFd], env: { ...process.env, CODEX_CREW_JOB: id }
  })
  update((j, t) => { j.status = 'running'; j.codexPid = child.pid; t.status = 'running'; t.startedAt = now() })

  let threadId = job.threadId
  let completed = false
  let failure = null
  let lastWrite = 0
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const rlClosed = new Promise(r => rl.once('close', r))
  rl.on('line', line => {
    appendFileSync(stdout, line + '\n')
    let ev; try { ev = JSON.parse(line) } catch { return }
    if (ev.type === 'thread.started' && ev.thread_id && !threadId) {
      threadId = ev.thread_id
      update(j => { j.threadId = threadId; j.lastEventAt = now() })
    }
    if (ev.type === 'turn.completed') completed = true
    if (ev.type === 'turn.failed') failure = ev.error?.message || 'turn failed'
    if (ev.type === 'error' && ev.message) failure = ev.message
    if (Date.now() - lastWrite > 2000) { lastWrite = Date.now(); update(j => { j.lastEventAt = now() }) }
  })
  child.stdin.on('error', () => {})
  child.stdin.end(turn.raw ? readText(join(tdir, 'prompt.md')) : WORKER_NOTE + readText(join(tdir, 'prompt.md')))

  let stopReason = null
  const deadline = job.timeoutMin > 0 ? Date.now() + job.timeoutMin * 60_000 : Infinity
  const watch = setInterval(() => {
    if (stopReason) return
    if (cancelled()) stopReason = 'cancelled'
    else if (Date.now() > deadline) stopReason = 'timeout'
    if (stopReason) killTree(child.pid)
  }, 1000)

  const exitCode = await new Promise(res => {
    child.once('error', e => { failure = `could not start codex: ${e.message}`; res(-1) })
    child.once('close', code => res(code))
  })
  clearInterval(watch)
  await Promise.race([rlClosed, sleep(3000)])
  closeSync(stdout); closeSync(stderrFd)

  const after = gitStatus(job.workdir)
  let changes = null
  if (after) {
    const was = new Set(before || [])
    changes = after.filter(l => !was.has(l))
    // Files already dirty before the turn may have been edited again; list them separately.
    const stillDirty = after.filter(l => was.has(l))
    if (stillDirty.length) changes.push(...stillDirty.map(l => `${l}   (already modified before this turn)`))
  }
  const status = stopReason || (exitCode === 0 && completed && !failure ? 'done' : 'failed')
  if (status === 'failed' && !failure) {
    const err = readText(join(tdir, 'stderr.log')).trim().split('\n').slice(-5).join(' | ')
    failure = oneLine(err || `codex exited with code ${exitCode}`, 600)
  }
  clearInterval(heartbeat)
  update((j, t) => {
    j.status = status; j.codexPid = null; j.heartbeatAt = now(); if (threadId) j.threadId = threadId
    Object.assign(t, { status, endedAt: now(), exitCode, changes, error: status === 'done' ? null : (stopReason ? `stopped: ${stopReason}` : failure) })
  })
  rmSync(slot, { recursive: true, force: true })
  rmSync(join(dir, 'cancel'), { force: true })
  writeSummary(job)
  appendFileSync(join(HOME, 'ledger.jsonl'), JSON.stringify({ at: now(), id, turn: n, status, thread: threadId }) + '\n')
}

function launchRunner(id, n) {
  const log = openSync(join(turnDir(id, n), 'runner.log'), 'a')
  const child = spawn(process.execPath, [SELF, '_run', id, String(n)], {
    detached: true, windowsHide: true, stdio: ['ignore', log, log], cwd: HOME
  })
  child.unref()
  closeSync(log)
  return child.pid
}

// ---------- commands ----------
function addTurn(job, prompt, { raw = false, images = [] } = {}) {
  const n = job.turns.length + 1
  ensureDir(turnDir(job.id, n))
  writeFileSync(join(turnDir(job.id, n), 'prompt.md'), prompt)
  rmSync(join(jobDir(job.id), 'cancel'), { force: true })
  job.turns.push({ n, status: 'queued', createdAt: now(), raw, images: images.map(p => resolve(p)) })
  job.status = 'queued'
  job.heartbeatAt = null
  job.updatedAt = now()
  return n
}

async function cmdStart(argv) {
  const a = parseArgs(argv, {
    cd: 'str', name: 'str', owner: 'str', model: 'str', effort: 'str', sandbox: 'str', timeout: 'str',
    'prompt-file': 'str', worktree: 'bool', wait: 'bool', 'allow-shared': 'bool', raw: 'bool',
    config: 'list', image: 'list', json: 'bool', _alias: { '-C': 'cd', '-m': 'model', '-s': 'sandbox', '-c': 'config', '-i': 'image', '-n': 'name' }
  })
  const prompt = readPrompt(a, a._)
  if (!prompt.trim()) die('empty prompt (pass text, --prompt-file FILE, or pipe it on stdin)')
  const cwd = resolve(a.cd || process.cwd())
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) die(`not a folder: ${cwd}`)
  ensureDir(JOBS); ensureDir(LOCKS)
  const id = newId(a.name)
  let workdir = cwd
  let worktree = null
  if (a.worktree) {
    const top = git(cwd, ['rev-parse', '--show-toplevel'])
    if (!top) die('--worktree needs a git repository')
    const root = top.trim()
    const branch = `codex-crew/${id}`
    const path = join(HOME, 'worktrees', id)
    ensureDir(dirname(path))
    const r = spawnSync('git', ['-C', root, 'worktree', 'add', '-b', branch, path, 'HEAD'], { encoding: 'utf8', windowsHide: true })
    if (r.status !== 0) die(`git worktree add failed: ${r.stderr.trim()}`)
    const rel = resolve(cwd).slice(resolve(root).length).replace(/^[\\/]/, '')
    workdir = rel ? join(path, rel) : path
    worktree = { repo: root, path, branch, base: git(root, ['rev-parse', 'HEAD'])?.trim() }
    const dirty = gitStatus(root)
    if (dirty?.length) process.stderr.write(`note: ${dirty.length} uncommitted change(s) in ${root} are NOT in the worktree (it starts from HEAD).\n`)
  }

  const release = lockDir(join(LOCKS, 'start'))
  try {
    const writes = a.sandbox !== 'read-only'
    if (writes && !a['allow-shared']) {
      const clash = allJobs().map(markLostIfDead).filter(j => ACTIVE.has(j.status) && j.writes && normPath(j.workdir) === normPath(workdir))
      if (clash.length) {
        die(`folder busy: job ${clash.map(j => j.id).join(', ')} is already writing in ${workdir}.\n` +
          'Use --worktree for an isolated copy, --sandbox read-only for a read-only job, wait for it, or --allow-shared if the tasks touch different files.', 3)
      }
    }
    ensureDir(jobDir(id))
    const job = {
      id, name: a.name || null, owner: a.owner || process.env.CODEX_CREW_OWNER || null, version: VERSION,
      cwd, workdir, worktree, writes, model: a.model || null, effort: a.effort || null, sandbox: a.sandbox || null,
      config: a.config, timeoutMin: a.timeout !== undefined ? Number(a.timeout) : 60, codex: findCodex(),
      status: 'queued', threadId: null, runnerPid: null, codexPid: null, createdAt: now(), updatedAt: now(), turns: []
    }
    const n = addTurn(job, prompt, { raw: a.raw, images: a.image })
    saveJob(job)
    // The runner records its own pid and state; saving here again could overwrite them.
    launchRunner(id, n)
  } finally { release() }
  appendFileSync(join(HOME, 'ledger.jsonl'), JSON.stringify({ at: now(), id, turn: 1, status: 'started', cwd: workdir }) + '\n')
  if (a.wait) return cmdWait([id])
  if (a.json) console.log(JSON.stringify({ id, workdir, worktree }))
  else console.log(`started ${id}\nfolder: ${workdir}${worktree ? `\nworktree branch: ${worktree.branch}` : ''}\nnext: codex-crew wait ${id}   (or status / tail / result)`)
}

async function cmdSend(argv, { resume = false } = {}) {
  const a = parseArgs(argv, { 'prompt-file': 'str', wait: 'bool', raw: 'bool', image: 'list', timeout: 'str', _alias: { '-i': 'image' } })
  const id = resolveId(a._.shift())
  let prompt = readPrompt(a, a._)
  if (!prompt.trim()) {
    if (!resume) die('empty follow-up prompt')
    prompt = 'You were interrupted before finishing. Check the current state of the files first, then continue the original task from where you stopped and give the full handoff at the end.'
  }
  const release = lockDir(join(jobDir(id), 'turn.lock'))
  let n
  try {
    let job = markLostIfDeadUnlocked(loadJob(id))
    if (ACTIVE.has(job.status)) die(`job ${id} is still ${job.status}; wait for it or cancel it first`, 3)
    if (!job.threadId) {
      // Codex never started a session (failed at launch). Start the same task fresh.
      process.stderr.write('note: no codex session recorded for this job; the prompt starts a new codex session in the same folder.\n')
    }
    if (a.timeout !== undefined) job.timeoutMin = Number(a.timeout)
    job.codex = findCodex()
    n = addTurn(job, prompt, { raw: a.raw, images: a.image })
    saveJob(job)
    // The runner records its own pid and state; saving here again could overwrite them.
    launchRunner(id, n)
  } finally { release() }
  if (a.wait) return cmdWait([id])
  console.log(`sent turn ${n} to ${id}\nnext: codex-crew wait ${id}`)
}

// Variant used while the caller already holds the turn lock.
function markLostIfDeadUnlocked(job) {
  if (liveness(job) === 'lost' && ACTIVE.has(job.status)) {
    if (pidAlive(job.codexPid)) killTree(job.codexPid)
    const t = job.turns[job.turns.length - 1]
    if (t && !t.endedAt) Object.assign(t, { endedAt: now(), status: 'lost', error: 'runner stopped without finishing' })
    job.status = 'lost'; job.updatedAt = now(); saveJob(job); writeSummary(job)
  }
  return job
}

function statusLine(job) {
  const st = liveness(job)
  const t = job.turns[job.turns.length - 1]
  const s = turnStats(job.id, t.n)
  const lastMsg = s.messages.at(-1)
  const lastCmd = s.commands.at(-1)
  return `${job.id.padEnd(34)} ${st.padEnd(9)} turn ${t.n}  ${ago(t.startedAt || t.createdAt)} ago  ` +
    `cmds ${s.commands.length}  files ${t.changes?.length ?? s.files.size}  ` +
    (st === 'running' ? `last: ${oneLine(lastMsg || lastCmd?.cmd || '(starting)', 90)}` : t.error ? `error: ${oneLine(t.error, 90)}` : '') +
    (job.owner ? `  [${job.owner}]` : '')
}

function cmdStatus(argv) {
  const a = parseArgs(argv, { json: 'bool' })
  if (!a._.length) return cmdList(argv)
  for (const ref of a._) {
    const job = markLostIfDead(loadJob(resolveId(ref)))
    if (a.json) console.log(JSON.stringify({ ...job, status: liveness(job) }, null, 2))
    else console.log(statusLine(job))
  }
}

function cmdList(argv) {
  const a = parseArgs(argv, { all: 'bool', owner: 'str', json: 'bool', active: 'bool', limit: 'str' })
  let jobs = allJobs().map(markLostIfDead)
  if (a.owner) jobs = jobs.filter(j => j.owner === a.owner)
  if (a.active) jobs = jobs.filter(j => ACTIVE.has(liveness(j)))
  else if (!a.all) jobs = jobs.filter(j => ACTIVE.has(liveness(j)) || Date.now() - Date.parse(j.updatedAt) < 24 * 3600_000)
  if (a.limit) jobs = jobs.slice(-Number(a.limit))
  if (a.json) return console.log(JSON.stringify(jobs.map(j => ({ id: j.id, name: j.name, owner: j.owner, status: liveness(j), turns: j.turns.length, workdir: j.workdir, threadId: j.threadId, updatedAt: j.updatedAt })), null, 2))
  if (!jobs.length) return console.log(a.all ? 'no jobs' : 'no jobs in the last 24h (use --all)')
  for (const j of jobs) console.log(statusLine(j))
}

async function cmdWait(argv) {
  const a = parseArgs(argv, { any: 'bool', timeout: 'str', quiet: 'bool' })
  const ids = a._.length ? a._.map(resolveId) : allJobs().filter(j => ACTIVE.has(liveness(j))).map(j => j.id)
  if (!ids.length) return console.log('nothing to wait for')
  // Default stays under the 10-minute limit of a Claude Code shell call; call wait again to keep waiting.
  const limit = Date.now() + (a.timeout !== undefined ? Number(a.timeout) : 540) * 1000
  const shown = new Set()
  let lastPulse = 0
  for (;;) {
    const jobs = ids.map(id => markLostIfDead(loadJob(id)))
    for (const j of jobs) {
      if (FINAL.has(liveness(j)) && !shown.has(j.id)) { shown.add(j.id); console.log(summarize(j)); console.log('-'.repeat(60)) }
    }
    const done = jobs.filter(j => FINAL.has(liveness(j)))
    if (done.length === jobs.length || (a.any && done.length)) {
      const bad = done.filter(j => liveness(j) !== 'done')
      process.exitCode = bad.length ? 1 : 0
      if (a.any && done.length < jobs.length) console.log(`still running: ${jobs.filter(j => !FINAL.has(liveness(j))).map(j => j.id).join(', ')}`)
      return
    }
    if (Date.now() > limit) {
      console.log('wait timed out; jobs keep running in the background:')
      for (const j of jobs.filter(x => !FINAL.has(liveness(x)))) console.log('  ' + statusLine(j))
      console.log(`run again: codex-crew wait ${jobs.filter(x => !FINAL.has(liveness(x))).map(j => j.id).join(' ')}`)
      process.exitCode = 2
      return
    }
    if (!a.quiet && Date.now() - lastPulse > 60_000 && lastPulse) {
      for (const j of jobs.filter(x => !FINAL.has(liveness(x)))) console.log('… ' + statusLine(j))
    }
    if (!lastPulse) lastPulse = Date.now(); else if (Date.now() - lastPulse > 60_000) lastPulse = Date.now()
    await sleep(2000)
  }
}

function cmdResult(argv) {
  const a = parseArgs(argv, { full: 'bool', turn: 'str', json: 'bool' })
  const job = markLostIfDead(loadJob(resolveId(a._[0])))
  if (a.turn) {
    const n = Number(a.turn)
    console.log(readText(join(turnDir(job.id, n), 'last.md')) || turnStats(job.id, n).messages.at(-1) || '(no final message)')
    return
  }
  if (a.json) {
    const t = job.turns.at(-1)
    return console.log(JSON.stringify({ id: job.id, status: liveness(job), threadId: job.threadId, workdir: job.workdir, worktree: job.worktree, turn: t.n, error: t.error, changes: t.changes, last: readText(join(turnDir(job.id, t.n), 'last.md')) }, null, 2))
  }
  console.log(summarize(job, { full: a.full }))
}

function cmdTail(argv) {
  const a = parseArgs(argv, { n: 'str', turn: 'str', follow: 'bool', _alias: { '-f': 'follow' } })
  const job = loadJob(resolveId(a._[0]))
  const n = Number(a.turn || job.turns.length)
  const max = Number(a.n || 30)
  const lines = readText(join(turnDir(job.id, n), 'events.jsonl')).split('\n').filter(Boolean)
  const out = []
  for (const line of lines) {
    let ev; try { ev = JSON.parse(line) } catch { out.push(line); continue }
    const it = ev.item
    if (ev.type === 'item.completed' && it) {
      if (it.type === 'agent_message') out.push(`say: ${oneLine(it.text, 400)}`)
      else if (it.type === 'reasoning') out.push(`think: ${oneLine(it.text, 200)}`)
      else if (it.type === 'command_execution') out.push(`run[${it.exit_code}]: ${oneLine(it.command, 200)}${it.exit_code ? `\n   ${oneLine(it.aggregated_output, 300)}` : ''}`)
      else if (it.type === 'file_change') out.push(`edit: ${(it.changes || []).map(c => `${c.kind} ${c.path}`).join(', ')}`)
      else if (it.type === 'mcp_tool_call') out.push(`tool: ${it.server}.${it.tool} ${it.status || ''}`)
      else if (it.type === 'web_search') out.push(`search: ${oneLine(it.query, 150)}`)
      else if (it.type === 'error') out.push(`error: ${oneLine(it.message, 300)}`)
    } else if (ev.type === 'item.started' && it?.type === 'command_execution') out.push(`running: ${oneLine(it.command, 200)}`)
    else if (ev.type === 'turn.failed') out.push(`TURN FAILED: ${oneLine(ev.error?.message, 300)}`)
    else if (ev.type === 'error') out.push(`error: ${oneLine(ev.message, 300)}`)
    else if (ev.type === 'turn.completed') out.push('turn completed')
  }
  // Drop "running:" lines whose command has already completed right after.
  const shown = out.filter((l, i) => !(l.startsWith('running: ') && out[i + 1]?.startsWith('run[')))
  console.log(`${statusLine(markLostIfDead(job))}\n` + (shown.slice(-max).join('\n') || '(no events yet)'))
  const err = readText(join(turnDir(job.id, n), 'stderr.log')).trim()
  if (err && liveness(job) !== 'running') console.log(`--- stderr (last lines)\n${err.split('\n').slice(-6).join('\n')}`)
}

async function cmdCancel(argv) {
  const ids = argv.map(resolveId)
  for (const id of ids) {
    const job = loadJob(id)
    if (!ACTIVE.has(job.status)) { console.log(`${id}: already ${job.status}`); continue }
    writeFileSync(join(jobDir(id), 'cancel'), now())
    const end = Date.now() + 15_000
    let j = job
    while (Date.now() < end) { await sleep(500); j = markLostIfDead(loadJob(id)); if (FINAL.has(liveness(j))) break }
    if (!FINAL.has(liveness(j))) { killTree(j.codexPid); killTree(j.runnerPid); j = markLostIfDead(loadJob(id)) }
    console.log(`${id}: ${liveness(j)}`)
  }
}

function cmdRecover() {
  const jobs = allJobs()
  let found = 0
  for (const j of jobs) {
    if (!ACTIVE.has(j.status)) continue
    const after = markLostIfDead(j)
    if (after.status === 'lost') { found++; console.log(`lost: ${j.id}  session ${j.threadId || '-'}  -> codex-crew resume ${j.id}`) }
  }
  for (const j of jobs.filter(x => x.status === 'lost' && !found)) console.log(`lost earlier: ${j.id} -> codex-crew resume ${j.id}`)
  // Clear parallel slots whose owners are gone.
  if (existsSync(SLOTS)) for (const s of readdirSync(SLOTS)) {
    const o = readJson(join(SLOTS, s, 'owner'))
    if (!o || !pidAlive(o.pid)) rmSync(join(SLOTS, s), { recursive: true, force: true })
  }
  console.log(found ? `${found} job(s) marked lost; resume them to continue with their codex context` : 'no newly lost jobs')
}

function cmdGc(argv) {
  const a = parseArgs(argv, { days: 'str', 'dry-run': 'bool' })
  const days = Number(a.days ?? 14)
  const cutoff = Date.now() - days * 86400_000
  for (const j of allJobs()) {
    if (!FINAL.has(liveness(j)) || Date.parse(j.updatedAt) > cutoff) continue
    console.log(`${a['dry-run'] ? 'would remove' : 'removed'} ${j.id}`)
    if (a['dry-run']) continue
    if (j.worktree) spawnSync('git', ['-C', j.worktree.repo, 'worktree', 'remove', '--force', j.worktree.path], { windowsHide: true })
    rmSync(jobDir(j.id), { recursive: true, force: true })
  }
}

function cmdPath(argv) {
  const id = resolveId(argv[0])
  console.log(jobDir(id))
}

function cmdDoctor() {
  const c = findCodex()
  console.log(`codex-crew ${VERSION}\nhome: ${HOME}\nmax parallel: ${MAX_PARALLEL}\ncodex: ${[c.cmd, ...c.pre].join(' ')}`)
  const r = spawnSync(c.cmd, [...c.pre, '--version'], { encoding: 'utf8', shell: c.shell, windowsHide: true })
  console.log(r.status === 0 ? `version: ${r.stdout.trim()}` : `codex not runnable: ${(r.stderr || r.error?.message || '').trim()}`)
  const active = allJobs().map(markLostIfDead).filter(j => ACTIVE.has(liveness(j)))
  console.log(`active jobs: ${active.length}`)
}

const HELP = `codex-crew ${VERSION} - run Codex CLI jobs in the background without losing them

  start [opts] <prompt|->     start a job (prompt as text, --prompt-file F, or stdin)
      -C, --cd DIR            working folder (default: current)
      -n, --name NAME         short label (also usable as the id)
      --owner LABEL           who started it (agent name), for list --owner
      -m, --model M           codex model        --effort low|medium|high|xhigh|max
      -s, --sandbox MODE      read-only | workspace-write | danger-full-access (default: your codex config)
      --worktree              run in an isolated git worktree on branch codex-crew/<id>
      --allow-shared          allow a second writing job in the same folder
      --timeout MIN           stop the turn after MIN minutes (default 60, 0 = none)
      -c key=value            extra codex config (repeatable)   -i FILE  attach image
      --raw                   send the prompt without the handoff instructions
      --wait                  block until it finishes and print the result
  send <id> <prompt|->        continue the same codex session with a follow-up turn
  resume <id> [prompt]        continue a lost/failed/timed-out job with its full codex context
  wait [id...] [--any] [--timeout SEC]   block until jobs finish (default 540s), print results
  status [id...] | list [--all|--active|--owner X]
  tail <id> [-n 30]           what codex is doing: messages, commands, edits
  result <id> [--full|--turn N|--json]   handoff summary: final message, changed files, commands
  cancel <id...>              stop jobs (kills the codex process tree)
  recover                     mark jobs whose runner died as lost (then resume them)
  gc [--days 14] [--dry-run]  delete finished jobs older than N days
  path <id> | doctor

Env: CODEX_CREW_HOME (default ~/.codex-crew), CODEX_CREW_MAX_PARALLEL (default 6),
     CODEX_CREW_CODEX (path to codex executable or codex.js), CODEX_CREW_OWNER.
Exit codes: 0 ok/done, 1 a job failed, 2 wait timed out (jobs still running), 3 refused (busy).
`

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  ensureDir(HOME)
  switch (cmd) {
    case '_run': return runTurn(rest[0], Number(rest[1]))
    case 'start': case 'run': return cmdStart(rest)
    case 'send': return cmdSend(rest)
    case 'resume': return cmdSend(rest, { resume: true })
    case 'wait': return cmdWait(rest)
    case 'status': return cmdStatus(rest)
    case 'list': case 'ls': return cmdList(rest)
    case 'result': case 'brief': return cmdResult(rest)
    case 'tail': case 'log': return cmdTail(rest)
    case 'cancel': case 'stop': return cmdCancel(rest)
    case 'recover': return cmdRecover()
    case 'gc': return cmdGc(rest)
    case 'path': return cmdPath(rest)
    case 'doctor': return cmdDoctor()
    case '--version': case '-V': return console.log(VERSION)
    default: process.stdout.write(HELP); if (cmd && cmd !== 'help' && cmd !== '--help' && cmd !== '-h') process.exitCode = 1
  }
}

main().catch(e => die(e.stack || e.message))
