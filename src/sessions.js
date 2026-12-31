const fs = require('fs');
const {
	ADMIN_SESSIONS_FILE,
	VALID_AGENTS,
	CHANNEL_DEFAULT_AGENT,
	AGENT_MODELS,
} = require('./config');
const log = require('./logger');

/**
 * sessions.json shape:
 * {
 *   "channels": {
 *     "<channelId>": {
 *       "mode": "admin"|"sandbox",
 *       "agent": "claude"|"codex",
 *       "model": null | "<short model name>",
 *       "sessionId": "<uuid>",
 *       "autojoin": true|false,
 *       "depotPath": null | "<git repository root>",
 *       "forkFrom": null | "<source session id>",
 *       "lastName": "..."
 *     }
 *   }
 * }
 *
 * A channelId covers DM, guild text and voice channels alike.
 *
 * sessionId is allocated by the agent and emitted in its JSON output; the
 * executor persists it after the first spawn, including on error.
 *
 * forkFrom: set by /fork on a thread with no session yet; its first run forks
 * that session instead of opening a fresh one, then the thread keeps its own id.
 *
 * autojoin: per-voice-channel policy, see src/voice.js.
 */

/** @type {Map<string, {mode?: string, agent?: string, model?: string|null, sessionId?: string, autojoin?: boolean, lastName?: string}>} */
const channels = new Map();

// In-memory only. Gates the one-time thread-starter injection against the race
// where concurrent first-turn messages all see a null sessionId.
const starterClaimed = new Set();

/**
 * Notified whenever a channel loses its agent session. Injected by index.js:
 * reacting to it means touching the jobs store and Discord, neither of which
 * this module may depend on. Fire-and-forget — every caller below is
 * synchronous and must stay so, so the observer owns its errors.
 */
let sessionClearedHandler = null;

function onSessionCleared(handler) {
	sessionClearedHandler = handler;
}

function fireSessionCleared(channelId, reason) {
	if (!sessionClearedHandler) return;
	try {
		sessionClearedHandler(channelId, reason);
	} catch (err) {
		log.error(`sessionCleared handler failed for channel ${channelId}:`, err.message);
	}
}

/**
 * Single choke point for dropping a channel's agent session — /new and a mode or
 * agent switch both land here. Going through one
 * function is what makes the observer exhaustive: a future command that resets
 * a session cannot forget to notify it. Persists first, so the observer never
 * sees a state that is not on disk yet.
 */
function dropSession(entry, channelId, reason) {
	const had = Boolean(entry.sessionId);
	entry.sessionId = null;
	entry.model = null;
	entry.context = null;
	entry.forkFrom = null;
	starterClaimed.delete(channelId);
	persist();
	if (had) fireSessionCleared(channelId, reason);
}

function load() {
	try {
		const raw = fs.readFileSync(ADMIN_SESSIONS_FILE, 'utf8');
		const data = JSON.parse(raw);
		if (data && data.channels && typeof data.channels === 'object') {
			for (const [id, entry] of Object.entries(data.channels)) {
				if (!entry || typeof entry !== 'object') continue;
				const mode = entry.mode === 'sandbox' ? 'sandbox' : 'admin';
				// An entry without an agent predates ensureChannel() stamping one:
				// back then the default was always Claude, so its session id is a
				// Claude one whatever this host's current default is.
				const agent = VALID_AGENTS.includes(entry.agent) ? entry.agent : 'claude';
				let sessionId = typeof entry.sessionId === 'string' ? entry.sessionId : null;
				// Legacy: a false bit means that UUID may never have been created.
				if (entry.sessionStarted === false) sessionId = null;
				// Rebuilt field by field, not spread: a new persisted field must be
				// added here too or it is silently dropped on the next boot.
				channels.set(id, {
					mode,
					agent,
					model: validModel(agent, entry.model) ? entry.model : null,
					sessionId,
					autojoin: entry.autojoin === true,
					lastName: typeof entry.lastName === 'string' ? entry.lastName : null,
					context: entry.context || null,
					depotPath: typeof entry.depotPath === 'string' ? entry.depotPath : null,
					diffGistId: typeof entry.diffGistId === 'string' ? entry.diffGistId : null,
					forkFrom: typeof entry.forkFrom === 'string' ? entry.forkFrom : null,
				});
			}
		}
		log.info(`Loaded ${channels.size} channel session(s)`);
	} catch (err) {
		if (err.code !== 'ENOENT') log.warn('Failed to load sessions:', err.message);
	}
}

