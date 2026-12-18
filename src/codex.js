const { execFile, execFileSync, spawn } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const {
	CODEX_BIN,
	CODEX_AVAILABLE,
	ADMIN_USER_HOME,
	CONTAINER_NAME,
	SANDBOX_USER_HOME,
	SANDBOX_CODEX_HOME,
	HOST_CODEX_HOME,
	REASONING_EFFORT,
} = require('./config');
const { ensureContainer, isCodexAvailableInContainer, sandboxRunMarker, killContainerRun } = require('./container');
const { spawnCollect, probeVersion } = require('./spawn');
const log = require('./logger');

const CODEX_APP_SERVER_TIMEOUT_MS = 10000;
const APP_SERVER_HANDSHAKE = [
	{
		method: 'initialize',
		id: 0,
		params: { clientInfo: { name: 'claudiscord', title: 'Claudiscord', version: '2.0.0' } },
	},
	{ method: 'initialized', params: {} },
];
const CODEX_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const CODEX_LOGIN_URL_TIMEOUT_MS = 15 * 1000;
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const URL_RE = /https?:\/\/[^\s<>"')]+/g;

if (!CODEX_AVAILABLE) log.warn('Codex not detected — Codex agent disabled');

function stripAnsi(output) {
	return output.replace(ANSI_RE, '');
}

function extractCodexLoginUrl(output) {
	const urls = stripAnsi(output).match(URL_RE) || [];
	if (urls.length === 0) return null;
	const preferred = urls.find(url => /openai|chatgpt|device/i.test(url)) || urls[0];
	return preferred.replace(/[.,;:]+$/, '');
}

function extractCodexDeviceCode(output) {
	const stripped = stripAnsi(output);
	const patterns = [
		/\b([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\b/,
		/(?:user\s+code|device\s+code|one-time\s+code)\s*[:=]\s*([A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})?)/i,
		/(?:user\s+code|device\s+code|one-time\s+code)[^\n]*(?:\r?\n\s*)+([A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8})?)/i,
	];
	for (const pattern of patterns) {
		const match = stripped.match(pattern);
		if (match) return match[1].toUpperCase();
	}
	return null;
}

function buildCodexLoginFlow(mode, child) {
	const target = mode === 'sandbox' ? 'sandbox' : 'host';
	const label = `Codex ${target}`;
	return {
		agent: 'codex',
		mode,
		label,
		child,
		timeoutMs: CODEX_LOGIN_TIMEOUT_MS,
		urlTimeoutMs: CODEX_LOGIN_URL_TIMEOUT_MS,
		awaitsDiscordInput: false,
		extractUrl: extractCodexLoginUrl,
		formatUrlMessage: (url, output) => {
			const code = extractCodexDeviceCode(output);
			return [
				`Codex login started for **${target}**.`,
				'Open this link in a browser:',
				`<${url}>`,
				code ? `Enter this code: \`${code}\`` : 'Complete the browser authorization.',
				'I will confirm here when Codex finishes.',
				'This login expires in 10 minutes. Use `/login cancel` to abort.',
			].join('\n');
		},
		pendingHint: 'Finish the browser authorization, or use `/login cancel`.',
		inputHint: 'Finish the browser authorization, or use `/login cancel`.',
		inputReceivedMessage: null,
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
					'pkill -f "[c]odex login --device-auth" || true',
				], { stdio: 'ignore', timeout: 5000 });
			}
			: null,
		formatFailureMessage: ({ killed }) => {
			if (killed) return `${label} login expired or was cancelled. Run \`/login\` to start again.`;
			return `${label} login failed. Run \`/login\` to try again.`;
		},
	};
}

function startCodexLogin(mode) {
	let child;
	if (mode === 'sandbox') {
		ensureContainer();
		if (!isCodexAvailableInContainer()) {
			throw Object.assign(new Error('CODEX_NOT_AVAILABLE'), { code: 'CODEX_NOT_AVAILABLE' });
		}
		child = spawn('docker', [
			'exec',
			'-i',
			'-e', `CODEX_HOME=${SANDBOX_CODEX_HOME}`,
			'-w', SANDBOX_USER_HOME,
			CONTAINER_NAME,
			'codex',
			'login',
			'--device-auth',
		], {
			stdio: ['pipe', 'pipe', 'pipe'],
		});
	} else if (mode === 'admin') {
		if (!CODEX_AVAILABLE) {
			throw Object.assign(new Error('CODEX_NOT_AVAILABLE'), { code: 'CODEX_NOT_AVAILABLE' });
		}
		child = spawn(CODEX_BIN, ['login', '--device-auth'], {
			cwd: ADMIN_USER_HOME,
			env: process.env,
			stdio: ['pipe', 'pipe', 'pipe'],
		});
	} else {
		throw new Error(`Unknown execution mode: ${mode}`);
	}
	return buildCodexLoginFlow(mode, child);
}

