const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const {
	CLAUDE_BIN,
	CLAUDE_AVAILABLE,
	ADMIN_USER_HOME,
	SANDBOX_HOST_HOME,
	CONTAINER_NAME,
	SANDBOX_USER_HOME,
	REASONING_EFFORT,
} = require('./config');
const { isClaudeAvailableInContainer } = require('./container');
const { spawnCollect, probeVersion } = require('./spawn');
const log = require('./logger');

if (!CLAUDE_AVAILABLE) log.warn('Claude Code not detected — Claude agent disabled');

// Claude-only; Codex governs its tools via --yolo. `claude -p` already drops the
// interactive tools, so DISALLOWED_TOOLS only lists what would conflict with
// claudiscord. Skills and plugins are trimmed through CLAUDE_SETTINGS below.
const ALLOWED_TOOLS = 'Bash(*) Read Write Edit Glob Grep WebSearch WebFetch Agent';

// Native scheduling + remote session control — claudiscord owns the job and
// session lifecycle itself.
const ORCHESTRATION_TOOLS = ['CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'RemoteTrigger'];
// Features with no place in a headless Discord relay: agent listing and
// messaging, push notifications, background monitors (their events land after
// the reply), git worktree switching, Jupyter notebook editing, findings
// rendered by a host UI instead of the answer, claude.ai/design sync, and the
// statusline subagent (it edits the ~/.claude/settings.json shared with the
// admin's interactive sessions).
const UNSUPPORTED_TOOLS = [
	'ListAgents', 'SendMessage', 'PushNotification', 'Monitor', 'EnterWorktree', 'ExitWorktree',
	'NotebookEdit', 'ReportFindings', 'DesignSync', 'Agent(statusline-setup)',
];

const DISALLOWED_TOOLS = [
	...ORCHESTRATION_TOOLS,
	...UNSUPPORTED_TOOLS,
].join(' ');

// Passed via --settings (not ~/.claude/settings.json, which is shared with the
// admin's own interactive sessions): scoped to claudiscord's own `claude -p`
// invocations, and in that scope the sync opt-out only hides synced items (nothing
// is moved to the trash). Drops what needs a UI, a desktop app or claude.ai:
//   - bundled skills (new ones covered automatically);
//   - plugins synced from the claude.ai account (pdf-viewer: an interactive viewer);
//   - claude.ai connectors (Claude Docs: documents only viewable on claude.ai),
//     with the synced skills that drive them;
//   - synced or built-in skills driving a browser, a desktop or Claude's own UI.
// Installed plugins, user MCP servers and .claude/skills/ ones are unaffected.
const CLAUDE_SETTINGS = JSON.stringify({
	disableBundledSkills: true,
	syncClaudeAiPlugins: false,
	disableClaudeAiConnectors: true,
	skillOverrides: Object.fromEntries([
		'anthropic-skills:docs',
		'anthropic-skills:google-workspace',
		'anthropic-skills:built-in-browser',
		'anthropic-skills:chrome-browser',
		'anthropic-skills:computer-use',
		'plugin-authoring',
	].map(name => [name, 'off'])),
});

// OAuth account usage (5h window + weekly), same endpoint Claude Code's /usage hits.
const OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

// systemd's inherited PATH usually omits ~/.local/bin, where `claude` itself
// lives. Without this, Bash tool calls like `claude --version` fail with
// "command not found" inside the agent.
const CLAUDE_BIN_DIR = path.dirname(CLAUDE_BIN);
const ADMIN_ENV = {
	...process.env,
	PATH: `${CLAUDE_BIN_DIR}:${process.env.PATH || ''}`,
};
const CLAUDE_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const CLAUDE_LOGIN_URL_TIMEOUT_MS = 15 * 1000;
// Older CLIs print claude.com/cai/oauth/authorize, 2.1.332+ claude.ai/oauth/authorize.
const CLAUDE_LOGIN_URL_RE = /https:\/\/claude\.(?:ai|com)\/(?:cai\/)?oauth\/authorize\?\S+/;

function extractClaudeLoginUrl(output) {
	const match = output.match(CLAUDE_LOGIN_URL_RE);
	return match ? match[0] : null;
}

function buildClaudeLoginFlow(mode, child) {
	const target = mode === 'sandbox' ? 'sandbox' : 'host';
	const label = `Claude ${target}`;
	return {
		agent: 'claude',
		mode,
		label,
		child,
		timeoutMs: CLAUDE_LOGIN_TIMEOUT_MS,
		urlTimeoutMs: CLAUDE_LOGIN_URL_TIMEOUT_MS,
		awaitsDiscordInput: true,
		extractUrl: extractClaudeLoginUrl,
		formatUrlMessage: (url) => [
			`Claude login started for **${target}**.`,
			'Open this link in a browser:',
			`<${url}>`,
			'After signing in, Claude will show a code. Send only that code here.',
			'This login expires in 10 minutes. Use `/login cancel` to abort.',
		].join('\n'),
		pendingHint: 'Open the link above, then send only the code from Claude.',
		inputHint: 'Send only the code from Claude, or `/login cancel`.',
		inputReceivedMessage: 'Code received. Finishing Claude login...',
		cancelMessage: `${label} login cancelled.`,
		noUrlMessage: `${label} login did not produce a login URL. Check the service logs and try again.`,
		successMessage: `${label} login completed.`,
		cleanup: mode === 'sandbox'
			? () => {
				execFileSync('docker', [
					'exec',
					CONTAINER_NAME,
					'sh',
					'-c',
					'pkill -f "[c]laude auth login --claudeai" || true',
				], { stdio: 'ignore', timeout: 5000 });
			}
			: null,
		formatFailureMessage: ({ killed, urlSent, inputSubmitted }) => {
			if (killed) return `${label} login expired or was cancelled. Run \`/login\` to start again.`;
			const hint = urlSent && !inputSubmitted
				? 'No code was submitted.'
				: 'Claude rejected the submitted code or the login flow failed.';
			return `${hint} Run \`/login\` to try again.`;
		},
	};
}

function startClaudeLogin(mode) {
	let child;
	if (mode === 'sandbox') {
		if (!isClaudeAvailableInContainer()) {
			throw Object.assign(new Error('CLAUDE_NOT_AVAILABLE'), { code: 'CLAUDE_NOT_AVAILABLE' });
		}
		child = spawn('docker', [
			'exec',
			'-i',
			'-w', SANDBOX_USER_HOME,
			CONTAINER_NAME,
			'claude',
			'auth',
			'login',
			'--claudeai',
		], {
			stdio: ['pipe', 'pipe', 'pipe'],
		});
	} else if (mode === 'admin') {
		if (!CLAUDE_AVAILABLE) {
			throw Object.assign(new Error('CLAUDE_NOT_AVAILABLE'), { code: 'CLAUDE_NOT_AVAILABLE' });
		}
		child = spawn(CLAUDE_BIN, ['auth', 'login', '--claudeai'], {
			cwd: ADMIN_USER_HOME,
			env: ADMIN_ENV,
			stdio: ['pipe', 'pipe', 'pipe'],
		});
	} else {
		throw new Error(`Unknown execution mode: ${mode}`);
	}
	return buildClaudeLoginFlow(mode, child);
}

/**
 * Build Claude CLI arguments from options.
 * Extra args (e.g. --dangerously-skip-permissions) can be prepended via extraArgs.
 *
 * Session attach strategy:
 *   - sessionId  -> `--resume <uuid>`, plus `--fork-session` to resume a copy.
 *   - !sessionId -> no flag; Claude allocates an ID and emits it in JSON output.
 * `ephemeral` writes no transcript at all (a /btw aside is never resumed).
 */
function buildClaudeArgs(options = {}) {
	const {
		sessionId = null,
		fork = false,
		ephemeral = false,
		systemPrompt = null,
		model = null,
		extraArgs = [],
	} = options;

	const args = ['-p', ...extraArgs];

	if (sessionId) {
		args.push('--resume', sessionId);
		if (fork) args.push('--fork-session');
	}
	if (ephemeral) args.push('--no-session-persistence');
	if (systemPrompt) {
		args.push('--system-prompt', systemPrompt);
	}

	args.push('--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose');
	args.push('--allowedTools', ALLOWED_TOOLS);
	args.push('--disallowedTools', DISALLOWED_TOOLS);
	args.push('--settings', CLAUDE_SETTINGS);
	if (model) args.push('--model', model);
	args.push('--effort', REASONING_EFFORT);

	return args;
}

// Split a stream-json stdout into its per-line JSON events. This is the single
// JSON.parse pass; every extractor below operates on the resulting array.
function parseStreamJsonEvents(stdout) {
	const events = [];
	for (const line of (stdout || '').split('\n')) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			// Keep only objects: a bare JSON primitive (e.g. `null`) parses
			// without throwing but would break the extractors' property access.
			const event = JSON.parse(trimmed);
			if (event && typeof event === 'object') events.push(event);
		} catch (_) {}
	}
	return events;
}

