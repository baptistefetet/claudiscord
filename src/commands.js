const { execFile } = require('child_process');
const { ChannelType } = require('discord.js');
const path = require('path');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const {
	UPGRADE_TIMEOUT_MS,
	STOP_REPORT_TIMEOUT_MS,
	SANDBOX_HOST_HOME,
	CLAUDE_AVAILABLE,
	CODEX_AVAILABLE,
	AGENT_MODELS,
	AUTHORIZED_USER_ID,
} = require('./config');
const sessions = require('./sessions');
const {
	ensureContainer,
	DOCKER_AVAILABLE,
	isClaudeAvailableInContainer,
	isCodexAvailableInContainer,
	getSandboxVersions,
} = require('./container');
const { getCodexContext, getCodexUsage, getCodexVersion } = require('./codex');
const { getClaudeUsage, getClaudeVersion } = require('./claude');
const { handleLogin, finishPendingLogin } = require('./login');
const { handleShell } = require('./shell');
const { runMaintenance, isBusy, stopRun } = require('./queue');
const {
	isVoiceModeAvailable,
	isSupportedVoiceChannel,
	getActiveVoiceChannelId,
	joinVoice,
	leaveVoice,
	restartVoiceCall,
	maybeAutojoin,
	clearAutojoinSuppression,
} = require('./voice');
const { getClient, resolveChannelName, sendChunked } = require('./discord');
const { handleGit, handleDiff, finishPendingDepotPath, cancelPendingDepotPath } = require('./diff');
const { listSkills } = require('./skills');
const { loadAllJobs } = require('./jobs-store');
const { cleanUploads } = require('./uploads');
const log = require('./logger');

const UPDATE_SANDBOX_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'update-sandbox.sh');

/**
 * Multi-line rendering of a scheduled job for the /jobs command.
 * Header line with id, then one piece of information per line.
 */
function formatJobBlock(job) {
	const channel = job.channelName || job.channelId;
	// last_run is stored as UTC ISO; shift by the host offset to print local time.
	const lastDate = job.lastRun && new Date(job.lastRun);
	const last = lastDate
		? new Date(lastDate.getTime() - lastDate.getTimezoneOffset() * 60000).toISOString().replace('T', ' ').slice(0, 16)
		: 'never';
	const lines = [
		`**\`${job.id}\`**`,
		`⏰ Schedule: \`${job.cron}\``,
		`💬 Channel: ${channel}`,
		`🕘 Last run: ${last}`,
	];
	// Shown only for the exceptions, so the common case stays compact.
	if (job.remaining > 0) lines.splice(3, 0, `🔁 Runs: ${job.remaining} left`);
	if (!job.isolated) lines.push(job.prompt ? '🧵 Session: channel conversation' : '🧵 Ends with conversation');
	if (job.script) lines.push(job.prompt ? '🔎 Script: enabled' : '⚙️ Script only');
	if (job.description) {
		let d = String(job.description).replace(/\s+/g, ' ').trim();
		if (d.length > 150) d = d.slice(0, 149) + '…';
		lines.push(`📝 ${d}`);
	}
	return lines.join('\n');
}

/**
 * /usage — Claude and Codex account usage for the current mode.
 */