function buildCodexArgs(options = {}) {
	const {
		sessionId = null,
		fork = false,
		ephemeral = false,
		systemPrompt = null,
		model = null,
	} = options;

	// -m and -c both belong to the OPTIONS block, which precedes <SESSION_ID> in
	// the `exec resume`/`exec fork` forms. The -c override wins over any config.toml value, so
	// host and sandbox run the same model and effort.
	const executionArgs = [
		'--yolo',
		'--skip-git-repo-check',
		'--json',
		'-c',
		`model_reasoning_effort="${REASONING_EFFORT}"`,
	];
	if (model) executionArgs.push('-m', model);
	// No rollout file: a /btw aside is never resumed.
	if (ephemeral) executionArgs.push('--ephemeral');
	if (systemPrompt) {
		executionArgs.push(
			'-c',
			`developer_instructions=${JSON.stringify(systemPrompt)}`,
		);
	}

	if (sessionId) {
		return ['exec', fork ? 'fork' : 'resume', ...executionArgs, sessionId, '-'];
	}
	return ['exec', ...executionArgs, '-'];
}

function parseCodexOutput(stdout) {
	let sessionId = null;
	let result = '';

	for (const line of (stdout || '').split('\n')) {
		const trimmed = line.trim();
		if (!trimmed) continue;

		let event;
		try {
			event = JSON.parse(trimmed);
		} catch {
			continue;
		}

		if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
			sessionId = event.thread_id;
		}
		if (
			event.type === 'item.completed'
			&& event.item?.type === 'agent_message'
			&& typeof event.item.text === 'string'
		) {
			result = event.item.text;
		}
	}

	return { result, sessionId };
}

// turn.completed.usage sums calls. The rollout keeps the last request's input,
// including cache hits, and the usable window for the model that handled it.
function rolloutContext(tail, config) {
	for (const line of tail.split('\n').reverse()) {
		if (!line.includes('"token_count"') && !line.includes('"compacted"')) continue;
		let event;
		try { event = JSON.parse(line); } catch { continue; }
		if (event?.type === 'compacted') return null;
		if (event?.type !== 'event_msg' || event.payload?.type !== 'token_count') continue;
		const info = event.payload.info;
		// Immediately after compaction Codex puts the new size in total_tokens
		// with zero input and output, until the next model request.
		const last = info?.last_token_usage;
		const used = last?.input_tokens === 0 && last.output_tokens === 0 ? last.total_tokens : last?.input_tokens;
		if (!Number.isSafeInteger(used) || used <= 0) continue;
		let limit = info.model_context_window;
		const percent = config?.model_post_turn_compact_threshold_percent;
		if (percent > 0 && percent < 100) limit = Math.floor(limit * percent / 100);
		// A prefix-relative threshold is not a cap on the whole conversation.
		const cap = config?.model_auto_compact_token_limit;
		if (config?.model_auto_compact_token_limit_scope !== 'body_after_prefix' && cap > 0 && cap < limit) {
			limit = cap;
		}
		return { used, limit };
	}
	return null;
}

// Read only on /status, including for sessions resumed across bot restarts.
// Keep the file lookup inside the sandbox for sandbox channels.
async function getCodexContext(mode, sessionId) {
	if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId)) return null;
	const sandbox = mode === 'sandbox';
	const home = sandbox ? SANDBOX_CODEX_HOME : HOST_CODEX_HOME;
	const cwd = sandbox ? SANDBOX_USER_HOME : ADMIN_USER_HOME;
	const find = ['find', `${home}/sessions`, '-type', 'f', '-name', `rollout-*-${sessionId}.jsonl`,
		'-exec', 'tail', '-c', '1048576', '--', '{}', ';', '-quit'];
	const [cmd, ...args] = sandbox ? ['docker', 'exec', CONTAINER_NAME, ...find] : find;
	try {
		const { stdout } = await execFileAsync(cmd, args, { timeout: 5000, encoding: 'buffer' });
		if (!stdout.length) return null;
		const { result } = await requestAppServer(mode, 'config/read', { cwd });
		return rolloutContext(stdout.toString(), result?.config);
	} catch {
		return null;
	}
}