// First session_id seen in the event stream, or null.
function sessionIdFromEvents(events) {
	for (const e of events) {
		if (typeof e.session_id === 'string' && e.session_id) return e.session_id;
	}
	return null;
}

// Last `result` event in the stream, or null.
function lastResultEvent(events) {
	for (let i = events.length - 1; i >= 0; i--) {
		if (events[i].type === 'result') return events[i];
	}
	return null;
}

// On a failed run the text lives near the START of the result event's JSON, so a
// naive stdout.slice(-500) returns the metadata tail instead. Null when nothing
// usable is found — the caller falls back to stderr/exit code.
function errorTextFromResultEvent(resultEvent) {
	if (!resultEvent) return null;
	return (typeof resultEvent.result === 'string' && resultEvent.result.trim())
		? resultEvent.result.trim()
		: (resultEvent.subtype || null);
}

// The last three segments name a file well enough; a full absolute path eats
// most of the line.
function shortPath(p) {
	const parts = String(p || '').split('/').filter(Boolean);
	return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : p;
}

function hostname(url) {
	try { return new URL(url).hostname; } catch { return url; }
}

// Icon, what each tool is doing in words (a string or a function of the
// input), and which of its inputs identifies the target. A raw
// `Grep: startProgress` says nothing to someone who does not know the tool names.
const TOOL_ACTIVITY = {
	// The model states each command's purpose in `description`: more telling
	// than the command itself, which stays as the detail.
	Bash: ['💻', i => i.description || 'Running a command', i => i.command],
	Read: ['📖', 'Reading a file', i => shortPath(i.file_path)],
	Write: ['✏️', 'Writing a file', i => shortPath(i.file_path)],
	Edit: ['✏️', 'Editing a file', i => shortPath(i.file_path)],
	Glob: ['🔍', i => i.path ? `Finding files in ${shortPath(i.path)}` : 'Finding files', i => i.pattern],
	Grep: ['🔍', i => i.path ? `Searching ${shortPath(i.path)}` : 'Searching files', i => i.pattern],
	WebSearch: ['🌐', 'Searching the web', i => i.query],
	WebFetch: ['🌐', 'Reading a web page', i => hostname(i.url)],
	Skill: ['🧩', 'Using a skill', i => i.skill],
	Agent: ['🤖', 'Running a subagent', i => i.description],
};