async function handleUsage({ channel, mode }) {
	const [claudeUsage, codexUsage] = await Promise.all([
		getClaudeUsage(mode),
		getCodexUsage(mode),
	]);
	const modeLabel = mode === 'sandbox' ? 'sandbox' : 'host';
	// Relative reset hint: "resets in 1h47" or "resets in 4d 6h" for the weekly window.
	const fmtReset = (iso) => {
		if (!iso) return '';
		const ms = new Date(iso).getTime() - Date.now();
		if (!Number.isFinite(ms) || ms <= 0) return '';
		const totalMin = Math.floor(ms / 60000);
		const d = Math.floor(totalMin / 1440);
		const h = Math.floor((totalMin % 1440) / 60);
		const m = totalMin % 60;
		const span = d ? `${d}d ${h}h` : `${h}h${String(m).padStart(2, '0')}`;
		return ` (resets in ${span})`;
	};
	const formatUsage = (label, usage, reasons) => {
		if (!usage.available) {
			return `📊 **${label} usage**\n▫️ ${reasons[usage.reason] || reasons.error}`;
		}
		const lines = [`📊 **${label} usage**`];
		if (Number.isFinite(usage.fiveHour)) {
			lines.push(`▫️ 5h window: **${Math.round(usage.fiveHour)}%**${fmtReset(usage.fiveHourResetAt)}`);
		}
		if (Number.isFinite(usage.weekly)) {
			lines.push(`▫️ Weekly: **${Math.round(usage.weekly)}%**${fmtReset(usage.weeklyResetAt)}`);
		}
		return lines.join('\n');
	};
	const claudeReasons = {
		'no-oauth': 'Not available (no OAuth credentials in this environment).',
		expired: `Authentication expired.`,
		error: 'Unavailable right now.',
	};
	const codexReasons = {
		'no-cli': 'The Codex CLI is not installed in this environment.',
		'no-subscription': 'Not available (API-key auth, no subscription window).',
		expired: `Authentication expired.`,
		error: 'Unavailable right now.',
	};
	await channel.send([
		formatUsage(`Claude (${modeLabel})`, claudeUsage, claudeReasons),
		formatUsage(`Codex (${modeLabel})`, codexUsage, codexReasons),
	].join('\n\n'));
	return true;
}

/**
 * /stop — terminate the agent process running in this channel.
 *
 * Deliberately outside the queue and outside `runMaintenance`: both refuse to
 * act while an execution is pending, which is the only state where `/stop` has
 * anything to do.
 *
 * One message, sent once the process is actually gone rather than when the
 * signal goes out — the callers whose run was cancelled stay quiet about it so
 * this is the only reply, except a slash /compact, which still owes its own. The
 * killed run rejects as CANCELLED, so the channel session survives and the next
 * message resumes the conversation.
 */
async function handleStop({ channel, channelId }) {
	const run = stopRun(channelId);
	if (!run) {
		await channel.send('Nothing is running in this channel.');
		return true;
	}
	// SIGKILL lands at KILL_GRACE_MS, so this only expires if the process is
	// unkillable (uninterruptible sleep, a wedged Docker daemon). Saying so beats
	// claiming a stop that did not happen.
	const gaveUp = Symbol('gaveUp');
	const timer = new Promise(resolve => setTimeout(() => resolve(gaveUp), STOP_REPORT_TIMEOUT_MS));
	const outcome = await Promise.race([run.settled, timer]);
	await channel.send(outcome === gaveUp
		? `⏹️ Signalled ${run.label}, but it has not exited yet. Check the service logs.`
		: `⏹️ Stopped ${run.label} — ${run.note}.`);
	return true;
}

/**
 * /version — Claude and Codex CLI versions. One line per agent: the sandbox
 * bind-mounts the host binaries, so both environments run the same build. The
 * sandbox is still probed, and reported only when it disagrees — that
 * disagreement is the symptom of every way the mounts can break.
 */
async function handleVersion({ channel }) {
	const [claude, codex] = await Promise.all([getClaudeVersion(), getCodexVersion()]);
	const fmt = (version) => (version ? `\`${version}\`` : '_unavailable_');
	const lines = [`▫️ Claude: ${fmt(claude)}`, `▫️ Codex: ${fmt(codex)}`];

	if (DOCKER_AVAILABLE) {
		const sandbox = await getSandboxVersions();
		if (sandbox.error) {
			lines.push(`⚠️ Sandbox unreachable: ${sandbox.error}`);
		} else {
			if (sandbox.claude !== claude) lines.push(`⚠️ Sandbox Claude: ${fmt(sandbox.claude)}`);
			if (sandbox.codex !== codex) lines.push(`⚠️ Sandbox Codex: ${fmt(sandbox.codex)}`);
		}
	}

	await channel.send(lines.join('\n'));
	return true;
}

/**
 * /skills — skill names of both agents in both environments, whatever the
 * channel's mode is.
 */
