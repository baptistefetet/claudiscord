# Claudiscord

Single-user Discord relay to Claude Code CLI and/or Codex CLI + scheduled job runner. Single Node.js process. See `README.md` for installation and the commands reference, `BACKLOG.md` for the backlog.

Write `README.md` for people installing, configuring and using Claudiscord. Update it only when something changes for them. Keep agent instructions in `src/prompts.js`, cross-module rules here and implementation details next to the code.

## Architecture

```
Discord message (DM, guild channel, thread, text-in-voice)
  -> authorized user only (AUTHORIZED_USER_ID, required at boot) -> command dispatcher
  -> executePrompt(agent, mode, prompt, { channelId })   [FIFO keyed by channelId]
       mode admin -> host CLI, mode sandbox -> docker exec in the single container
Scheduler (minute ticker) -> script and/or agent prompt (scheduled: true) -> notify job.channel_id
```

- Each channel (DM and public thread included) has its own `mode` (`admin`/`sandbox`), `agent` (`claude`/`codex`) and session, persisted in `ADMIN_USER_HOME/.claudiscord/sessions.json`. A thread snapshots its parent's mode/agent on first contact but starts a fresh session; a `/fork` thread snapshots its source's mode/agent/model/`depotPath` and forks its session on the first run (`forkFrom`), so the source is never touched. That first run misses the prompt cache: the system prompt carries the thread name.
- `/btw` answers from a copy of the channel's session that nothing keeps (`ephemeral`: `--no-session-persistence` / `--ephemeral`, no session write even on error). It queues in the channel FIFO like a message, so it never copies a turn in flight and its no-session refusal (`SESSION_REQUIRED`) is checked at its turn, and keeps the system prompt unchanged so the cache still matches; its marker goes in the user turn.
- `/compact` summarizes the session in place, as a turn of its own in the channel FIFO like `/btw`. It runs with the channel's usual model, effort and system prompt so it can match the prompt cache (confirmed for Claude, not measurable for Codex). Claude takes `/compact` as a prompt; Codex needs `app-server` (`thread/compact/start`). The slash command's only reply is the outcome, deferred behind Discord's "thinking" placeholder after 2 s (editing a posted message would mark it "(edited)"); past the 15-min interaction token, the outcome is a plain message.
- `sessionId` belongs to the agent (Claude UUID vs Codex thread id): `/new`, a mode switch or an agent switch reset it, and are refused while the channel is busy.
- Both agents are optional, at least one required (`CLAUDE_AVAILABLE`/`CODEX_AVAILABLE`, probed once at boot). Sandbox availability is a live container probe.

## Files

```
src/index.js       Discord handler, message batching, slash-command adapter, thread/upload handling
src/config.js      .env, paths, constants, AGENT_MODELS, REASONING_EFFORT
src/prompts.js     System prompt (agent-agnostic), scheduling doc, GPT-Live instructions, SOUL.md and LEXICON.md
src/executor.js    executePrompt: model selection, host/sandbox env, session persistence
src/queue.js       Per-channel FIFOs, maintenance gate, running-run registry (/stop)
src/spawn.js       spawnCollect: subprocess runner (cancellable, line streaming)
src/claude.js      Claude exec/login/usage/version + progress parsing
src/codex.js       Codex exec/login/usage/version/token refresh + progress parsing
src/container.js   Docker image/container, host binary mounts, sandbox file writes
src/scheduler.js   Ticker, reloadJobs, executeJob, NOTIFY_NONE, non-isolated job cleanup
src/jobs-store.js  SQLite jobs via the sqlite3 CLI
src/sessions.js    sessions.json, dropSession observer
src/commands.js    COMMANDS registry + dispatch (text and slash)
src/login.js src/shell.js src/diff.js src/gist.js src/skills.js src/uploads.js src/attachments.js src/stt.js
src/voice.js       Voice channel assistant (audio, connection, delegation, autojoin)
src/live.js        GPT-Live call (WebRTC + sideband)
scripts/rebuild-sandbox.sh  Build image (UID/GID from SANDBOX_HOME), open Claude versions dir
scripts/update-sandbox.sh   apt upgrade inside the container (/upgrade)
```

## Models

- `/model` stores a validated short name for the session without changing its id. Text, voice delegations, `/btw` and `/compact` use that choice or the agent default. `dropSession` clears it. Like other session changes, `/model` is refused on a busy channel.
- `executor.js` resolves the CLI id from `AGENT_MODELS` inside the queue. Scheduled prompts always use the agent's job model, even on a shared session. Both model and `REASONING_EFFORT` override local CLI config.

## Queues and stopping