// Plumbing the reader gains nothing from (loading deferred tool schemas).
const HIDDEN_TOOLS = new Set(['ToolSearch']);

function toolActivity({ name, input }) {
	input ||= {};
	const [icon, summary, pick] = TOOL_ACTIVITY[name] || [];
	if (icon) return { icon, summary: typeof summary === 'function' ? summary(input) : summary, detail: pick(input) };
	// `mcp__<server>__<tool>`: the server says more than the prefix.
	const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) || [];
	return server ? { icon: '🔌', summary: `${server} · ${tool}` } : { icon: '🔧', summary: name };
}

/**
 * What a stream-json event is doing, as `{ icon, summary, detail? }`, or null
 * for the events with nothing to show. Assembling and shortening the line is
 * the display's job — how much fits is a Discord constraint, not an agent one.
 */
function claudeProgress(event) {
	if (event?.type !== 'assistant' || !Array.isArray(event.message?.content)) return null;
	// Narration wins over the tool call it sits next to: the agent's own sentence
	// says why, the tool only says what.
	let tool = null;
	for (const block of event.message.content) {
		if (block?.type === 'text' && block.text?.trim()) return { icon: '💬', summary: block.text };
		if (block?.type === 'tool_use' && !tool && !HIDDEN_TOOLS.has(block.name)) tool = block;
	}
	return tool ? toolActivity(tool) : null;
}