async function handleSkills({ channel }) {
	const line = (label, names) => {
		if (names === null) return `▫️ ${label}: _unavailable_`;
		if (names.length === 0) return `▫️ ${label}: _none_`;
		return `▫️ ${label} (${names.length}): ${names.map(n => `\`${n}\``).join(', ')}`;
	};
	await sendChunked(channel, [
		'🖥️ **Admin**',
		line('Claude', listSkills('claude', 'admin')),
		line('Codex', listSkills('codex', 'admin')),
		'',
		'📦 **Sandbox**',
		...(SANDBOX_HOST_HOME
			? [line('Claude', listSkills('claude', 'sandbox')), line('Codex', listSkills('codex', 'sandbox'))]
			: ['▫️ Sandbox home is not configured.']),
	].join('\n'));
	return true;
}

/**
 * /jobs — list all scheduled jobs (admin first, then sandbox).
 */
async function handleJobs({ channel }) {
	const all = loadAllJobs();
	const admin = all.filter(j => j.mode === 'admin');
	const sandbox = all.filter(j => j.mode === 'sandbox');
	if (admin.length === 0 && sandbox.length === 0) {
		await channel.send('No scheduled jobs.');
		return true;
	}
	const section = (title, jobs) =>
		`${title} (${jobs.length})\n${jobs.length ? jobs.map(formatJobBlock).join('\n\n') : '_none_'}`;
	const out = [
		section('🖥️ **Admin jobs**', admin),
		section('📦 **Sandbox jobs**', sandbox),
	].join('\n\n');
	await sendChunked(channel, out);
	return true;
}

/**
 * /upgrade — sandbox only. Update the container's apt packages (the agents
 * themselves are bind-mounted from the host, see container.js).
 * Runs as global maintenance so apt never swaps a library mid-prompt.
 */
async function handleUpgrade({ channel, mode }) {
	if (mode !== 'sandbox') {
		await channel.send('`/upgrade` is only available in sandbox mode.');
		return true;
	}
	if (!DOCKER_AVAILABLE) {
		await channel.send('Docker is not installed — cannot upgrade.');
		return true;
	}
	if (isBusy()) {
		await channel.send('⏳ An execution or maintenance operation is running. Retry `/upgrade` when the bot is idle.');
		return true;
	}
	await runMaintenance(async () => {
		try {
			ensureContainer();
			await execFileAsync(UPDATE_SANDBOX_SCRIPT, [], {
				encoding: 'utf8',
				timeout: UPGRADE_TIMEOUT_MS,
			});
			await channel.send('Container updated.');
		} catch (err) {
			log.error('Upgrade error:', err.message);
			await channel.send(`Upgrade error: ${err.message.slice(0, 300)}`);
		}
	}).catch(err => log.error('Upgrade maintenance error:', err.message));
	return true;
}

/**
 * /clean — empty the uploads dir of both environments. Global maintenance, so no
 * queued prompt loses the files it was handed. Accepted gap: uploads are saved
 * outside the queue, so a file sent during the clean itself can go with it.
 */
async function handleClean({ channel }) {
	if (isBusy()) {
		await channel.send('⏳ An execution or maintenance operation is running. Retry `/clean` when the bot is idle.');
		return true;
	}
	await runMaintenance(async () => {
		const lines = [];
		for (const [label, mode] of [['🖥️ Admin', 'admin'], ['📦 Sandbox', 'sandbox']]) {
			const { count, error } = await cleanUploads(mode);
			if (error) log.error(`Clean ${mode} error:`, error);
			lines.push(`${label}: ${count} file(s) deleted${error ? ` ⚠️ ${error.slice(0, 300)}` : ''}`);
		}
		await channel.send(lines.join('\n'));
	}).catch(err => log.error('Clean maintenance error:', err.message));
	return true;
}

// Agent availability for the channel's mode: the host startup probe in admin, a
// live container probe in sandbox (which already returns false without Docker).
function isAgentAvailable(agent, mode) {
	if (agent === 'codex') {
		return mode === 'admin' ? CODEX_AVAILABLE : isCodexAvailableInContainer();
	}
	return mode === 'admin' ? CLAUDE_AVAILABLE : isClaudeAvailableInContainer();
}

// Context-mutating commands (mode/agent/model switch, session reset) are refused while
// an execution is in flight on this channel: queuing prompts is useful, silently
// mutating the context a running prompt or job depends on is not.
async function rejectIfChannelBusy(channel, channelId) {
	if (!isBusy(channelId)) return false;
	await channel.send('⏳ A prompt or job is running on this channel — retry when it is done.');
	return true;
}

async function handleNew({ channel, channelId }) {
	if (await rejectIfChannelBusy(channel, channelId)) return true;
	sessions.clearChannel(channelId);
	await restartVoiceCall(channelId);
	await channel.send('Session reset for this channel.');
	return true;
}

async function handleModel({ channel, channelId, agent, options }) {
	if (await rejectIfChannelBusy(channel, channelId)) return true;
	const name = options?.name?.trim().toLowerCase();
	if (!sessions.setModel(channelId, name)) {
		const choices = Object.keys(AGENT_MODELS[agent].ids).map(m => `\`/model ${m}\``);
		await channel.send(`Invalid model for **${agent}**. Use ${choices.join(' or ')}.`);
		return true;
	}
	await channel.send(`Session model set to **${name}**.`);
	return true;
}

