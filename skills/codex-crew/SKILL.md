---
name: codex-crew
description: Delegate coding work to OpenAI Codex CLI as background jobs that survive agent exits, context compaction and crashes. Use when the user asks to have Codex do (part of) a task, to run several Codex workers in parallel, or to check, continue or collect earlier Codex jobs.
---

# codex-crew

Runs `codex exec` jobs through a detached runner. Each job keeps its prompt, every Codex event, the final message, the git changes and a summary under `~/.codex-crew/jobs/<id>/`, so nothing depends on your context or your shell staying alive. Any agent (you, a subagent, a later session) can wait on a job, read it, or continue the same Codex session.

Command (below written as `crew`):

```
node "${CLAUDE_SKILL_DIR}/scripts/codex-crew.mjs" <command> ...
```

If `${CLAUDE_SKILL_DIR}` was not expanded, use the installed skill's real folder (usually `~/.claude/skills/codex-crew`).

## Start work

1. Write the task as a self-contained brief: goal, files or area, constraints, how to verify, what done looks like. Codex sees nothing of this conversation. For long briefs, write a file and pass `--prompt-file`.
2. Start it: `crew start -C <project> -n <short-name> --owner <your agent name> --prompt-file brief.md`
   - It returns at once with the job id. Codex is told to end with a handoff (what changed, files, tests, open issues); `--raw` turns that off.
   - Several jobs writing in the same folder are refused (exit 3). For parallel writers use `--worktree` (an isolated git worktree on branch `codex-crew/<id>`), separate folders, or `--allow-shared` only when the tasks touch different files. Read-only work: `-s read-only`.
   - Options: `-m <model>`, `--effort low|medium|high|xhigh|max`, `-s <sandbox>`, `--timeout <min>` (default 60), `-c key=value`, `-i <image>`. Without them, the user's Codex config applies.
3. Wait: `crew wait <id> [<id> ...]` blocks up to 540 s (under the shell's 10-minute limit) and prints each finished job's summary. Exit 2 means still running: call `wait` again, or keep working and check later. `--any` returns at the first finished job. For long jobs you may run `wait` in the background.

## Parallel agents

- Each subagent can start and wait on its own jobs; give each `--owner` and a distinct folder or `--worktree`. At most `CODEX_CREW_MAX_PARALLEL` (default 6) Codex processes run at once; the rest queue.
- The orchestrator can see everything: `crew list` (last 24 h), `crew list --owner <name>`, `crew list --active`.

## Never lose a job

- After context compaction, a restart or a new session, run `crew list` (or `crew list --all`) before starting anything again: the jobs and their results are still there.
- `crew tail <id>` shows what Codex is doing now (messages, commands, edits). `crew result <id>` gives the handoff summary; `--full` for every command and the whole final message.
- A job whose runner died (sleep, reboot, crash, killed shell) shows as `lost`. Do not start it over: `crew resume <id> [extra instructions]` continues the same Codex session with all its context. `failed` and `timeout` jobs continue the same way, or with `crew send`.
- Follow-ups on a finished job: `crew send <id> "<follow-up>"` (same Codex session, new turn). `--wait` on start/send/resume blocks until done.
- `crew cancel <id>` stops a job and its Codex process tree.

## Before you report

Codex's message is its own account. Check the changed files (`crew result` lists git changes; review the diff) and rerun the key test yourself before telling the user the work is done. For a worktree job, tell the user the branch (`codex-crew/<id>`) and its path, and merge it only if they ask.

Problems: `crew doctor` shows the Codex it found and whether it runs. If Codex is signed out or out of quota, report it to the user; do not handle their login.