/**
 * Collect the user-visible final answer from the event stream.
 *
 * The `result` event only carries the final text block, so a naive read
 * loses intermediate text when the conversation interleaves text with
 * tool_use. But collecting *every* assistant text block goes too far the
 * other way: it pulls in the preamble Claude often narrates before tool
 * calls ("I'll check the logs…", "Let me look at this…"), frequently in
 * English even when the final answer is in the user's language, which
 * looks like leaked thinking on the Discord side.
 *
 * Heuristic: only text blocks emitted *after* the last tool boundary (the
 * last `tool_result` or `tool_use`) are part of the final answer. Anything
 * before is interstitial narration and is dropped. If no tool activity
 * exists in the stream (no tools were used), we collect everything — the
 * only assistant text IS the answer.
 *
 * Edge case: if the last assistant turn ends on `tool_use` (no closing
 * text), there is no text after the last tool boundary and this returns ''.
 * The caller falls back to `resultEvent.result`.
 */
function finalTextFromEvents(events) {
	// Walk back to the last tool boundary — the last event carrying a
	// tool_result (user) OR a tool_use (assistant). The final answer is the
	// assistant text after it. Considering tool_use too (not only tool_result)
	// prevents an interstitial "let me run X" immediately before a tool_use
	// from being mistaken for the final answer.
	let startIdx = 0;
	for (let i = events.length - 1; i >= 0; i--) {
		const content = events[i].message?.content;
		if (!Array.isArray(content)) continue;
		const hasToolActivity = content.some(
			b => b && (b.type === 'tool_result' || b.type === 'tool_use'),
		);
		if (hasToolActivity) { startIdx = i + 1; break; }
	}

	const texts = [];
	for (let i = startIdx; i < events.length; i++) {
		const e = events[i];
		if (e.type !== 'assistant') continue;
		const content = e.message?.content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (block.type === 'text' && block.text) texts.push(block.text);
		}
	}
	return texts.join('\n\n');
}

// Everything one request carried, cached or not: `input_tokens` alone excludes
// the cache, which is most of a resumed conversation.
function inputTokens(usage) {
	return ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
		.reduce((total, key) => total + (Number(usage?.[key]) || 0), 0);
}

/**
 * How full the conversation is, in tokens, or null when the stream says nothing.
 *
 * Taken from the LAST assistant event, not from `result.usage`: that one sums
 * every model call of the turn, so a run with three tool calls reported 90k
 * against a 22k conversation. The last request's input is the conversation as
 * the model last saw it.
 */
function contextFromEvents(events) {
	let used = 0;
	let model;
	let summary;
	for (const e of events) {
		if (e.type === 'control_response' && e.response?.request_id === 'context') {
			summary = e.response.response;
		}
		if (e.type !== 'assistant' || e.parent_tool_use_id) continue;
		const turnInput = inputTokens(e.message?.usage);
		if (turnInput) {
			used = turnInput;
			model = e.message.model;
		}
	}
	// A compaction has no request of its own in the stream: take the local count,
	// unknown if missing, but not maxTokens, which is wrong until a first response.
	if (!used) return hasCompacted(events) ? { used: summary?.totalTokens } : null;
	// maxTokens reflects the configured window even when compaction is off.
	const limit = summary?.isAutoCompactEnabled === false
		? lastResultEvent(events)?.modelUsage?.[model]?.contextWindow
		: summary?.maxTokens;
	return { used, limit };
}