async function handleAdmin({ channel, channelId, mode }) {
	if (mode === 'admin') {
		await channel.send('This channel is already in **admin** mode.');
		return true;
	}
	if (await rejectIfChannelBusy(channel, channelId)) return true;
	sessions.setMode(channelId, 'admin');
	sessions.clearChannel(channelId);
	await restartVoiceCall(channelId);
	await channel.send('Channel switched to **admin** mode. Session reset.');
	return true;
}

async function handleSandbox({ channel, channelId, mode }) {
	if (!DOCKER_AVAILABLE) {
		await channel.send('Sandbox is not available on this host — only admin mode is available.');
		return true;
	}
	if (mode === 'sandbox') {
		await channel.send('This channel is already in **sandbox** mode.');
		return true;
	}
	if (await rejectIfChannelBusy(channel, channelId)) return true;
	sessions.setMode(channelId, 'sandbox');
	sessions.clearChannel(channelId);
	await restartVoiceCall(channelId);
	await channel.send('Channel switched to **sandbox** mode. Session reset.');
	return true;
}

function conversationLine(context) {
	const { used, limit } = context || {};
	if (!Number.isSafeInteger(used) || used <= 0) return '';
	const tokens = n => {
		if (n % 1_000_000 === 0) return `${n / 1_000_000}M`;
		return n < 1000 ? String(n) : `${Math.round(n / 1000)}k`;
	};
	const line = `\nLast measured context: ${tokens(used)}`;
	if (!Number.isSafeInteger(limit) || limit <= 0) return `${line} tokens`;
	return `${line} / ${tokens(limit)} tokens (${Math.round(used * 100 / limit)}%)`;
}

async function handleStatus({ channel, channelId, mode, agent }) {
	const dockerNote = DOCKER_AVAILABLE ? '' : '\nSandbox unavailable on this host.';
	const missing = ['claude', 'codex'].filter(a => !isAgentAvailable(a, mode));
	const agentLine = missing.length ? `\nUnavailable in **${mode}** mode: ${missing.join(', ')}.` : '';
	const voiceLine = getActiveVoiceChannelId() === channelId ? '\nVoice assistant: **active**' : '';
	const autojoinLine = sessions.getAutojoin(channelId) ? '\nAutojoin: **on**' : '';
	const depotPath = sessions.getDepotPath(channelId);
	const depotLine = depotPath ? `\nRepository: \`${depotPath}\`` : '';
	const model = sessions.getModel(channelId);
	const context = agent === 'codex'
		? await getCodexContext(mode, sessions.getSession(channelId).sessionId || sessions.getForkFrom(channelId))
		: sessions.getContext(channelId);
	await channel.send(`Channel mode: **${mode}**\nAgent: **${agent}** (${model})${conversationLine(context)}${depotLine}${voiceLine}${autojoinLine}${dockerNote}${agentLine}`);
	return true;
}

