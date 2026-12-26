# codex-crew

Let Claude Code (or any agent) hand coding work to the **OpenAI Codex CLI** as background jobs — many at once, from many agents — without losing them when the agent's context is compacted, its shell is killed, or the machine sleeps.

Zero dependencies: one Node.js script (Node 18+) plus a Claude Code skill.

## Why

Calling `codex exec` straight from an agent's shell has three problems:

| Problem | What codex-crew does |
| --- | --- |
| **Black box** – the agent only sees what fits in its shell output, and loses it on compaction | Every job is a folder: prompt, full Codex JSONL event log, final message, git changes, `summary.md`. `tail`, `result`, `list` read it back any time, from any agent or session |
| **Termination** – the shell call times out (10 min), the agent exits, the PC sleeps | A detached runner owns the Codex process, heartbeats, and records the Codex session id. A dead runner is detected as `lost`; `resume` continues **the same Codex session** with its full context |
| **Many agents at once** – collisions and runaway process counts | Parallel slot limit (default 6, rest queue), refuses a second writer in the same folder, optional isolated `--worktree` per job, `--owner` labels |

Codex is also told to end each turn with a handoff (what it changed, files, tests and results, open issues), because that message is all the caller sees.

## Install

```sh
git clone https://github.com/Bonnate/codex-crew
cd codex-crew
./install.sh          # macOS / Linux
.\install.ps1         # Windows PowerShell
```

This copies `skills/codex-crew` to `~/.claude/skills/codex-crew`. The Codex CLI must already be installed and signed in (`codex --version`).

Or as a Claude Code plugin:

```
/plugin marketplace add Bonnate/codex-crew
/plugin install codex-crew@codex-crew
```

## Use

In Claude Code just ask, e.g. *"have Codex write the tests for src/parser in parallel with fixing the CLI flags, in separate worktrees"*. The skill teaches Claude the commands. By hand:

```sh
crew() { node ~/.claude/skills/codex-crew/scripts/codex-crew.mjs "$@"; }

crew start -C ~/proj -n tests --owner agentA --worktree --prompt-file brief.md
crew start -C ~/proj -n docs  --owner agentB -s read-only "Summarize the public API in src/"
crew list                       # everything from the last 24h
crew tail tests                 # what Codex is doing right now
crew wait tests docs            # block (≤540s per call), print handoff summaries
crew send tests "Also cover the empty-input case"   # same Codex session, next turn
crew resume <id>                # after a crash/reboot: continue with full context
crew cancel <id>
```

| Command | |
| --- | --- |
| `start [opts] <prompt\|->` | `-C dir`, `-n name`, `--owner`, `-m model`, `--effort`, `-s sandbox`, `--worktree`, `--allow-shared`, `--timeout min` (default 60), `-c k=v`, `-i image`, `--raw`, `--wait`, `--prompt-file` |
| `send <id> <prompt>` | follow-up turn in the same Codex session |
| `resume <id> [prompt]` | continue a `lost` / `failed` / `timeout` job |
| `wait [id...]` | `--any`, `--timeout sec`; exit 0 done, 1 a job failed, 2 still running |
| `status`, `list` | `--all`, `--active`, `--owner X`, `--json` |
| `tail <id>` | messages, commands, edits, errors |
| `result <id>` | summary; `--full`, `--turn N`, `--json` |
| `cancel`, `recover`, `gc --days N`, `path`, `doctor` | |

Environment: `CODEX_CREW_HOME` (default `~/.codex-crew`), `CODEX_CREW_MAX_PARALLEL` (6), `CODEX_CREW_CODEX` (Codex executable or `codex.js`), `CODEX_CREW_OWNER`.

Without `-s`, `-m`, `--effort`, your own `~/.codex/config.toml` applies — including its sandbox and approval policy. Pass `-s workspace-write` or `-s read-only` if you want a tighter sandbox for delegated work.

## Job folder

```
~/.codex-crew/jobs/<id>/
  job.json          state: status, codex session id, pids, heartbeat, turns
  summary.md        the handoff (what `result` prints)
  turns/<n>/prompt.md  events.jsonl  last.md  stderr.log  runner.log
```

Statuses: `queued` → `running` → `done` | `failed` | `timeout` | `cancelled` | `lost`.

## Test

```sh
node test/smoke.mjs
```

Runs against a fake Codex: parallel limit, folder lock, worktree, cancel, failure + follow-up, timeout, and a runner killed mid-turn that is resumed in the same session.

## License

MIT