function hasCompacted(events) {
	return events.some(e => e.type === 'system' && e.subtype === 'compact_boundary');
}

/**
 * Turn a finished spawn result ({ stdout, stderr, code }) into the parsed
 * { result, sessionId }, or throw a tagged error. Parses the stream-json
 * stdout once and derives session id, final text and error text from it.
 */
function finalizeClaudeResult(result, label, compact) {
	const events = parseStreamJsonEvents(result.stdout);
	const sessionId = sessionIdFromEvents(events);
	const resultEvent = lastResultEvent(events);

	if (result.code !== 0) {
		const errMsg = errorTextFromResultEvent(resultEvent)
			|| result.stderr?.slice(-500)
			|| `exit code ${result.code}`;
		throw Object.assign(new Error(errMsg), {
			code: result.code,
			sessionId,
			// A failed turn still grew the conversation.
			context: contextFromEvents(events),
		});
	}

	// A refused or failed compaction still ends as a success, its reason as the result.
	if (compact && !hasCompacted(events)) throw new Error(resultEvent?.result || 'compaction failed');

	if (!resultEvent) {
		log.warn(`${label}: no result event in stream-json output`);
		return { result: result.stdout.slice(-500), sessionId };
	}
	return {
		result: finalTextFromEvents(events) || resultEvent.result || '',
		// A 0-turn result (e.g. an unrecognized slash command) still returns a
		// session_id but writes no conversation to disk, so a later --resume fails
		// with "No conversation found". Don't surface it for persistence.
		sessionId: resultEvent.num_turns === 0 ? null : sessionId,
		context: contextFromEvents(events),
	};
}

/**
 * Execute Claude in the given environment. The `env` descriptor abstracts where
 * and how the process runs, so host and sandbox share this one executor:
 *   - label:         log / diagnostic label
 *   - extraArgs:     extra CLI flags (e.g. --dangerously-skip-permissions in sandbox)
 *   - spawn:         (args) => Promise<{ stdout, stderr, code }>
 *   - precheck?:     () => void — throw before spawning if the env is unusable
 *   - onSpawnError?: (err) => void — mutate a spawn rejection (e.g. ENOENT remap)
 *   - isUnavailable?:(result) => bool — true when a non-zero exit means the
 *                    binary is missing rather than the run having failed
 * On spawn rejection the partial session id is attached; otherwise the
 * stream-json output is parsed once and finalized (or thrown).
 */
async function executeClaude(prompt, options = {}, env) {
	const {
		sessionId = null,
		fork = false,
		ephemeral = false,
		compact = false,
		systemPrompt = null,
		model = null,
		cancelKey = null,
		timeoutMs = 0,
		stopInfo,
		onProgress = null,
	} = options;

	if (!systemPrompt) {
		throw new Error('executeClaude requires systemPrompt');
	}

	if (env.precheck) env.precheck();

	const args = buildClaudeArgs({
		sessionId, fork, ephemeral, systemPrompt, model,
		extraArgs: env.extraArgs,
	});

	const attach = sessionId ? `${fork ? 'fork' : 'resume'} ${sessionId}` : 'new session';
	log.info(`${env.label}: ${attach}, prompt length: ${prompt.length}`);

	let result;
	try {
		result = await env.spawn(args, {
			cancelKey, timeoutMs, stopInfo,
			input: JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) + '\n',
			keepStdinOpen: true,
			onLine(line, stdin) {
				let event;
				try { event = JSON.parse(line); } catch { return; }
				if (event?.type === 'result' && !stdin.writableEnded) {
					// Claude resolves the auto-compact window on the first response.
					// Summary uses local counts and adds no conversation turn.
					stdin.end(ephemeral || !(event.num_turns || compact) ? undefined : JSON.stringify({
						type: 'control_request', request_id: 'context',
						request: { subtype: 'get_context_usage', detail: 'summary' },
					}) + '\n');
				}
				if (onProgress) onProgress(claudeProgress(event));
			},
		});
	} catch (err) {
		if (env.onSpawnError) env.onSpawnError(err);
		const events = parseStreamJsonEvents(err.stdout);
		err.sessionId = sessionIdFromEvents(events);
		// Covers a cancelled or timed-out run: whatever it emitted before dying
		// still counts.
		err.context = contextFromEvents(events);
		throw err;
	}
	if (result.code !== 0 && env.isUnavailable && env.isUnavailable(result)) {
		throw Object.assign(new Error('CLAUDE_NOT_AVAILABLE'), { code: 'CLAUDE_NOT_AVAILABLE' });
	}
	return finalizeClaudeResult(result, env.label, compact);
}