/**
 * What a JSONL event is doing, as `{ icon, summary, detail? }`, or null when
 * there is nothing to show. `item.started` is used for commands so the line
 * appears while the command runs rather than once it is over.
 */
function codexProgress(line) {
	let event;
	try { event = JSON.parse(line); } catch { return null; }
	const item = event?.item;
	if (!item) return null;
	if (item.type === 'command_execution' && event.type === 'item.started') {
		// Codex wraps every command in `bash -lc '…'`; the wrapper and the quotes
		// it adds are noise.
		const command = String(item.command || '')
			.replace(/^\/?(?:bin\/)?(?:ba)?sh\s+-l?c\s+/, '')
			.replace(/^(['"])([\s\S]*)\1$/, '$2');
		return { icon: '💻', summary: 'Running a command', detail: command };
	}
	if (item.type === 'agent_message' && event.type === 'item.completed' && item.text?.trim()) {
		return { icon: '💬', summary: item.text };
	}
	return null;
}

function isCodexAuthError(stdout = '', stderr = '') {
	const output = `${stderr}\n${stdout}`.toLowerCase();
	return output.includes('not logged in')
		|| output.includes('login required')
		|| output.includes('authentication required')
		|| output.includes('please run codex login')
		|| output.includes('unauthorized')
		|| output.includes('token expired');
}

function jsonLines(...messages) {
	return messages.map(message => JSON.stringify(message) + '\n').join('');
}

function spawnCodexAppServer(mode) {
	if (mode === 'sandbox') {
		if (!isCodexAvailableInContainer()) {
			throw Object.assign(new Error('CODEX_NOT_AVAILABLE'), { code: 'CODEX_NOT_AVAILABLE' });
		}
		const { runId, env } = sandboxRunMarker();
		return {
			label: 'codex app-server(sandbox)',
			child: spawn('docker', [
				'exec',
				'-i',
				...env,
				'-e', `CODEX_HOME=${SANDBOX_CODEX_HOME}`,
				'-w', SANDBOX_USER_HOME,
				CONTAINER_NAME,
				'codex',
				'app-server',
			], {
				stdio: ['pipe', 'pipe', 'pipe'],
			}),
			cleanup: () => killContainerRun(runId, 'TERM'),
		};
	}

	if (!CODEX_AVAILABLE) {
		throw Object.assign(new Error('CODEX_NOT_AVAILABLE'), { code: 'CODEX_NOT_AVAILABLE' });
	}
	return {
		label: 'codex app-server(host)',
		child: spawn(CODEX_BIN, ['app-server'], {
			cwd: ADMIN_USER_HOME,
			env: process.env,
			stdio: ['pipe', 'pipe', 'pipe'],
		}),
		cleanup: null,
	};
}

/**
 * One JSON-RPC request to a short-lived Codex App Server, under the credentials
 * of the given environment. Runs no model turn and consumes no quota.
 * Resolves `{ result }` or `{ reason }` ('no-cli' | 'expired' | 'error').
 */
function requestAppServer(mode, method, params) {
	return new Promise((resolve) => {
		let child;
		let cleanup = null;
		let label = `codex app-server(${mode})`;
		try {
			({ child, cleanup, label } = spawnCodexAppServer(mode));
		} catch (err) {
			if (err.code !== 'CODEX_NOT_AVAILABLE') {
				log.warn(`${label} spawn error:`, err.message);
			}
			resolve({ reason: err.code === 'CODEX_NOT_AVAILABLE' ? 'no-cli' : 'error' });
			return;
		}
		let settled = false;
		let stdout = '';
		let stderr = '';

		const timer = setTimeout(() => {
			log.warn(`${label} ${method} timed out`);
			finish({ reason: 'error' });
		}, CODEX_APP_SERVER_TIMEOUT_MS);

		function finish(result) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (!child.killed) child.kill('SIGTERM');
			try {
				if (cleanup) cleanup();
			} catch (err) {
				log.warn(`${label} cleanup failed:`, err.message);
			}
			resolve(result);
		}

		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk) => {
			stderr = `${stderr}${chunk}`.slice(-2000);
		});
		child.stdout.on('data', (chunk) => {
			stdout += chunk;
			let newline;
			while ((newline = stdout.indexOf('\n')) !== -1) {
				const line = stdout.slice(0, newline).trim();
				stdout = stdout.slice(newline + 1);
				if (!line) continue;

				let message;
				try {
					message = JSON.parse(line);
				} catch {
					continue;
				}
				if (message.id !== 1) continue;
				if (message.error) {
					const error = JSON.stringify(message.error);
					log.warn(`${label} ${method} error: ${error.slice(0, 300)}`);
					finish({ reason: isCodexAuthError(error, stderr) ? 'expired' : 'error' });
				} else {
					finish({ result: message.result });
				}
				return;
			}
		});
		child.on('error', (err) => {
			log.warn(`${label} spawn error:`, err.message);
			finish({ reason: err.code === 'ENOENT' ? 'no-cli' : 'error' });
		});
		child.on('close', (code) => {
			if (settled) return;
			log.warn(`${label} exited with code ${code}: ${stderr.slice(-300)}`);
			finish({ reason: isCodexAuthError('', stderr) ? 'expired' : 'error' });
		});
		child.stdin.on('error', (err) => {
			if (settled) return;
			log.warn(`${label} stdin error:`, err.message);
			finish({ reason: 'error' });
		});

		child.stdin.write(jsonLines(...APP_SERVER_HANDSHAKE, { method, id: 1, params }));
	});
}

