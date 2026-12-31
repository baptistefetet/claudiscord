# Claudiscord

A single-user Discord bot that drives [Claude Code](https://docs.anthropic.com/en/docs/claude-code) and the [Codex CLI](https://developers.openai.com/codex/cli) from any Discord client, in DMs or guild channels, on a VPS or a Raspberry Pi.

- **Two agents, one interface.** `/claude` and `/codex` switch the agent answering in a channel; commands, jobs, uploads and voice work the same with both.
- **Two environments.** An `admin` channel runs the agent on the host with the service's rights. A `sandbox` channel runs it in a Docker container with its own credentials, skills and `AGENTS.md`.

## Features

- **One conversation per channel**: each channel, DM or thread has its own session, mode and agent. The channel topic is injected as standing context. Prompts are queued per channel, and different channels run in parallel.
- **Live progress** of the running prompt, which can be stopped without losing the conversation.
- **Model selection** with `/model` for each conversation. Codex defaults to `astra` (`gpt-6.3-astra`) and also supports `sol` (`gpt-6.2-sol`). Claude defaults to `opus` and also supports `sonnet`. Reasoning effort is `xhigh`.
- **Scheduled jobs.** Ask “Check disk usage every morning and alert me only if it exceeds 90%.” Alerts go to the channel where you asked. Checks can run as often as once a minute.
- **Repository diff**: each channel can point at a git repository, whose uncommitted changes are published on demand as a secret gist.
- **Voice**: voice messages are transcribed (Groq Whisper). In voice channels, a realtime voice assistant (GPT-Live, on your ChatGPT subscription) holds the conversation and hands tasks to the channel's agent.
- **Files both ways**: files dropped in a channel are saved to disk and handed to the agent, with or without a message; the agent can attach files (screenshots, PDFs…) to its answers.
- **Single user**: only `AUTHORIZED_USER_ID` gets answers. Docker is optional; without it only admin mode is available.

> **Linux only** (systemd, GNU coreutils, Linux UID/GID mapping).

## Prerequisites

- Linux host, Node.js 22.12+
- A Discord bot ([Developer Portal](https://discord.com/developers/applications)):
  - **Bot** page: enable **Message Content Intent**
  - Invite link: scopes `bot` **and** `applications.commands`, permissions **View Channels**, **Send Messages**, **Read Message History** (+ **Connect**, **Speak** for voice)
- At least one agent CLI installed and authenticated on the host (the sandbox reuses the host binaries):
  - Claude Code: `curl -fsSL https://claude.ai/install.sh | bash`
  - Codex: `curl -fsSL https://chatgpt.com/codex/install.sh | sh` (the sandbox needs this installer layout; npm/brew installs work on the host only)
- Optional: Docker, for sandbox mode

## Installation

```bash
git clone https://github.com/baptistefetet/claudiscord.git
cd claudiscord
npm install
cp .env.example .env    # fill in at least DISCORD_TOKEN and AUTHORIZED_USER_ID
bash scripts/rebuild-sandbox.sh   # sandbox mode only
```

`rebuild-sandbox.sh` creates `SANDBOX_HOME` if needed and builds the image with a container user matching the directory's owner. Rerun it after replacing an agent binary, or when `/version` reports a sandbox mismatch.

On ARM64 with GCC ≥ 14, if `@discordjs/opus` fails to build: `CFLAGS="-Wno-error=implicit-function-declaration" npm install`.

## Systemd service

`/etc/systemd/system/claudiscord.service` (adjust the path; drop `Requires=docker.service` without sandbox mode):

```ini
[Unit]
Description=Claudiscord - Claude Code Discord relay and scheduler
After=network.target docker.service
Requires=docker.service

[Service]
Type=simple
User=root
WorkingDirectory=/path/to/claudiscord
ExecStart=/usr/bin/node src/index.js
Restart=on-failure
RestartSec=10
Environment=NODE_ENV=production
ExecStopPost=-/usr/bin/docker exec claudiscord-sandbox bash -c 'for p in /proc/[0-9]*; do grep -qz CLAUDISCORD_RUN= "$${p}/environ" 2>/dev/null && kill -KILL "$${p#/proc/}" 2>/dev/null; done; true'

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now claudiscord
journalctl -u claudiscord -f    # expect "Connected as YourBot#1234"
```

`User=` is the account the admin agent runs as; state goes to its `~/.claudiscord/`. A non-root user needs the agents installed for it, and **passwordless** sudo for administration and `/restart` (agents run without a terminal). Docker group membership is root-equivalent.

## Usage

New channels start in admin mode with Claude (Codex if Claude is absent). Authenticate each environment separately: pick the mode and agent, then `/login`.

| Command | Description |
|---------|-------------|
| `/new` | New conversation with the agent's default model |
| `/model <name>` | Switch models without clearing the conversation. Use `astra` or `sol` for Codex, `opus` or `sonnet` for Claude |
| `/fork <name> <message>` | New thread continuing a copy of this channel's conversation |
| `/btw <question>` | Side question answered in reply, from a throwaway copy of this channel's conversation |
| `/compact` | Summarize this channel's conversation to shrink its context, best done before a long pause |
| `/stop` | Stop the running prompt (queued ones start next) |
| `/status` | Mode, agent, selected model, conversation size in tokens and percentage of the last known context window, runtime status |
| `/usage` | Claude and Codex account usage |
| `/version` | Agent CLI versions (warns on a stale sandbox mount) |
| `/skills` | Skills of both agents in both environments |
| `/login` | Log in the current agent in the current mode |
| `/jobs` | List scheduled jobs in both admin and sandbox modes |
| `/clean` | Delete received files in both environments |
| `/git` | Set or change this channel's git repository |
| `/diff` | Uncommitted changes of that repository as a secret gist (needs `GITHUB_TOKEN`) |
| `/admin` / `/sandbox` | Switch mode (resets the session) |
| `/claude` / `/codex` | Switch agent (resets the session) |
| `/voice` | Voice channels: toggle the voice assistant |
| `/autojoin` | Voice channels: join automatically when you connect |
| `/upgrade` | Sandbox: update container packages |
| `/restart` | Admin: restart the service |
| `!<command>` | Shell command on the host or in the container |

**Changing models.** Run `/model sol` or another supported name while the channel is idle. The choice survives restarts and carries over to `/fork`. New conversations, including after a mode or agent switch, use the default model. Joining a voice call also starts a new conversation unless the channel is busy.

**Managing jobs.** Scheduled agent runs always use `sol` or `sonnet`, even in a shared conversation. They have no time limit. Use `/stop` to interrupt one. Job scripts have a separate 15-second limit.

To change or cancel a job, ask in the mode where you created it. Try “Move the disk check to 8 AM” or “Cancel the disk check.”

When you reset a conversation with `/new` or switch agents or modes, Claudiscord cancels the jobs tied to that conversation and tells you which ones. Independent jobs, including those created during a live voice call, keep running.

**Voice assistant** needs the host Codex ChatGPT login (`/codex` + `/login` in an admin channel). It relies on an undocumented endpoint that may break.

## Configuration (`.env`)

| Variable | Description |
|----------|-------------|
| `AUTHORIZED_USER_ID` | **Required.** Your Discord user ID |
| `DISCORD_TOKEN` | **Required.** Bot token |
| `CLAUDE_BIN` / `CODEX_BIN` | Agent paths (default `~/.local/bin/claude`, `~/.local/bin/codex`) |
| `SANDBOX_HOME` | Host dir mounted as `/home/claude`; enables sandbox mode |
| `GROQ_API_KEY` | Voice message transcription |
| `STT_MODEL` / `STT_LANGUAGE` | Whisper model / language (default `whisper-large-v3`, `fr`) |
| `GPT_LIVE_MODEL` | Requested voice model (default `gpt-live-1.1-codex`). ChatGPT may ignore this setting. |
| `GPT_LIVE_VOICE` | Voice assistant voice (default `cove`) |
| `GITHUB_TOKEN` | PAT with `gist` scope, required by `/diff` |

## License

MIT
