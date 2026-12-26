// Stand-in for `codex exec --json` used by the tests. Directives in the prompt:
//   SLEEP <sec>   take that long     FAIL   end with turn.failed and exit 1
//   WRITE <file>  create a file in the working folder
import { readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const args = process.argv.slice(2)
const emit = e => process.stdout.write(JSON.stringify(e) + '\n')
const sleep = ms => new Promise(r => setTimeout(r, ms))
if (args[0] === '--version') { console.log('fake-codex 0.0.0'); process.exit(0) }
const resumeAt = args.indexOf('resume')
const thread = resumeAt >= 0 ? args[resumeAt + 1] : randomUUID()
const out = args[args.indexOf('-o') + 1]
const prompt = readFileSync(0, 'utf8')
const cwd = args.includes('-C') ? args[args.indexOf('-C') + 1] : process.cwd()

if (resumeAt < 0) emit({ type: 'thread.started', thread_id: thread })
emit({ type: 'turn.started' })
emit({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: `working (resumed=${resumeAt >= 0})` } })
const secs = Number(/SLEEP (\d+)/.exec(prompt)?.[1] || 0)
for (let i = 0; i < secs; i++) {
  emit({ type: 'item.completed', item: { id: `c${i}`, type: 'command_execution', command: `step ${i}`, aggregated_output: '', exit_code: 0, status: 'completed' } })
  await sleep(1000)
}
const file = /WRITE (\S+)/.exec(prompt)?.[1]
if (file) {
  writeFileSync(join(cwd, file), 'x')
  emit({ type: 'item.completed', item: { id: 'f', type: 'file_change', changes: [{ path: file, kind: 'add' }] } })
}
if (prompt.includes('FAIL')) {
  emit({ type: 'turn.failed', error: { message: 'fake failure' } })
  process.exit(1)
}
const reply = `DONE thread=${thread} resumed=${resumeAt >= 0}`
writeFileSync(out, reply)
emit({ type: 'item.completed', item: { id: 'last', type: 'agent_message', text: reply } })
emit({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } })
