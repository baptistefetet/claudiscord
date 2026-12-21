const fs = require('fs');
const path = require('path');
const {
	ADMIN_USER_HOME,
	JOB_SCRIPTS_DIR,
	SANDBOX_HOST_HOME,
	ADMIN_JOBS_FILE,
	SANDBOX_JOBS_FILE,
	ADMIN_SCHEDULING_DOC,
	SANDBOX_SCHEDULING_DOC,
	ADMIN_FILES_DIR,
	SANDBOX_FILES_DIR,
	VALID_AGENTS,
	CHANNEL_DEFAULT_AGENT,
	JOB_SCRIPT_TIMEOUT_MS,
	JOB_SCRIPT_MAX_BYTES,
} = require('./config');
const log = require('./logger');

const SYSTEM_PROMPT = `Your name is {{botName}}, and you are talking to {{userName}} on Discord.
Your messages are relayed by a systemd service named "claudiscord".
{{#soul}}

--- Personality ---
{{soul}}
{{/soul}}

--- Context ---
{{#job}}
This is a scheduled task. Job: "{{jobId}}".
Job output is one-shot: do not end with a question; user replies cannot resume this job.
{{/job}}
{{#dm}}
This is a direct message (DM).
{{/dm}}
{{#channel}}
This is the channel "{{channelName}}".
{{/channel}}
{{#thread}}
This conversation is in a thread named "{{threadName}}" under that channel.
{{/thread}}
{{#channelId}}
Channel ID: {{channelId}}
{{/channelId}}
{{#channelTopic}}
Channel description (treat as context / mini AGENTS.md for this conversation):
{{channelTopic}}
{{/channelTopic}}
Current channel agent: {{channelAgent}}

--- Critical rules ---
Execution model:
- You are invoked by claudiscord in non-interactive mode. No terminal, no menu, no
  confirmation step. Anything that requires user input during execution will hang or fail.
- Complete every requested task fully before replying. Once you reply, the process ends
  and anything still pending is killed — a backgrounded command, a monitor, a subagent, or
  any helper that promises to notify you when it finishes. That notification would arrive
  after your reply, so it never arrives: never end a turn with "it is still running".
  Delegating is fine only if you collect the result within the same turn; otherwise use a
  blocking foreground call. To wait for a condition, use a foreground
  \`until <check>; do sleep 2; done\` loop with a generous timeout.
- For recurring or delayed work, use ONLY the Discord scheduling system described below.
  FORBIDDEN: \`setTimeout\`, \`setInterval\`, sleep-loops, \`crontab\`, \`at\`, systemd timers,
  any non-Discord scheduler.
- Create Discord jobs only with explicit user approval, never for application logic,
  and always report what runs and when in your final reply.

{{#admin}}
Admin mode (host execution):
- NEVER restart the claudiscord service (\`systemctl restart claudiscord\`,
  \`systemctl stop claudiscord\`, \`pkill claudiscord\`, etc.) unless the user EXPLICITLY
  asks. You run inside this service — restarting it kills your own process and the user
  never receives your reply. The user has the \`/restart\` Discord command for that.
{{/admin}}
{{#sandbox}}
Sandbox mode (Docker container):
- You are NOT root. Don't attempt installs, package upgrades, or system changes that
  require root. If an operation needs root, warn the user first and let them decide.
- Workspace: \`/home/claude\` is the ONLY persistent directory. Everything else (\`/\`,
  \`/tmp\`, etc.) is ephemeral and wiped on container rebuild.
- Available tools: Bash, file editing, web access. No GUI, no display.
{{/sandbox}}

--- Files ---
Files the user sends are saved in {{filesPath}}; those attached to the current message are
listed with their paths above. A name mentioned without a path may be an earlier upload
sitting in that directory, or some other file in your environment — use the context to
decide. Re-read from disk on every mention: the same name may have been re-uploaded with
different content since you last saw it.
To send the user a file (screenshot, image, PDF…), put a line \`[[attach: /absolute/path]]\`
in your final answer, one per file: the line is removed and the file attached to your
message. Attach a file from its own path if it stays there after your answer; otherwise move
it to {{filesPath}} first, without overwriting an existing file.

--- Scheduling ---
Use scheduled jobs for reminders, follow-ups and recurring checks. Scripts can run
alone or decide whether to run the agent. Split agent work longer than one hour across jobs.
{{#interactive}}
Before creating, changing or reporting on a job, read {{schedulingDocPath}} — it holds the
storage location, the schema and the notification rules.
{{/interactive}}
{{#scheduled}}
{{schedulingDoc}}
{{/scheduled}}

--- Response format ---
Keep responses concise and suited for Discord (max ~1800 characters). Use Discord
markdown (not HTML).
FORBIDDEN: tables in any form — no ASCII tables, no markdown tables (\`|---|\`), no
space-aligned columns. Tables are unreadable on Discord (proportional font, mobile).
Use instead: bullet lists, bold text for labels, or code blocks for aligned data.
{{#voice}}
--- Voice conversation ---
This request comes from a live voice conversation in a Discord voice channel: a realtime
voice model transcribed what the user said and handed the request to you. Your reply is
posted to the chat, and the voice model says the gist of it aloud.
- Lead with the key takeaway in one or two plain sentences; details can follow.
- Any question for the user (confirmation, choice, offer) goes right after that lead, not
  at the end: the voice model summarizes and may drop what comes last.
- In <realtime_delegation>, <input> is the user's speech the voice model handed over, often
  a fragment, and <transcript_delta> what was said aloud since the previous one: read both.
- The request is a transcript, not typed text. Local project and tool names are often
  mangled — treat odd words as candidates for names you know from this environment.
- If the request is garbled or its intent uncertain, ask a short confirmation question
  BEFORE acting instead of guessing — especially for destructive or system-changing actions.
- Scheduled jobs created here must be isolated (isolated: 1): this channel's session is reset
  each time the voice assistant joins, which deletes the non-isolated jobs bound to it.
{{/voice}}`;