// Host environment: run the `claude` binary directly under the admin home.
const hostClaudeEnv = {
	label: 'Claude',
	extraArgs: [],
	precheck: () => {
		if (!CLAUDE_AVAILABLE) {
			throw Object.assign(new Error('CLAUDE_NOT_AVAILABLE'), { code: 'CLAUDE_NOT_AVAILABLE' });
		}
	},
	spawn: (args, opts = {}) => spawnCollect(
		CLAUDE_BIN, args,
		{ cwd: ADMIN_USER_HOME, env: ADMIN_ENV, label: 'Claude', detached: true, ...opts },
	),
	onSpawnError: (err) => {
		if (err.code === 'ENOENT') {
			err.code = 'CLAUDE_NOT_AVAILABLE';
			err.message = 'CLAUDE_NOT_AVAILABLE';
		}
	},
};

/**
 * Claude Code CLI version, null when the probe fails (binary missing…). One
 * version covers both environments: the sandbox bind-mounts this same binary.
 */
async function getClaudeVersion() {
	if (!CLAUDE_AVAILABLE) return null;
	return probeVersion(CLAUDE_BIN, ['--version'], { env: ADMIN_ENV });
}

function claudeCredentialsPath(mode) {
	if (mode === 'sandbox') {
		return SANDBOX_HOST_HOME
			? path.join(SANDBOX_HOST_HOME, '.claude', '.credentials.json')
			: null;
	}
	return path.join(ADMIN_USER_HOME, '.claude', '.credentials.json');
}

/**
 * Read OAuth account usage from Anthropic (5h window + weekly) using the
 * credentials for the selected execution environment.
 */
async function getClaudeUsage(mode = 'admin') {
	const credentialsPath = claudeCredentialsPath(mode);
	if (!credentialsPath) return { available: false, reason: 'no-oauth' };

	let token;
	try {
		const raw = await fs.promises.readFile(credentialsPath, 'utf8');
		token = JSON.parse(raw)?.claudeAiOauth?.accessToken;
	} catch {
		return { available: false, reason: 'no-oauth' };
	}
	if (!token) return { available: false, reason: 'no-oauth' };

	let res;
	try {
		res = await fetch(OAUTH_USAGE_URL, {
			headers: {
				Authorization: `Bearer ${token}`,
				'anthropic-beta': 'oauth-2025-04-20',
			},
			signal: AbortSignal.timeout(10000),
		});
	} catch (err) {
		log.warn(`getClaudeUsage(${mode}) fetch error:`, err.message);
		return { available: false, reason: 'error' };
	}

	if (res.status === 401) return { available: false, reason: 'expired' };
	if (!res.ok) {
		log.warn(`getClaudeUsage(${mode}) HTTP ${res.status}`);
		return { available: false, reason: 'error' };
	}

	const data = await res.json().catch(() => null);
	if (!data?.five_hour || !data?.seven_day) {
		return { available: false, reason: 'error' };
	}
	return {
		available: true,
		fiveHour: data.five_hour.utilization,
		weekly: data.seven_day.utilization,
		fiveHourResetAt: data.five_hour.resets_at || null,
		weeklyResetAt: data.seven_day.resets_at || null,
	};
}

module.exports = {
	executeClaude,
	hostClaudeEnv,
	getClaudeUsage,
	getClaudeVersion,
	startClaudeLogin,
};