- `queue.js::runQueued(key)`: strict FIFO per channel (jobs included), channels run concurrently. `/login`, `!shell`, `/upgrade` use `runMaintenance`: refused while anything runs, then block new work.
- Messages sent while a channel is busy merge into one batch (⏳ reaction), closed when it reaches the head of the queue and echoed as a quote before its answer. `/btw` and `/compact` are turns of their own: they close the open batch and join none.
- `/stop` kills the running process, not the queue. Registry keyed by the queue key (not `channelId`) so an isolated job is stoppable from the channel it blocks.
- A stopped run rejects `CANCELLED` with its partial output, from which adapters recover the session id; a stopped job skips `recordJobRun`.
- Host runs are `detached` so the whole process group is killed. Sandbox runs need a second, container-side kill: `docker exec` does not propagate signals, so `killContainerRun` matches the `CLAUDISCORD_RUN=<uuid>` env marker (never the command name: other channels share the container). The service's `ExecStopPost` does the same at stop.
- Agent prompts have no timeout. Only job scripts set `JOB_SCRIPT_TIMEOUT_MS` and `JOB_SCRIPT_MAX_BYTES`.

## Sandbox

- Single container `claudiscord-sandbox` (1 CPU, bridge, user `claude`, `sleep infinity` + `docker exec`), `SANDBOX_HOME` → `/home/claude`. Docker is optional (`DOCKER_AVAILABLE`).
- Isolation is filesystem and process only: the default bridge network has no egress filtering, so the sandbox reaches the host's services and the LAN. Anything listening there must enforce its own authentication.
- Agent binaries come from the host, bind-mounted read-only at container creation: Claude's `versions/` dir and Codex's `releases/` dir (directories, so updates are visible; the image wrappers run the highest version). Never mount `CODEX_HOME`: it holds the admin `auth.json`. Sources are layout-checked before mounting, so a package-manager Codex is host-only.
- Mounts are fixed at creation: a stale one shows up as a `/version` mismatch, fixed by recreating the container.
- Claudiscord never changes host permissions at runtime; `rebuild-sandbox.sh` opens the Claude versions dir once. The container `claude` UID/GID follow `SANDBOX_HOME` ownership (build arg + `readSandboxIds` for every chown).
- Base image pinned to `node:26-bookworm-slim` (glibc 2.36) for binary compatibility.
- The container user owns the sandbox home: overwrites go through `refreshContainerFile` (single `O_NOFOLLOW` fd), seed-only writes are guarded by `existsSync`.
- Host and sandbox credentials are independent; `/login` targets the channel's current mode and agent.

## Scheduled jobs

- Two SQLite databases, never merged: `<home>/.claudiscord/jobs.db` for admin and sandbox. `job.mode` is the database the job lives in: that is the security boundary. The agent is resolved live from the channel at each run.
- Schema in `jobs-store.js::SCHEMA` (`STRICT`, since agents insert rows through the CLI). A job is stopped by deleting its row; `remaining` 0 = infinite.
- A job needs a nonblank `prompt` or `script`. Scripts run under the job lock and maintenance gate outside the channel FIFO, in the database's environment. With a prompt, only successful nonblank stdout starts an agent and consumes a run. With a blank prompt, every attempt counts and successful nonblank stdout goes directly to Discord without mentions, attachment parsing or agent output filtering.
- All access through the `sqlite3` CLI, each call starting with `.timeout 5000`. No WAL (sidecar files would change ownership of the sandbox db). `recordJobRun` is one transaction.
- The minute ticker never replays missed minutes. `reloadJobs()` runs at boot and after every prompt and job (no `fs.watch`).
- Store only the file name `<job-id>.<extension>` in `jobs.script`. The file is in the mode's `.claudiscord/scripts/`. `jobs-store.js::SCRIPT_RUNNERS` defines the interpreters. SQLite tracks deleted IDs per database so a reload cleans up direct SQL deletions as well as session resets and final runs. Only the exact filename stem identifies the owner.
- Agent-facing reference: the system prompt holds the prohibitions (no crontab etc.) and a pointer to `<home>/.claudiscord/scheduling.md`; job runs get the doc inline. The file is regenerated from `prompts.js::getSchedulingDoc` (admin at boot, sandbox in `ensureStorage`): edit the source, not the file.
- `NOTIFY_NONE` as the last line drops agent output only. The convention must never be described without its "only if the job's prompt asks for it" guard. Errors always notify.
- Non-isolated jobs (`isolated = 0`) end with the channel's live session. Only agent prompts add a conversation turn. Any session drop (`sessions.js::dropSession`, or channel purge) deletes that channel's non-isolated jobs in **both** databases through the `scheduler.handleSessionCleared` observer. `SESSION_REQUIRED`/`CHANNEL_CONTEXT_CHANGED` guard agent runs already past `tick()` but not yet enqueued. Accepted gap: `requireSession` checks that a session exists, not which one, so such a run can join a session opened in the meantime. These runs mark themselves in-band at the head of the prompt, because the system prompt is not in the transcript.