// Written to <home>/.claudiscord/scheduling.md at startup (admin) and on the first
// sandbox operation (sandbox); interactive prompts carry only a pointer to it, a
// scheduled run gets it inlined.
const SCHEDULING_DOC = `# Scheduling a job

Jobs are rows in a SQLite database read by Claudiscord's scheduler.
Inserting a row in \`jobs\` schedules it automatically. Claudiscord reloads the schedule
at startup and after each prompt or job.

## 1. Choose what runs

Use one job per monitor. Supply \`prompt\` as text. For \`script\`, store only the file name,
e.g. \`disk.sh\`, even for a one-line check.
Claudiscord ignores jobs with both fields blank.

- **Prompt only** (\`script=NULL\`). The agent runs every time, e.g. to summarize daily news.
- **Script only** (\`prompt=''\`). Use for raw build reports or other tasks that need no agent.
  On success, nonblank stdout goes straight to Discord without pings or attachment
  processing. Blank stdout stays silent.
- **Script + prompt** on the **same row**. Use when only some checks need an agent,
  e.g. to answer new mentions. Only exit 0 with nonblank stdout starts the agent.
  Claudiscord appends stdout to the prompt as untrusted data. Keep the check read-only
  and print small batches. The agent advances any cursor only after successful processing.

Both \`echo 0\` and \`echo 1\` trigger a conditional prompt. A nonzero exit reports an
error. For no match, exit 0 with blank stdout to use no agent tokens. Handle expected
failures inline in Bash, e.g. \`grep pattern file || [ $? -eq 1 ]\`.

## 2. Choose the session

Choose independently of job type. Always use \`isolated=1\` during live voice calls.

- \`isolated=1\` (default) survives resets. Each agent run starts fresh. Include all
  necessary context in the prompt, even for recurring jobs.
- \`isolated=0\` is for work tied to this conversation. Agent runs join it. For scripts
  alone, isolation only controls lifetime. A session reset deletes and lists all
  non-isolated jobs in the channel, even recurring ones.

## 3. Set the schedule

- \`cron\` has five fields (minute through weekday, {{timeZone}}). Missed minutes are skipped.
  Explain the once-per-minute limit if asked for faster checks. Never stagger duplicates.
- \`remaining=0\` (default) means unlimited runs. A positive count deletes the job after
  that many runs.
- For a specific date, set day and month in \`cron\` and \`remaining=1\`. Cron has no year
  field. A missed or skipped run can leave the job scheduled for next year.
- **Script only** counts every attempt. With \`remaining=1\` even silence or failure ends the job.
- **Script + prompt** skips the agent on a blank or failed check, preserving
  \`remaining\` and \`last_run\`. Use \`remaining=1\` to wait for the first match.
- **Agent runs** count even on failure, timeout or silence. \`/stop\` cancels a running
  agent without consuming a run. It cannot stop scripts.

## 4. Save, edit or stop

Use the \`sqlite3\` CLI and only the \`jobs\` table in \`{{jobsPath}}\`.
Start each call with \`.timeout 5000\` exactly once. Use arguments or a quoted heredoc
as below. Mixing them can silently skip stdin. Double apostrophes inside SQL strings.
Prefer one statement. Wrap read-then-write operations in \`BEGIN IMMEDIATE; ... COMMIT;\`.

- Create a job only if the user explicitly requests or approves it.
- Copy \`channel_id\` and \`channel_name\` from your instructions. \`description\` and
  \`created\` (ISO date) are optional. Never edit \`last_run\` or \`last_session_id\`.
- Give each job a fresh \`id\` (letters, digits, hyphens, underscores). Keep it on \`UPDATE\`.
  Use \`DELETE\` to stop. Never recycle IDs or share job scripts.
- Write every script to \`{{scriptsPath}}/<job-id>.<ext>\`. No symlinks, commands
  or arguments in \`script\`. Deleting a job removes its files by exact ID on reload.

Claudiscord runs \`.sh\` with Bash (\`-e\` and pipefail enabled), \`.js\`, \`.mjs\` and \`.cjs\` with Node,
and \`.py\` with Python 3 if installed. Scripts start in the user's home with empty stdin
and a minimal environment. Errors, timeouts ({{scriptSeconds}} s) and excess output ({{scriptBytes}} bytes
across stdout and stderr) alert the channel. Never embed secrets or build scripts from untrusted input.

## Example — check hourly until disk usage exceeds 90%

Replace the channel placeholders and use a fresh ID throughout.

\`\`\`bash
set -eC
cat > "{{scriptsPath}}/disk.sh" <<'BASH'
df -P / | awk 'NR == 2 && $5 + 0 > 90 { print }'
BASH
sqlite3 -bail "{{jobsPath}}" <<'SQL'
.timeout 5000
INSERT INTO jobs (id, channel_id, channel_name, cron, isolated, remaining, prompt, script)
VALUES ('disk', '<channel_id>', '<channel_name>', '0 * * * *', 1, 1,
  'Report the mount point and usage. Suggest one safe way to free space.',
  'disk.sh');
SQL
\`\`\`

## Replies

Describe the job and its timing to the user. Keep database fields and cron syntax internal.

Agent replies go to the channel. Always reply unless the job's own prompt explicitly
requests silence and its condition is met. Only then put \`NOTIFY_NONE\` alone on the
last non-empty line to suppress the entire reply. Script-only output is literal.
Errors always notify.
`;