const VOICE_LOGIN_REQUIRED = 'Voice mode rides on the host Codex ChatGPT login — send `/codex` then `/login` in an admin channel first.';

/**
 * /voice — toggle the voice assistant in a guild voice channel (typed in its
 * text-in-voice chat). Requires the host Codex ChatGPT login (GPT-Live call).
 */
async function handleVoice({ channel, channelId }) {
	if (!isVoiceModeAvailable()) {
		await channel.send(VOICE_LOGIN_REQUIRED);
		return true;
	}
	if (!isSupportedVoiceChannel(channel)) {
		await channel.send('`/voice` only works in a voice channel’s text chat — it joins/leaves that voice channel.');
		return true;
	}
	const activeId = getActiveVoiceChannelId();
	if (activeId === channelId) {
		// Explicit kick, so hold autojoin off until the user leaves the channel.
		leaveVoice({ suppressAutojoin: true });
		await channel.send(`🔇 Voice assistant left.${sessions.getAutojoin(channelId) ? ' Autojoin stays **on** — I rejoin next time you connect here.' : ''}`);
		return true;
	}
	if (activeId) {
		await channel.send(`Voice assistant is already active in <#${activeId}>. Send \`/voice\` there to stop it first.`);
		return true;
	}
	try {
		// The real channel, not the slash path's interaction-scoped proxy: the
		// session must never outlive the token.
		const realChannel = getClient().channels.cache.get(channelId) || channel;
		await joinVoice(realChannel);
		await channel.send(`🎙️ Voice assistant joined **${resolveChannelName(channel)}** (mode **${sessions.getMode(channelId)}**, agent **${sessions.getAgent(channelId)}**, model **${sessions.getModel(channelId)}**). Just talk — interrupt me any time; tasks run through the channel's agent and their results land here too. Send \`/voice\` again to stop.`);
	} catch (err) {
		log.error('voice join error:', err.message);
		await channel.send(`Voice join failed: ${err.message?.slice(0, 300) || 'unknown'}`);
	}
	return true;
}

/**
 * /autojoin — toggle this voice channel's autojoin policy. Orthogonal to
 * `/voice`: off leaves a connected bot alone, on connects right away if the user
 * is already there.
 */
async function handleAutojoin({ channel, channelId }) {
	if (!isVoiceModeAvailable()) {
		await channel.send(VOICE_LOGIN_REQUIRED);
		return true;
	}
	if (!isSupportedVoiceChannel(channel)) {
		await channel.send('`/autojoin` only works in a voice channel’s text chat — it controls whether I join that voice channel on my own.');
		return true;
	}

	const next = !sessions.getAutojoin(channelId);
	sessions.setAutojoin(channelId, next);
	const name = resolveChannelName(channel);

	if (!next) {
		const stillIn = getActiveVoiceChannelId() === channelId ? ' I stay connected for now — send `/voice` to disconnect me.' : '';
		await channel.send(`🚪 Autojoin **off** for **${name}**.${stillIn}`);
		return true;
	}

	await channel.send(`🚪 Autojoin **on** for **${name}** — I join on my own when you connect here.`);
	clearAutojoinSuppression(channelId); // an explicit enable is an explicit re-arm
	// Real channel, not the proxy (as in handleVoice). No-op unless the user is
	// already there.
	const realChannel = getClient().channels.cache.get(channelId) || channel;
	await maybeAutojoin(realChannel);
	return true;
}

// Switching agents mid-session would break the shared sessionId (Claude UUIDs vs
// Codex thread ids).
const VOICE_AGENT_LOCK = 'Agent switch is locked while the voice assistant is active here — send `/voice` to stop it first.';

// Shared by /claude and /codex — the target agent is the command name sans slash.
// Availability is checked before "already using": claiming the channel runs an
// agent that has since disappeared would be the more misleading answer.
async function handleAgent({ channel, channelId, content, mode, agent }) {
	const target = content.slice(1);
	if (!isAgentAvailable(target, mode)) {
		await channel.send(`${target === 'codex' ? 'Codex' : 'Claude Code'} is not installed or not available in **${mode}** mode.`);
		return true;
	}
	if (agent === target) {
		await channel.send(`This channel is already using **${target}**.`);
		return true;
	}
	if (getActiveVoiceChannelId() === channelId) {
		await channel.send(VOICE_AGENT_LOCK);
		return true;
	}
	if (await rejectIfChannelBusy(channel, channelId)) return true;
	sessions.setAgent(channelId, target);
	await channel.send(`Channel switched to **${target}**. Session reset.`);
	return true;
}