function persist() {
	const obj = { channels: Object.fromEntries(channels) };
	const tmp = ADMIN_SESSIONS_FILE + '.tmp';
	fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
	fs.renameSync(tmp, ADMIN_SESSIONS_FILE);
}

// New entries record the agent explicitly. CHANNEL_DEFAULT_AGENT depends on
// which CLIs are installed, so an entry that omitted it would be re-read under a
// different default once that changes — pairing one agent's session id with the
// other agent.
function ensureChannel(channelId) {
	if (!channels.has(channelId)) channels.set(channelId, { agent: CHANNEL_DEFAULT_AGENT });
	return channels.get(channelId);
}

/**
 * Snapshot a parent channel's mode/agent onto a thread. Idempotent, so the
 * inheritance is a one-off at first contact, not a live link.
 */
function ensureFromParent(channelId, parentId) {
	if (channels.has(channelId)) return;
	const parent = parentId ? channels.get(parentId) : null;
	channels.set(channelId, {
		mode: parent?.mode === 'sandbox' ? 'sandbox' : 'admin',
		agent: VALID_AGENTS.includes(parent?.agent) ? parent.agent : CHANNEL_DEFAULT_AGENT,
		sessionId: null,
		// Threads are never voice channels; kept for a uniform entry shape.
		autojoin: false,
		lastName: null,
		context: null,
	});
	persist();
	log.info(`Thread ${channelId} inherited config from parent ${parentId || '<none>'}`);
}

/**
 * Set up a /fork thread from its source channel: same mode, agent, model and repository,
 * and the source session to fork on the first run. Returns false when the source
 * has no session to fork.
 */
function forkChannel(channelId, sourceId) {
	const source = channels.get(sourceId);
	if (!source?.sessionId) return false;
	channels.set(channelId, {
		mode: source.mode === 'sandbox' ? 'sandbox' : 'admin',
		agent: VALID_AGENTS.includes(source.agent) ? source.agent : CHANNEL_DEFAULT_AGENT,
		sessionId: null,
		model: source.model,
		forkFrom: source.sessionId,
		autojoin: false,
		lastName: null,
		context: source.context || null,
		depotPath: source.depotPath || null,
	});
	persist();
	log.info(`Thread ${channelId} forks session ${source.sessionId} of ${sourceId}`);
	return true;
}

function getForkFrom(channelId) {
	return channels.get(channelId)?.forkFrom || null;
}

/**
 * Claim the one-time thread-starter injection. Returns true exactly once per
 * process. Synchronous, so it can gate the injection before any `await`.
 */
function claimStarter(channelId) {
	if (starterClaimed.has(channelId)) return false;
	starterClaimed.add(channelId);
	return true;
}

function getMode(channelId) {
	const entry = channels.get(channelId);
	return entry?.mode || 'admin';
}

function setMode(channelId, mode) {
	if (mode !== 'admin' && mode !== 'sandbox') throw new Error(`Invalid mode: ${mode}`);
	const entry = ensureChannel(channelId);
	if (entry.mode === mode) return;
	entry.mode = mode;
	// The repository path names a filesystem the channel just left: the same
	// path in the other environment is another directory, or none.
	entry.depotPath = null;
	persist();
	log.info(`Channel ${channelId} mode set to: ${mode}`);
}

function getAgent(channelId) {
	const entry = channels.get(channelId);
	const agent = entry?.agent;
	return VALID_AGENTS.includes(agent) ? agent : CHANNEL_DEFAULT_AGENT;
}

function setAgent(channelId, agent) {
	if (!VALID_AGENTS.includes(agent)) throw new Error(`Invalid agent: ${agent}`);
	const entry = ensureChannel(channelId);
	if (entry.agent === agent) return;
	entry.agent = agent;
	dropSession(entry, channelId, 'agent switch');
	log.info(`Channel ${channelId} agent set to: ${agent}; session cleared`);
}

function validModel(agent, name) {
	return typeof name === 'string' && Object.hasOwn(AGENT_MODELS[agent].ids, name);
}

function getModel(channelId) {
	return channels.get(channelId)?.model || AGENT_MODELS[getAgent(channelId)].default;
}