## Slash commands

`COMMANDS` in `commands.js` is the single source for text and native slash commands; `runCommand()` holds the shared gating. Native options are required strings. The text path matches whole commands and accepts arguments for `/btw <question>` and `/model <name>`. All Discord interaction plumbing stays in `index.js` (`registerSlashCommands` on ready, global scope). Requires the `applications.commands` OAuth scope.

## Voice

- `<mode home>/LEXICON.md` (a sentence citing names and jargon, in the spoken language: Whisper often ignores a bare list) feeds speech recognition only, for the channel's mode: the Groq `prompt` and the GPT-Live instructions. `SOUL.md` is the persona, shared with the agent.
- Voice messages (flag `IsVoiceMessage` only, not audio attachments) → Groq Whisper (`stt.js`), echoed as `🎙️ <text>`. Text wins over voice; no `GROQ_API_KEY` → dropped.
- `/voice` in a voice channel's chat starts a GPT-Live call (`live.js`) on the **host** Codex ChatGPT login. Undocumented wire, expect breakage. The CLI only refreshes that token when it runs, so an expired one is first refreshed through `codex app-server` (`account/read`, no quota). Audio uses RTP Opus both ways; offering `oai-events` enables the remote track. Input silence starts before waiting for the first remote packet. The sideband carries control events; its duplicate PCM audio is ignored. Output passes original 20 ms Opus packets to Discord through a bounded jitter buffer (`voice.js`), with 400 ms initial reserve per burst. Decoded pauses can gain up to 200 ms to refill that reserve; inserted silence is logged separately. A persistent decoder measures activity in sequence order, including during idle and barge-in; 400 ms of decoded silence ends the burst. Missing frames get 20 ms silence. `live.js` supplies binary NTP fractions for werift sender reports and absolute send times. Burst logs report missing playback, packet loss and added pause time.
- The call has no tools: every delegation goes through `executePrompt` (session model, channel FIFO, `voice: true` prompt flag). GPT-Live delegates mid-sentence, so delegations are batched per call: held until the user's turn ends, merged into until the batch starts (`voice.js::handleDelegation`). GPT-Live also re-sends started requests on its own: until the next user turn, a delegation repeating an earlier one word for word is dropped. A user turn begun during pending voice work, or the first one after a result, goes through the same FIFO from its completed transcript if GPT-Live did not delegate it. The agent can silently dismiss small talk (`VOICE_NO_ACTION`), even in an explicit delegation, which then gets a short spoken result. A late hand-off for a recovered turn is deduplicated. A result arriving while a later explicit delegation is pending is flagged as possibly outdated. A batch also carries the turns spoken since the previous one, as a delegation holds only the user's speech up to the hand-off, often a fragment. The session is the voice channel's `channelId`, shared with its chat. Each join resets it (skipped while a task runs there), so voice-created jobs must be isolated; agent switches are locked while the call is active.
- `/autojoin` is a per-channel allowlist persisted in `sessions.json`, on purpose: the bot must never join calls with other people by default. A failed autojoin is posted to the channel's chat.

## Uploads, progress, sessions

- Uploads go to `<home>/.claudiscord/files/` per mode (chowned in the sandbox). The saved paths prefix the prompt; an upload-only message gets a bot-written prompt listing them.
- Outbound files: `[[attach: /absolute/path]]` lines in a final answer are stripped and their files posted in the same message as the end of the text (`attachments.js`, called in `executePrompt`, so prompts, jobs and voice all get them). End of turn only, so the system prompt has agents move a temporary file to the uploads directory before attaching it. Sandbox files are read through `docker exec` as the container user: a planted symlink resolves inside the container, never to a host file. A file that cannot be read or sent leaves a notice. Discord's size limit varies per server, so it is not hardcoded; `ATTACH_MAX_BYTES` only caps an answer's total as a memory guard.
- Progress relay: each agent maps stream lines to `{ icon, summary, detail }`, `discord.js` renders one edited message. Only the answer may notify: this line, the 📨, 🎙️ and 📎 echoes of a text channel, and every message of an answer after the first are sent `SILENT`. Updates are fire-and-forget and must never disturb the run. Jobs pass no `onProgress`; voice relays it to the chat (no typing indicator) and as silent context to the call.
- `sessions.json` entries: `mode, agent, model, sessionId, forkFrom, context, lastName, depotPath, diffGistId, autojoin`. Claude stores `context` as `{ used, limit? }` from the last request and its local context summary (after `/compact`, the summary alone). For Codex, `/status` reads the session rollout and configured limits on demand. `depotPath` is cleared by a mode switch. Agent-less legacy entries load as Claude. Startup purge only removes channels on Discord error 10003.