// Set by index.js: running a prompt goes through its message pipeline (batching,
// progress, delivery), which this module cannot depend on.
let promptRunner = null;

const TEXT_ARGUMENT = /^(\/btw|\/model)\s+([\s\S]+)$/;

function quoteBlock(text) {
	const quoted = text.split('\n').map(line => `> ${line}`).join('\n');
	return quoted.length > 1800 ? `${quoted.slice(0, 1800)}…` : quoted;
}

function setPromptRunner(runner) {
	promptRunner = runner;
}

/**
 * /fork <name> <message>: a new thread whose session is a copy of this channel's
 * (sessions.js::forkChannel); the source session is left untouched. From a
 * thread, the fork is a sibling in the same parent: Discord does not nest them.
 */
async function handleFork({ channel, channelId, options }) {
	if (!options?.name || !options?.message) {
		await channel.send('`/fork` needs a thread name and a first message: use the native slash command.');
		return true;
	}
	const isThread = channel.type === ChannelType.PublicThread;
	const parent = isThread ? channel.parent : channel;
	if (parent?.type !== ChannelType.GuildText) {
		await channel.send('`/fork` works in a server text channel or one of its threads.');
		return true;
	}
	if (!sessions.getSession(channelId).sessionId) {
		await channel.send('No session to fork here — use `/thread` for a fresh one.');
		return true;
	}
	// The fork copies the transcript as it is on disk: never mid-turn. Accepted
	// gap: the source FIFO is not held, so a job starting there before the
	// thread's run spawns (a few awaits below) can still overlap the copy.
	if (await rejectIfChannelBusy(channel, channelId)) return true;

	const text = `🍴 Fork of ${isThread ? channel : 'this channel'}:\n${quoteBlock(options.message)}`;
	// From a channel the command's own reply anchors the thread.
	const anchor = await (isThread ? parent.send(text) : channel.send(text));
	if (!anchor) return true;
	const thread = await anchor.startThread({ name: options.name });
	// A thread the user has not joined stays out of their channel list, unlike
	// one they created themselves.
	await thread.members.add(AUTHORIZED_USER_ID).catch(err => log.warn(`Fork thread join failed: ${err.message}`));
	if (!sessions.forkChannel(thread.id, channelId)) {
		await thread.send('The source session was reset meanwhile — nothing to fork. Send a message here to start fresh.');
		return true;
	}
	// Not awaited: the answer lands in the thread, and a slash command must not
	// hold its interaction for the length of a run. Started before any further
	// await so it queues ahead of a message typed in the thread meanwhile.
	promptRunner(thread, options.message).catch(err => log.error('Fork prompt failed:', err.message || err));
	if (isThread) await channel.send(`🍴 Forked into ${thread}`);
	return true;
}

/**
 * /btw <question>: an aside answered in reply, from an ephemeral copy of this
 * channel's session (executor.js), so the session itself never sees it. Queued
 * like any message, so it never copies a turn still being written.
 */
async function handleBtw({ message, channel, channelId, options }) {
	const question = options?.question?.trim();
	if (!question) {
		await channel.send('Usage: `/btw <question>`');
		return true;
	}
	// Text path: the user's message. Slash path: the command's own reply, so the
	// answer does not depend on the interaction token outliving the queue wait.
	// Handed over unawaited, so the run queues before any message typed meanwhile.
	const aside = message || channel.send(question.length > 1900 ? `${question.slice(0, 1900)}…` : question).catch(() => null);
	// In the user turn, not the system prompt, so the prompt cache still matches.
	const prompt = `[/btw side question — this exchange is discarded after your answer: answer it, take no action]\n\n${question}`;
	// Never the slash proxy, whose sends go to the interaction: the same cache
	// lookup as interaction.channel. Not awaited, like /fork.
	const target = message ? message.channel : getClient().channels.cache.get(channelId);
	promptRunner(target, prompt, { aside, ephemeral: true }).catch(err => log.error('Btw prompt failed:', err.message || err));
	await aside;
	return true;
}