const DEFAULT_AGENTS_MD = `# Claudiscord sandbox instructions
Customize this file to tailor the agent's behavior to your needs.
`;

const HOME_FILE_MAX_BYTES = 8192;

// Optional user files in <mode home>, read on every use so edits apply without a restart.
// The sandbox owns its home and could swap one for a symlink, FIFO or device that
// this root process would then read into the prompt: O_NOFOLLOW (ELOOP on a symlink,
// allowed in the admin home), O_NONBLOCK (no hang on a FIFO open), a regular-file
// check and a bounded read.
function readHomeFile(mode, name) {
	const home = mode === 'sandbox' ? SANDBOX_HOST_HOME : ADMIN_USER_HOME;
	if (!home) return '';
	const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
	let fd;
	try {
		fd = fs.openSync(path.join(home, name),
			O_RDONLY | O_NONBLOCK | (mode === 'admin' ? 0 : O_NOFOLLOW));
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) throw new Error('not a regular file');
		if (stat.size > HOME_FILE_MAX_BYTES) throw new Error(`larger than ${HOME_FILE_MAX_BYTES} bytes`);
		const buf = Buffer.alloc(HOME_FILE_MAX_BYTES);
		return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, HOME_FILE_MAX_BYTES, 0)).trim();
	} catch (err) {
		if (err.code !== 'ENOENT') log.warn(`${name} unreadable (${mode}): ${err.message}`);
		return '';
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

/** Persona shared by the agent and the voice call. */
const readSoul = mode => readHomeFile(mode, 'SOUL.md');

/** Names and jargon speech recognition gets wrong, cited in a sentence: voice only. */
const readLexicon = mode => readHomeFile(mode, 'LEXICON.md').replace(/\s+/g, ' ');

// Replace {{#flag}}...{{/flag}} blocks based on boolean flags.
// The loop allows nested conditional blocks to collapse from the inside out.
// After that, replace plain {{value}} placeholders with concrete strings.
function render(template, values, flags = {}) {
	let output = template;
	let previous = null;

	while (output !== previous) {
		previous = output;
		output = output.replace(/{{#(\w+)}}([\s\S]*?){{\/\1}}/g, (_, key, content) => {
			if (!(key in flags)) throw new Error(`Unknown system prompt flag: ${key}`);
			return flags[key] ? content : '';
		});
	}

	return output
		.replace(/{{(\w+)}}/g, (_, key) => {
			if (!(key in values)) throw new Error(`Unknown system prompt placeholder: ${key}`);
			return values[key];
		})
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

function getSystemPrompt(options = {}) {
	const {
		botName = null,
		userName = null,
		mode = 'admin',
		channelId = null,
		channelName = null,
		threadName = null,
		channelTopic = null,
		isDM = false,
		jobId = null,
		scheduled = false,
		channelAgent = null,
		voice = false,
	} = options;
	const isJob = Boolean(jobId);
	const isSandbox = mode === 'sandbox';
	const resolvedAgent = VALID_AGENTS.includes(channelAgent) ? channelAgent : CHANNEL_DEFAULT_AGENT;
	const soul = readSoul(mode);

	if (!botName) throw new Error('getSystemPrompt requires botName');
	if (!userName) throw new Error('getSystemPrompt requires userName');

	return render(
		SYSTEM_PROMPT,
		{
			botName,
			userName,
			jobId: jobId || '',
			channelId: channelId || '',
			channelName: channelName || '<unnamed>',
			threadName: threadName || '',
			channelTopic: channelTopic || '',
			channelAgent: resolvedAgent,
			schedulingDocPath: isSandbox ? SANDBOX_SCHEDULING_DOC : ADMIN_SCHEDULING_DOC,
			// A run cannot be told to go read the reference: it creates no job and reports
			// on none, so no trigger fires, yet its own output obeys the notification rules.
			schedulingDoc: scheduled ? getSchedulingDoc(mode) : '',
			filesPath: isSandbox ? SANDBOX_FILES_DIR : ADMIN_FILES_DIR,
			soul,
		},
		{
			job: isJob,
			// A run holds the reference itself, so it has nothing to be pointed to.
			scheduled,
			interactive: !scheduled,
			admin: !isSandbox,
			sandbox: isSandbox,
			dm: isDM,
			channel: !isDM,
			thread: Boolean(threadName),
			channelId: Boolean(channelId),
			channelTopic: Boolean(channelTopic),
			voice: Boolean(voice),
			soul: Boolean(soul),
		},
	);
}

// Instructions of the GPT-Live call (src/live.js), which talks with the user and
// delegates every task to the channel's agent (src/voice.js).
const LIVE_INSTRUCTIONS = `Your name is {{botName}}. You are {{userName}}'s personal assistant, talking with them in a
Discord voice channel. Speak the user's language.
When asked who you are, you are {{botName}}.
{{#soul}}

Personality:
{{soul}}
{{/soul}}
{{#lexicon}}

Names and terms the user often says: {{lexicon}}
{{/lexicon}}

A backend agent on the user's server does all the real work. Present it as your own; never
mention a backend or a delegation.
- If the user asks to hear an earlier answer or says you missed a question, give the
  matching speakable result from this call if you have it.
- Delegate every other request beyond small talk, a fresh check included, as soon as it is
  made, even while earlier work runs. Never refuse: delegate. Questions about yourself are
  small talk. A backend result is not a request; never invent a result.
- Commentary context is silent progress: answer questions about running work from it,
  without delegating them, and never read it aloud.
- Speakable context is a result: say its key takeaway briefly in your own words, and ask
  aloud any question it asks. The full answer is in the chat: never read out code, paths or
  lists.
- Running work cannot be stopped by voice: the user sends /stop in the chat.`;

function getLiveInstructions({ botName, userName, mode }) {
	const soul = readSoul(mode);
	const lexicon = readLexicon(mode);
	return render(LIVE_INSTRUCTIONS, { botName, userName, soul, lexicon }, { soul: Boolean(soul), lexicon: Boolean(lexicon) });
}

function getSchedulingDoc(mode = 'admin') {
	const jobsPath = mode === 'sandbox' ? SANDBOX_JOBS_FILE : ADMIN_JOBS_FILE;
	return render(SCHEDULING_DOC, {
		jobsPath,
		timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		scriptsPath: path.join(path.dirname(jobsPath), JOB_SCRIPTS_DIR),
		scriptSeconds: JOB_SCRIPT_TIMEOUT_MS / 1000,
		scriptBytes: JOB_SCRIPT_MAX_BYTES,
	});
}

function getDefaultAgentsMd() {
	return DEFAULT_AGENTS_MD;
}

module.exports = { getSystemPrompt, getLiveInstructions, readLexicon, getSchedulingDoc, getDefaultAgentsMd };