/** ChatGPT account rate limits of the given environment. */
async function getCodexUsage(mode = 'admin') {
	const { result, reason } = await requestAppServer(mode, 'account/rateLimits/read', null);
	if (reason) return { available: false, reason };

	const limits = result?.rateLimitsByLimitId?.codex || result?.rateLimits;
	const windows = [limits?.primary, limits?.secondary].filter(Boolean);
	// Match windows by their duration, no positional fallback: the API may
	// omit the 5h window entirely (OpenAI dropped it), leaving only weekly.
	const fiveHour = windows.find(window => window.windowDurationMins === 300);
	const weekly = windows.find(window => window.windowDurationMins === 10080);
	const hasFiveHour = Number.isFinite(fiveHour?.usedPercent);
	const hasWeekly = Number.isFinite(weekly?.usedPercent);
	if (!hasFiveHour && !hasWeekly) return { available: false, reason: 'no-subscription' };

	const resetAt = (seconds) => Number.isFinite(seconds)
		? new Date(seconds * 1000).toISOString()
		: null;
	return {
		available: true,
		fiveHour: hasFiveHour ? fiveHour.usedPercent : null,
		weekly: hasWeekly ? weekly.usedPercent : null,
		fiveHourResetAt: hasFiveHour ? resetAt(fiveHour.resetsAt) : null,
		weeklyResetAt: hasWeekly ? resetAt(weekly.resetsAt) : null,
	};
}

/**
 * Refresh the host ChatGPT tokens in auth.json. The CLI only refreshes them when
 * it runs, so they expire if Codex sits unused for ~10 days.
 */
async function refreshHostCodexLogin() {
	const { reason } = await requestAppServer('admin', 'account/read', { refreshToken: true });
	if (reason) log.warn(`host Codex token refresh failed (${reason})`);
}

/**
 * Compact a session in place. `codex exec` cannot, so this drives an App Server,
 * spawned like a prompt to stay stoppable. The thread settings mirror
 * buildCodexArgs so the request can match the prompt cache.
 */
async function compactCodex({ sessionId, systemPrompt, model, cancelKey, stopInfo }, env) {
	if (env.precheck) env.precheck();
	log.info(`${env.label}: compact ${sessionId}`);

	let turn = null;
	let error = null;
	let execution;
	try {
		execution = await env.spawn(['app-server'], {
			cancelKey, stopInfo,
			keepStdinOpen: true,
			input: jsonLines(...APP_SERVER_HANDSHAKE, {
				method: 'thread/resume',
				id: 1,
				params: {
					threadId: sessionId,
					model,
					developerInstructions: systemPrompt,
					config: { model_reasoning_effort: REASONING_EFFORT },
					approvalPolicy: 'never',
					sandbox: 'danger-full-access',
					excludeTurns: true,
				},
			}),
			onLine(line, stdin) {
				let event;
				try { event = JSON.parse(line); } catch { return; }
				if (event.error && event.id !== undefined) error = event.error.message || 'compaction failed';
				else if (event.id === 1) {
					stdin.write(jsonLines({ method: 'thread/compact/start', id: 2, params: { threadId: sessionId } }));
				} else if (event.method === 'turn/completed') {
					turn = event.params.turn;
					error = turn.error?.message;
				}
				// The server exits once its stdin closes.
				if (error || turn) stdin.end();
			},
		});
	} catch (err) {
		if (env.onSpawnError) env.onSpawnError(err);
		throw err;
	}
	if (turn?.status === 'completed') return { result: '', sessionId };

	if (env.isUnavailable && env.isUnavailable(execution)) {
		throw Object.assign(new Error('CODEX_NOT_AVAILABLE'), { code: 'CODEX_NOT_AVAILABLE' });
	}
	error ||= execution.stderr.slice(-500) || 'compaction failed';
	if (isCodexAuthError(error)) {
		throw Object.assign(new Error('CODEX_NOT_AUTHENTICATED'), { code: 'CODEX_NOT_AUTHENTICATED' });
	}
	throw new Error(error);
}