/**
 * /compact: the agent replaces this channel's conversation with a summary, same
 * session. Awaited, unlike /btw: on the slash path the outcome is the command's
 * only reply, deferred if slow, since editing a posted message would mark it
 * "(edited)".
 */
async function handleCompact({ message, channel, channelId }) {
	const realChannel = getClient().channels.cache.get(channelId) || channel;
	await promptRunner(realChannel, '/compact', { compact: true, aside: message, replyChannel: message ? null : channel });
	return true;
}

async function handleRestart({ channel }) {
	await channel.send('Restarting claudiscord service...');
	const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
	const cmd = isRoot ? 'systemctl' : 'sudo';
	const args = isRoot ? ['restart', 'claudiscord'] : ['-n', 'systemctl', 'restart', 'claudiscord'];

	execFile(cmd, args, (err) => {
		if (err) {
			log.error('Restart error:', err.message);
			channel.send(`Restart failed: ${err.message}`).catch(() => {});
		}
	});
	return true;
}

/**
 * Single source of truth for slash commands. Fields:
 *   - modes:         allowed channel modes (omit = all). Typing it in another
 *                    mode replies `modeError` instead of falling through.
 *   - helpOnly:      excluded from slash registration and registry dispatch
 *                    (e.g. the `!` shell, matched by prefix before the registry).
 *   - options:       slash-command options, all required strings
 *                    ({ name, description, maxLength? }).
 *   - handler:       ({ message, channel, channelId, content, mode, agent, options })
 *                    => Promise<boolean>.
 */
const COMMANDS = [
	{ name: '/new', help: 'Start a new conversation with the default model', handler: handleNew },
	{
		name: '/model',
		help: 'Change the model for this conversation',
		options: [{ name: 'name', description: 'Codex (astra or sol) or Claude (opus or sonnet)' }],
		handler: handleModel,
	},
	{
		name: '/fork',
		help: 'Fork this channel\'s session into a new thread',
		options: [
			{ name: 'name', description: 'Thread name', maxLength: 100 },
			{ name: 'message', description: 'First message, sent in the forked session' },
		],
		handler: handleFork,
	},
	{
		name: '/btw',
		help: 'Side question on a copy of this channel\'s session, which never sees it',
		options: [{ name: 'question', description: 'The side question' }],
		handler: handleBtw,
	},
	{ name: '/compact', help: 'Summarize this channel\'s conversation to shrink its context', handler: handleCompact },
	{ name: '/stop', help: 'Stop the prompt currently running in this channel', handler: handleStop },
	{ name: '/status', help: 'Show mode, agent, model, context usage and runtime status', handler: handleStatus },
	{ name: '/usage', help: 'Show Claude and Codex usage for the current mode', handler: handleUsage },
	{ name: '/version', help: 'Show the Claude and Codex CLI versions', handler: handleVersion },
	{ name: '/skills', help: 'List each agent\'s skills (admin + sandbox)', handler: handleSkills },
	{ name: '/login', help: 'Refresh current agent login via a Discord-friendly link', handler: handleLogin },
	{ name: '/jobs', help: 'List all scheduled jobs (admin + sandbox)', handler: handleJobs },
	{ name: '/clean', help: 'Delete the received files (admin + sandbox)', handler: handleClean },
	{ name: '/git', help: 'Set this channel\'s git repository (used by /diff)', handler: handleGit },
	{ name: '/diff', help: 'Show the uncommitted changes of this channel\'s repository', handler: handleDiff },
	{ name: '/admin', help: 'Switch this channel to admin mode (host)', handler: handleAdmin },
	{ name: '/sandbox', help: 'Switch this channel to sandbox mode (container)', handler: handleSandbox },
	{ name: '/claude', help: 'Use Claude for this channel', handler: handleAgent },
	{ name: '/codex', help: 'Use Codex for this channel', handler: handleAgent },
	{ name: '/voice', help: 'Toggle the voice assistant in this voice channel (join/leave)', handler: handleVoice },
	{ name: '/autojoin', help: 'Toggle autojoin for this voice channel (join on my own when you connect)', handler: handleAutojoin },
	{ name: '!<command>', help: 'Execute a shell command (host if admin, container if sandbox)', helpOnly: true },
	{ name: '/upgrade', help: 'Update sandbox container packages (Claude and Codex follow the host install)', modes: ['sandbox'], modeError: '`/upgrade` is only available in sandbox mode.', handler: handleUpgrade },
	{ name: '/restart', help: 'Restart the claudiscord service', modes: ['admin'], modeError: '`/restart` is only available in admin mode.', handler: handleRestart },
];

