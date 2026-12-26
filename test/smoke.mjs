// End-to-end tests against a fake codex: parallel jobs, folder lock, worktree, cancel,
// failure + follow-up, timeout, and a runner killed mid-turn that is resumed with its session.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const here = dirname(fileURLToPath(import.meta.url))
const CLI = join(here, '..', 'skills', 'codex-crew', 'scripts', 'codex-crew.mjs')
const root = mkdtempSync(join(tmpdir(), 'codex-crew-test-'))
const env = { ...process.env, CODEX_CREW_HOME: join(root, 'home'), CODEX_CREW_CODEX: join(here, 'fake-codex.mjs'), CODEX_CREW_MAX_PARALLEL: '3' }
const crew = (args, opts = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', ...opts })
  return { code: r.status, out: r.stdout + r.stderr }
}
const startJob = (args) => {
  const r = crew(['start', '--json', ...args])
  assert.equal(r.code, 0, r.out)
  return JSON.parse(r.out.trim().split('\n').at(-1)).id
}
const job = id => JSON.parse(readFileSync(join(env.CODEX_CREW_HOME, 'jobs', id, 'job.json'), 'utf8'))
const folder = name => { const d = join(root, name); mkdirSync(d, { recursive: true }); return d }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const test = async (name, fn) => {
  const t = Date.now()
  try { await fn(); console.log(`ok   ${name} (${Date.now() - t}ms)`) } catch (e) { console.log(`FAIL ${name}\n${e.stack}`); process.exitCode = 1 }
}

await test('five parallel jobs with a limit of three all finish', async () => {
  const ids = [1, 2, 3, 4, 5].map(i => startJob(['-C', folder(`p${i}`), '-n', `par${i}`, 'SLEEP 3 WRITE out.txt']))
  await sleep(1500)
  const running = ids.map(job).filter(j => j.status === 'running').length
  assert.ok(running <= 3, `running ${running} > 3`)
  const r = crew(['wait', ...ids, '--timeout', '60'])
  assert.equal(r.code, 0, r.out)
  for (const id of ids) assert.equal(job(id).status, 'done')
  assert.ok(existsSync(join(root, 'p1', 'out.txt')))
})

await test('second writer in the same folder is refused; worktree is allowed', async () => {
  const dir = folder('shared')
  spawnSync('git', ['init', '-q', dir]); spawnSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'])
  const a = startJob(['-C', dir, 'SLEEP 4 WRITE a.txt'])
  const b = crew(['start', '-C', dir, 'SLEEP 1'])
  assert.equal(b.code, 3, b.out)
  const ro = startJob(['-C', dir, '-s', 'read-only', 'SLEEP 1'])
  const wt = startJob(['-C', dir, '--worktree', 'WRITE b.txt'])
  const r = crew(['wait', a, ro, wt, '--timeout', '60'])
  assert.equal(r.code, 0, r.out)
  const w = job(wt)
  assert.ok(w.worktree?.branch.startsWith('codex-crew/'))
  assert.ok(existsSync(join(w.workdir, 'b.txt')) && !existsSync(join(dir, 'b.txt')))
  assert.ok(job(a).turns[0].changes.some(l => l.includes('a.txt')), 'git changes recorded')
})

await test('cancel stops a running job', async () => {
  const id = startJob(['-C', folder('c'), 'SLEEP 60'])
  await sleep(2000)
  const r = crew(['cancel', id])
  assert.match(r.out, /cancelled/)
  assert.equal(job(id).status, 'cancelled')
})

await test('failure, then follow-up in the same session', async () => {
  const id = startJob(['-C', folder('f'), 'FAIL'])
  let r = crew(['wait', id, '--timeout', '30'])
  assert.equal(r.code, 1, r.out)
  assert.equal(job(id).status, 'failed')
  const thread = job(id).threadId
  r = crew(['send', id, 'now succeed', '--wait'])
  assert.equal(r.code, 0, r.out)
  assert.equal(job(id).threadId, thread)
  assert.match(crew(['result', id]).out, /resumed=true/)
})

await test('timeout stops the turn', async () => {
  const id = startJob(['-C', folder('t'), '--timeout', '0.05', 'SLEEP 30'])
  const r = crew(['wait', id, '--timeout', '30'])
  assert.equal(r.code, 1, r.out)
  assert.equal(job(id).status, 'timeout')
})

await test('runner killed mid-turn becomes lost, resume continues the codex session', async () => {
  const id = startJob(['-C', folder('l'), 'SLEEP 60'])
  await sleep(2500)
  const j = job(id)
  assert.equal(j.status, 'running')
  const thread = j.threadId
  if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(j.runnerPid), '/T', '/F'])
  else process.kill(j.runnerPid, 'SIGKILL')
  await sleep(500)
  const s = crew(['status', id])
  assert.match(s.out, /lost/, s.out)
  const r = crew(['resume', id, '--wait'])
  assert.equal(r.code, 0, r.out)
  assert.equal(job(id).threadId, thread)
  assert.equal(job(id).turns.length, 2)
  assert.match(r.out, /resumed=true/)
})

await test('runner survives many readers polling its state file', async () => {
  const { spawn } = await import('node:child_process')
  const id = startJob(['-C', folder('r'), 'SLEEP 12'])
  const readers = [1, 2, 3, 4, 5, 6].map(() => spawn(process.execPath, ['-e',
    `const fs=require('fs');const p=process.argv[1];const end=Date.now()+11000;while(Date.now()<end){try{fs.readFileSync(p)}catch{}}`,
    join(env.CODEX_CREW_HOME, 'jobs', id, 'job.json')], { stdio: 'ignore' }))
  const r = crew(['wait', id, '--timeout', '60'])
  readers.forEach(c => c.kill())
  assert.equal(r.code, 0, r.out)
  assert.equal(job(id).status, 'done')
})

console.log(process.exitCode ? 'some tests failed' : 'all tests passed', `(${root})`)