/**
 * Execute Codex in the given environment (host or sandbox). The `env` descriptor
 * abstracts where/how the process runs and the environment-specific error
 * mapping:
 *   - label:         log / diagnostic label
 *   - spawn:         (args, { input }) => Promise<{ stdout, stderr, code }>
 *   - precheck?:     () => void — throw before spawning if the env is unusable
 *   - onSpawnError?: (err) => void — mutate a spawn rejection (e.g. ENOENT remap)
 *   - isUnavailable?:(execution) => bool — true when a non-zero exit means the
 *                    Codex binary is missing in this env
 * The auth-error check is shared, so a sandbox auth failure now also surfaces as
 * CODEX_NOT_AUTHENTICATED (previously only the host path detected it).
 */
async function executeCodex(prompt, options = {}, env) {
	if (options.compact) return compactCodex(options, env);
	const {
		sessionId = null,
		fork = false,
		ephemeral = false,
		systemPrompt = null,
		model = null,
		cancelKey = null,
		timeoutMs = 0,
		stopInfo,
		onProgress = null,
	} = options;

	if (env.precheck) env.precheck();
	if (!systemPrompt) {
		throw new Error('executeCodex requires systemPrompt');
	}

	const attach = sessionId ? `${fork ? 'fork' : 'resume'} ${sessionId}` : 'new session';
	log.info(`${env.label}: ${attach}, prompt length: ${prompt.length}`);

	let execution;
	try {
		execution = await env.spawn(
			buildCodexArgs({ sessionId, fork, ephemeral, systemPrompt, model }),
			{
				input: prompt, cancelKey, timeoutMs, stopInfo,
				onLine: onProgress ? line => onProgress(codexProgress(line)) : null,
			},
		);
	} catch (err) {
		err.sessionId = parseCodexOutput(err.stdout).sessionId;
		if (env.onSpawnError) env.onSpawnError(err);
		throw err;
	}

	const parsed = parseCodexOutput(execution.stdout);
	if (execution.code !== 0) {
		if (isCodexAuthError(execution.stdout, execution.stderr)) {
			throw Object.assign(new Error('CODEX_NOT_AUTHENTICATED'), {
				code: 'CODEX_NOT_AUTHENTICATED',
				sessionId: parsed.sessionId,
			});
		}
		if (env.isUnavailable && env.isUnavailable(execution)) {
			throw Object.assign(new Error('CODEX_NOT_AVAILABLE'), {
				code: 'CODEX_NOT_AVAILABLE',
				sessionId: parsed.sessionId,
			});
		}
		const errMsg = execution.stderr.slice(-500)
			|| execution.stdout.slice(-500)
			|| `exit code ${execution.code}`;
		throw Object.assign(new Error(errMsg), {
			code: execution.code,
			sessionId: parsed.sessionId,
		});
	}
	if (!parsed.sessionId) {
		log.warn(`${env.label}: no thread.started event in JSON output`);
	}

	return parsed;
}

/**
 * Codex CLI version, null when the probe fails (binary missing…). One version
 * covers both environments: the sandbox bind-mounts this same package.
 */
async function getCodexVersion() {
	if (!CODEX_AVAILABLE) return null;
	return probeVersion(CODEX_BIN, ['--version']);
}

// Host environment: run the `codex` binary directly under the admin home.
const hostCodexEnv = {
	label: 'Codex',
	precheck: () => {
		if (!CODEX_AVAILABLE) {
			throw Object.assign(new Error('CODEX_NOT_AVAILABLE'), { code: 'CODEX_NOT_AVAILABLE' });
		}
	},
	spawn: (args, opts = {}) => spawnCollect(
		CODEX_BIN, args,
		{ cwd: ADMIN_USER_HOME, env: process.env, label: 'Codex', detached: true, ...opts },
	),
	onSpawnError: (err) => {
		if (err.code === 'ENOENT') {
			err.code = 'CODEX_NOT_AVAILABLE';
			err.message = 'CODEX_NOT_AVAILABLE';
		}
	},
};

module.exports = {
	getCodexContext,
	getCodexUsage,
	getCodexVersion,
	refreshHostCodexLogin,
	executeCodex,
	hostCodexEnv,
	startCodexLogin,
};