/**
 * Handle special commands. Returns true if the message was a command.
 * The caller has already confirmed the message comes from the authorized user.
 */
async function handleCommand(message) {
	const content = message.content.trim();
	const channel = message.channel;
	const channelId = channel.id;
	const mode = sessions.getMode(channelId);
	const agent = sessions.getAgent(channelId);

	if (await finishPendingLogin(channel, content)) return true;
	// `isCommand` is what tells a repository path from a slash command, since both
	// start with a slash.
	if (await finishPendingDepotPath(channel, content, isCommand)) return true;

	// Shell: !<command> — runs in host (admin mode) or container (sandbox mode)
	if (content.startsWith('!')) {
		const command = content.slice(1).trim();
		if (!command) return false;
		return handleShell(channel, mode, command);
	}
	const match = content.match(TEXT_ARGUMENT);
	if (match) {
		const [, name, value] = match;
		const options = name === '/btw' ? { question: value } : { name: value };
		return runCommand({ channel, channelId, name, mode, agent, message, options });
	}

	// Registry dispatch (single source of truth, shared with the slash path via
	// runCommand). An unknown command → runCommand returns false → the message is
	// handled as a normal prompt.
	return runCommand({ channel, channelId, name: content, mode, agent, message });
}

/** Whether `name` is a dispatchable command, `!shell` included. */
function isCommand(name) {
	return name.startsWith('!') || TEXT_ARGUMENT.test(name) || COMMANDS.some(c => !c.helpOnly && c.name === name);
}

/**
 * Registry dispatch: mode-gate + lookup + handler call. Touches only
 * `channel.send`, so any transport can drive it. False when `name` is not a
 * registered command (text path: fall through to a normal prompt).
 */
async function runCommand({ channel, channelId, name, mode, agent, message, options }) {
	const cmd = COMMANDS.find(c => !c.helpOnly && c.name === name);
	if (!cmd) return false;
	if (cmd.modes && !cmd.modes.includes(mode)) {
		await channel.send(cmd.modeError);
		return true;
	}
	return cmd.handler({ message, channel, channelId, content: name, mode, agent, options });
}

/**
 * Slash-command entry point. The adapter (index.js) owns the interaction plumbing
 * and calls this with the resolved channel and command name (leading slash
 * included). Same mode gating as handleCommand, but keyed on the name.
 */
async function dispatchSlashCommand({ channel, channelId, name, options }) {
	// A native command never passes through handleCommand, so a `/git` question
	// left open would still be waiting and would swallow the next plain message.
	if (name !== '/git') cancelPendingDepotPath(channelId);
	const mode = sessions.getMode(channelId);
	const agent = sessions.getAgent(channelId);

	const handled = await runCommand({ channel, channelId, name, mode, agent, message: null, options });
	if (!handled) await channel.send('Unknown command.');
}

/**
 * Neutral metadata for transports that register native commands. Excludes
 * `helpOnly` entries. `name` keeps its leading slash — the registry's canonical
 * identifier.
 */
function getRegisteredCommands() {
	return COMMANDS
		.filter(c => !c.helpOnly && c.name.startsWith('/'))
		.map(c => ({ name: c.name, help: c.help, options: c.options }));
}

module.exports = { handleCommand, dispatchSlashCommand, getRegisteredCommands, setPromptRunner };