function setModel(channelId, name) {
	const agent = getAgent(channelId);
	if (!validModel(agent, name)) return false;
	if (getModel(channelId) !== name) {
		ensureChannel(channelId).model = name === AGENT_MODELS[agent].default ? null : name;
		persist();
	}
	return true;
}

function getAutojoin(channelId) {
	return channels.get(channelId)?.autojoin === true;
}

function setAutojoin(channelId, on) {
	const entry = ensureChannel(channelId);
	const next = on === true;
	if (entry.autojoin === next) return;
	entry.autojoin = next;
	persist();
	log.info(`Channel ${channelId} autojoin set to: ${next}`);
}

function listAutojoinChannelIds() {
	const out = [];
	for (const [channelId, entry] of channels.entries()) {
		if (entry.autojoin === true) out.push(channelId);
	}
	return out;
}

/** Non-allocating read of the channel's active agent session. */
function getSession(channelId) {
	const entry = channels.get(channelId);
	return {
		sessionId: typeof entry?.sessionId === 'string' ? entry.sessionId : null,
	};
}

function setSessionId(channelId, sessionId) {
	if (typeof sessionId !== 'string' || !sessionId) return;
	const entry = ensureChannel(channelId);
	if (entry.sessionId === sessionId) return;
	entry.sessionId = sessionId;
	entry.forkFrom = null;
	starterClaimed.delete(channelId);
	persist();
	log.info(`Channel ${channelId} session set to: ${sessionId}`);
}

/**
 * Record the conversation size the turn that just finished reported — a
 * snapshot, replaced each turn, not an accumulation. Persisted so it survives a
 * restart alongside the conversation it describes. A Claude compaction omits
 * `limit`, which keeps the last known one.
 */
function setContext(channelId, context) {
	if (!context) return;
	const entry = ensureChannel(channelId);
	entry.context = { ...entry.context, ...context };
	persist();
}

function getContext(channelId) {
	return channels.get(channelId)?.context || null;
}

/**
 * The git repository `/diff` reports on for this channel, set by `/git`. Channel
 * configuration, not conversation state: `/new` and an agent switch leave it
 * alone (a mode switch drops it, see setMode). It is only a repository root —
 * the agent still runs from its environment's home.
 */
function getDepotPath(channelId) {
	return channels.get(channelId)?.depotPath || null;
}

function setDepotPath(channelId, depotPath) {
	const entry = ensureChannel(channelId);
	const next = typeof depotPath === 'string' && depotPath ? depotPath : null;
	if (entry.depotPath === next) return;
	entry.depotPath = next;
	persist();
	log.info(`Channel ${channelId} depot path set to: ${next}`);
}

/**
 * The gist `/diff` rewrites for this channel, so its reports keep reusing one
 * gist instead of leaving a new one behind on every run. Unlike `depotPath` it
 * survives a mode switch: it names an output, not a filesystem.
 */
function getDiffGistId(channelId) {
	return channels.get(channelId)?.diffGistId || null;
}

function setDiffGistId(channelId, gistId) {
	const entry = ensureChannel(channelId);
	const next = typeof gistId === 'string' && gistId ? gistId : null;
	if (entry.diffGistId === next) return;
	entry.diffGistId = next;
	persist();
}

function setLastName(channelId, name) {
	const entry = ensureChannel(channelId);
	if (entry.lastName === name) return;
	entry.lastName = name;
	persist();
}

function clearChannel(channelId) {
	const entry = channels.get(channelId);
	if (!entry) return;
	dropSession(entry, channelId, 'session reset');
}

function listChannelIds() {
	return Array.from(channels.keys());
}

function removeChannel(channelId) {
	if (!channels.delete(channelId)) return false;
	starterClaimed.delete(channelId);
	persist();
	// Unconditional, unlike dropSession: the channel itself is gone, so its
	// non-isolated jobs are undeliverable whether or not a session was live.
	fireSessionCleared(channelId, 'channel removed');
	return true;
}

module.exports = {
	load,
	onSessionCleared,
	ensureFromParent,
	forkChannel,
	getForkFrom,
	claimStarter,
	getMode,
	setMode,
	getAgent,
	setAgent,
	getModel,
	setModel,
	getAutojoin,
	setAutojoin,
	listAutojoinChannelIds,
	getSession,
	setSessionId,
	setContext,
	getContext,
	getDepotPath,
	setDepotPath,
	getDiffGistId,
	setDiffGistId,
	setLastName,
	clearChannel,
	listChannelIds,
	removeChannel,
};
