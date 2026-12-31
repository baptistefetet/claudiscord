const { ChannelType } = require('discord.js');
const { Readable } = require('stream');
const { performance } = require('perf_hooks');
const { OpusEncoder } = require('@discordjs/opus');
const {
	joinVoiceChannel,
	entersState,
	createAudioPlayer,
	createAudioResource,
	VoiceConnectionStatus,
	NoSubscriberBehavior,
	EndBehaviorType,
	StreamType,
} = require('@discordjs/voice');
const config = require('./config');
const log = require('./logger');
const sessions = require('./sessions');
const { executePrompt } = require('./executor');
const { isBusy } = require('./queue');
const { getSystemPrompt, getLiveInstructions } = require('./prompts');
const { openLiveCall, hasHostCodexLogin } = require('./live');
const scheduler = require('./scheduler');
const { getClient, sendChunked, resolveChannelName, startProgressReporter } = require('./discord');

/**
 * Voice assistant: a GPT-Live call (src/live.js) holds the spoken conversation,
 * full duplex, and delegates every real task here. A delegation is one
 * executePrompt through the channel FIFO, session keyed by the voice channel's own
 * id (shared with its text-in-voice chat). Its result goes to the chat and back to
 * the call, which says the gist of it.
 */

// Silent progress context is for "where are you at?" questions, not a live feed.
const PROGRESS_MIN_INTERVAL_MS = 5000;
// Past this, the call is told the rest is in the chat instead of receiving it.
const MAX_SPOKEN_RESULT_CHARS = 2000;
// The call words a follow-up without the previous result; the backend has it.
const OVERLAP_NOTE = '[Requested by voice before the result of the previous task was known: '
	+ 'it may correct or refine it. Take that result into account; do not repeat it.]';
// A held batch waits this long for more fragments once the user is silent…
const DELEGATION_GRACE_MS = 1000;
// …and never longer than this after its first delegation.
const DELEGATION_MAX_HOLD_MS = 10_000;
const MERGED_NOTE = 'Merged into an earlier request that has not started yet; its result covers this one.';
const RESENT_NOTE = 'Repeats a request already delegated since the user last spoke; not run again.';
// A result spoken while a later request is pending sounds like it overrules that request.
const OUTDATED_NOTE = 'A later request is still pending: wherever it changes this result, present that part as being changed, not as the final state. Do not ask a question that request already answers: say it is being handled.';
const NO_ACTION = 'VOICE_NO_ACTION';
// The agent also answers it to explicit delegations once it has seen it in the session.
const NO_ACTION_RESULT = 'No action needed.';
const FOLLOWUP_NOTE = `[The user spoke during or right after a voice task. Handle any new request in <input> using the conversation as context. That task's result is being said aloud even if <transcript_delta> does not show it yet: do not repeat it. If <input> only acknowledges, chats or asks something already answered aloud, take no action and reply exactly ${NO_ACTION}.]`;
const GREETING_NOTE = 'The call just started: greet the user in one short sentence, without saying your name.';
// Transcript sent with a delegation, oldest part dropped first (Codex caps it at 4 KB).
const TRANSCRIPT_MAX_CHARS = 4000;

let active = null;
// `active` cannot serialize joins on its own: it is assigned only at the end of
// connectAndStart, after up to 15 s of entersState. Guards that window.
let joining = null;

function isVoiceModeAvailable() {
	return hasHostCodexLogin();
}

function isSupportedVoiceChannel(channel) {
	return channel?.type === ChannelType.GuildVoice;
}

function getActiveVoiceChannelId() {
	return active ? active.channelId : null;
}

async function postToChat(session, text, files) {
	// Re-resolve from cache: the session outlives any interaction-scoped proxy.
	try {
		const channel = getClient().channels.cache.get(session.channelId);
		if (channel) await sendChunked(channel, text, undefined, files);
	} catch (err) {
		log.warn('voice chat post failed:', err.message);
	}
}

/** Re-armed on each user turn; suspended while delegated work is pending. */
function resetIdleTimer(session) {
	clearTimeout(session.idleTimer);
	if (session.pending > 0) return;
	session.idleTimer = setTimeout(() => {
		if (active !== session) return;
		log.info('voice: leaving after inactivity');
		postToChat(session, '🔇 Voice assistant left after inactivity.');
		leaveVoice();
	}, config.VOICE_IDLE_TIMEOUT_MS);
}

function buildVoiceSystemPrompt(session) {
	return getSystemPrompt({
		botName: session.botName,
		userName: session.userName,
		mode: sessions.getMode(session.channelId),
		channelId: session.channelId,
		channelName: session.channelName,
		isDM: false,
		channelAgent: sessions.getAgent(session.channelId),
		voice: true,
	});
}

/* ------------------------------------------------------------------ output */

const SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);
const PREBUFFER_FRAMES = 20;
const MAX_QUEUED_FRAMES = 50;
const END_SILENT_FRAMES = 20;
const MAX_PAUSE_FILL_FRAMES = 10;

function sequenceDistance(sequence, reference) {
	return (sequence - reference + 0x10000) & 0xffff;
}

// RFC 6716 §3.1–3.2: Discord consumes exactly 20 ms per Opus packet.
function opusDurationMs(packet) {
	if (!packet.length) return 0;
	const config = packet[0] >> 3;
	const frameMs = config >= 16 ? 2.5 * 2 ** (config & 3)
		: config >= 12 ? 10 * 2 ** (config & 1) : [10, 20, 40, 60][config & 3];
	const code = packet[0] & 3;
	return frameMs * (code === 0 ? 1 : code === 3 ? (packet[1] || 0) & 63 : 2);
}

/** Decode in sequence for activity detection only; Discord still receives the original Opus. */
class OpusActivity {
	constructor(onPacket, onError) {
		this.onPacket = onPacket;
		this.onError = onError;
		this.pending = new Map();
	}

	receive(packet) {
		const { sequenceNumber, ssrc } = packet.header;
		const distance = sequenceDistance(sequenceNumber, this.nextSequence);
		if (ssrc !== this.ssrc || (distance < 0x8000 && distance >= MAX_QUEUED_FRAMES)) {
			this.close();
			this.ssrc = ssrc;
			this.nextSequence = sequenceNumber;
			this.decoder = new OpusEncoder(48000, 1);
		}
		if (sequenceDistance(sequenceNumber, this.nextSequence) >= 0x8000 || this.pending.has(sequenceNumber)) return;
		if (!this.latest || sequenceDistance(sequenceNumber, this.latest.sequence) < 0x8000) {
			this.latest = { ssrc, sequence: sequenceNumber };
		}
		this.pending.set(sequenceNumber, { packet, at: performance.now() });
		this.flush();
	}

	flush() {
		clearTimeout(this.timer);
		while (this.pending.size) {
			const entry = this.pending.get(this.nextSequence);
			if (!entry) {
				const wait = this.pending.values().next().value.at + 60 - performance.now();
				if (wait > 0) { this.timer = setTimeout(() => this.flush(), wait); return; }
			}
			try {
				const pcm = this.decoder.decode(entry?.packet.payload || SILENCE_FRAME);
				if (entry) {
					entry.packet.silent = true;
					for (let i = 0; i < pcm.length; i += 2) {
						if (Math.abs(pcm.readInt16LE(i)) > 64) { entry.packet.silent = false; break; }
					}
				}
			} catch (err) {
				this.onError(err);
				if (entry) entry.packet.silent = false;
			}
			this.pending.delete(this.nextSequence);
			this.nextSequence = (this.nextSequence + 1) & 0xffff;
			if (entry) this.onPacket(entry.packet);
		}
	}

	close() {
		clearTimeout(this.timer);
		this.pending.clear();
		this.decoder = null;
		this.ssrc = null;
		this.latest = null;
	}
}

/** Plays ordered OpusActivity packets; HWM 0 keeps reads paced by Discord's 20 ms clock. */
class RtpOutput extends Readable {
	constructor(packet) {
		super({ objectMode: true, highWaterMark: 0 });
		this.ssrc = packet.header.ssrc;
		this.nextSequence = packet.header.sequenceNumber;
		this.packets = new Map();
		this.prefill = PREBUFFER_FRAMES;
		this.silentFrames = 0;
		this.pauseFill = this.pauseAdded = 0;
		this.finished = false;
		this.lastAt = performance.now();
		this.missing = this.lost = 0;
	}

	receive(packet) {
		if (this.finished || this.destroyed) return;
		const sequence = packet.header.sequenceNumber;
		if (sequenceDistance(sequence, this.nextSequence) >= MAX_QUEUED_FRAMES) {
			this.packets.clear();
			this.nextSequence = sequence;
			this.prefill = PREBUFFER_FRAMES;
			this.silentFrames = 0;
			this.pauseFill = 0;
		}
		this.lastAt = performance.now();
		this.packets.set(sequence, packet);
	}

	_read() {
		if (this.finished) return;
		if (!this.packets.size && performance.now() - this.lastAt >= 1000) return this.finish('timeout');
		if (this.prefill > 0) {
			this.prefill--;
			this.push(SILENCE_FRAME);
			return;
		}
		const packet = this.packets.get(this.nextSequence);
		if (!packet) {
			this.missing++;
			// A later sequence proves a loss. An empty queue may only be late: keep its place.
			if (this.packets.size) {
				this.lost++;
				this.nextSequence = (this.nextSequence + 1) & 0xffff;
			}
			this.push(SILENCE_FRAME);
			return;
		}
		// Rebuild the reserve inside a decoded pause, before playing its next source packet.
		if (packet.silent && this.silentFrames >= 2 && this.pauseFill < MAX_PAUSE_FILL_FRAMES
			&& this.packets.size < PREBUFFER_FRAMES) {
			this.pauseFill++;
			this.pauseAdded++;
			this.push(SILENCE_FRAME);
			return;
		}
		if (!packet.silent) this.pauseFill = 0;
		this.packets.delete(this.nextSequence);
		this.nextSequence = (this.nextSequence + 1) & 0xffff;
		this.silentFrames = packet.silent ? this.silentFrames + 1 : 0;
		this.push(packet.payload);
		if (this.silentFrames >= END_SILENT_FRAMES
			&& [...this.packets.values()].every(queued => queued.silent)) this.finish('silence');
	}

	finish(reason) {
		this.finished = true;
		this.endReason = reason;
		this.packets.clear();
		this.push(null);
	}

	_destroy(error, callback) {
		this.packets.clear();
		callback(error);
	}
}

/** Relay original 20 ms Opus packets after activity detection. */
function playOutput(session, packet) {
	const { sequenceNumber, ssrc } = packet.header;
	if (opusDurationMs(packet.payload) !== 20) {
		log.error('voice: unsupported RTP Opus packet duration');
		leaveVoice();
		return;
	}
	const previous = session.outputRtp;
	const newer = !previous || previous.ssrc !== ssrc
		|| (sequenceDistance(sequenceNumber, previous.sequence) > 0 && sequenceDistance(sequenceNumber, previous.sequence) < 0x8000);
	if (session.output && session.output.stream.ssrc !== ssrc) stopOutput(session, 'source-change');
	if (session.output?.stream.finished) session.output = null;
	if (!session.output && !newer) return;
	if (newer) session.outputRtp = { ssrc, sequence: sequenceNumber };
	if (!session.output) {
		if (packet.silent) return;
		const stream = new RtpOutput(packet);
		const output = { stream };
		output.resource = createAudioResource(stream, { inputType: StreamType.Opus, metadata: output });
		session.output = output;
		session.player.play(output.resource);
	}
	session.output.stream.receive(packet);
}

function reportOutput(oldState, newState) {
	const output = oldState.resource?.metadata;
	if (!output) return;
	const stream = output.stream;
	const reason = newState.resource ? 'replaced' : output.endReason || stream.endReason || 'idle';
	log.info(`voice output RTP: end=${reason}; missing=${stream.missing * 20} ms; lost=${stream.lost}; pause_added=${stream.pauseAdded * 20} ms`);
}

/** Barge-in: drop the whole playback path, including a burst still playing out. */
function stopOutput(session, reason = 'barge-in') {
	// Pending packets still need decoding, but must not restart interrupted playback.
	if (session.outputActivity.latest) session.outputRtp = session.outputActivity.latest;
	const output = session.player?.state.resource?.metadata;
	if (output) output.endReason = reason;
	session.output?.stream.destroy();
	session.output = null;
	session.player?.stop(true);
}

/* -------------------------------------------------------------- delegation */

/**
 * GPT-Live delegates while the user is still talking: fragments cut mid-word,
 * the same request re-sent with more words. Delegations of one call therefore
 * form a batch, held until the user's turn ends (see armDispatch), then queued,
 * and still merged into until the batch reaches the head of the FIFO. Like a
 * steered Codex handoff, the batch's first delegation carries its result.
 * GPT-Live also re-sends a request on its own once it started (typically when an
 * earlier result seems to contradict it): until the next user turn, a delegation
 * repeating an earlier one word for word is dropped.
 */
function handleDelegation(session, call, event) {
	const id = event.item?.id;
	const text = (event.item?.content || [])
		.filter(part => part.type === 'input_text')
		.map(part => part.text)
		.join('')
		.trim();
	log.info(`voice delegation [${id}]: ${text}`);
	if (!id || !text) return;
	acceptDelegation(session, call, id, text);
}

function speechKey(text) {
	return text.toLowerCase().replace(/[\p{P}\s]+/gu, ' ').trim();
}

function acceptDelegation(session, call, id, text) {
	const turn = session.userTurn;
	const key = text.replace(/\s+/g, ' ');
	const spoken = speechKey(text);
	if (turn?.forwarded || session.delegated.has(key)) {
		if (turn?.forwarded) session.recoveredTexts.add(spoken);
		call.appendContext(id, 'commentary', RESENT_NOTE);
		return;
	}
	// An old hand-off can cross into another turn. Wait for its transcript to
	// distinguish an intentional repeat from a replay of the recovered speech.
	if (spoken && Array.from(session.recoveredTexts).some(previous => previous.startsWith(spoken))) {
		if (turn?.text === null) {
			turn.repeats.set(id, text);
			return;
		}
		if (!speechKey(turn?.text || '').startsWith(spoken)) {
			call.appendContext(id, 'commentary', RESENT_NOTE);
			return;
		}
	}
	session.delegated.add(key);
	queueVoiceRequest(session, call, id, text);
}

function queueVoiceRequest(session, call, id, text) {
	const batch = session.batch;
	if (batch?.call !== call) {
		openBatch(session, call, id, text);
		return;
	}
	if (!batch.id) batch.id = id;
	else if (id) call.appendContext(id, 'commentary', MERGED_NOTE);
	if (!id) {
		batch.text += `\n${text}`;
		batch.turn = session.userTurns;
		armDispatch(session);
		return;
	}
	// An extension (or equal text) replaces the batch's, a prefix is a re-send.
	// Compared without whitespace: the join below adds a space within a user turn,
	// even inside a split word, which a complete re-send then repairs. Another
	// turn is another sentence: it gets its own line.
	const before = batch.text.replace(/\s+/g, '');
	const added = text.replace(/\s+/g, '');
	if (added.startsWith(before)) batch.text = text;
	else if (before.startsWith(added)) return;
	else batch.text = `${batch.text}${batch.turn === session.userTurns ? ' ' : '\n'}${text}`;
	if (added !== before) batch.turn = session.userTurns;
	// A held batch is echoed whole when queued.
	if (!batch.queued) armDispatch(session);
	else if (added !== before) postToChat(session, `🎙️ ${text}`);
}

function openBatch(session, call, id, text) {
	const { channelId } = session;
	session.batch = {
		call,
		id,
		text,
		// Captured like a text batch: executePrompt refuses it if the channel changed meanwhile.
		agent: sessions.getAgent(channelId),
		mode: sessions.getMode(channelId),
		overlap: session.latest?.call === call,
		deadline: Date.now() + DELEGATION_MAX_HOLD_MS,
		timer: null,
		queued: false,
		turn: session.userTurns, // user turn of its latest delegation
	};
	session.latest = session.batch;
	session.pending++;
	clearTimeout(session.idleTimer);
	armDispatch(session);
}

/**
 * (Re)schedule the held batch: DELEGATION_GRACE_MS after the latest delegation
 * or end of user turn, none while the user speaks, and never past its deadline
 * (a user turn whose end never arrives).
 */
function armDispatch(session) {
	const batch = session.batch;
	if (!batch || batch.queued) return;
	clearTimeout(batch.timer);
	const left = batch.deadline - Date.now();
	const wait = session.userTurn?.text === null ? left : Math.min(DELEGATION_GRACE_MS, left);
	batch.timer = setTimeout(() => dispatchBatch(session, batch), wait);
}

function dispatchBatch(session, batch) {
	if (batch.queued) return;
	batch.queued = true;
	clearTimeout(batch.timer);
	const { channelId } = session;
	const { call } = batch;
	if (batch.id) postToChat(session, `🎙️ ${batch.text}`);
	if (batch.id && isBusy(channelId)) {
		call.appendContext(batch.id, 'commentary', 'Queued behind another task running on this channel; starts when it ends.');
	}

	// Same live activity line as text channels, without the typing indicator.
	const channel = getClient().channels.cache.get(channelId);
	const chatProgress = channel ? startProgressReporter(channel, { typing: false }) : null;
	let lastProgress = 0;
	const onProgress = (progress) => {
		if (progress?.summary?.trim() === NO_ACTION) return;
		chatProgress?.update(progress);
		if (!progress?.summary || Date.now() - lastProgress < PROGRESS_MIN_INTERVAL_MS) return;
		lastProgress = Date.now();
		call.appendContext(batch.id, 'commentary', `In progress: ${progress.summary.slice(0, 300)}`);
	};
	// A closed call ignores the append; the chat still gets the result.
	const speakResult = (result) => {
		const later = session.latest;
		if (later !== batch && later?.call === call && later.id) call.appendContext(batch.id, 'commentary', OUTDATED_NOTE);
		const spoken = result.length > MAX_SPOKEN_RESULT_CHARS
			? `${result.slice(0, MAX_SPOKEN_RESULT_CHARS)}… (the rest is in the chat)`
			: result;
		call.appendContext(batch.id, 'speakable', spoken);
		session.resultCall = call;
	};

	// Called at the head of the queue: closes the batch and takes the transcript.
	// Held by reference: a call reset swaps in a new one, this batch keeps its own.
	// A turn still being spoken at that point goes with the next delegation.
	const { transcript } = session;
	const take = () => {
		if (session.batch === batch) session.batch = null;
		const prompt = renderDelegation(batch.text, transcript.splice(0).join('\n'));
		if (!batch.id) return `${FOLLOWUP_NOTE}\n\n${prompt}`;
		return batch.overlap ? `${OVERLAP_NOTE}\n\n${prompt}` : prompt;
	};
	executePrompt(batch.agent, batch.mode, take, {
		channelId,
		systemPrompt: buildVoiceSystemPrompt(session),
		onProgress,
	})
		.finally(() => {
			if (session.latest === batch) session.latest = null;
		})
		.then(async (result) => {
			const dismissed = result.result?.trim() === NO_ACTION;
			if (dismissed && !result.files.length) {
				// An explicit delegation still expects its result.
				if (batch.id) speakResult(NO_ACTION_RESULT);
				return;
			}
			const reply = dismissed ? '' : result.result || (result.files.length ? '' : 'Empty reply.');
			chatProgress?.clear();
			// Spoken first: the FIFO is already released, so the next run could finish
			// during the chat post.
			speakResult(reply || 'Files sent in the chat.');
			await postToChat(session, reply, result.files);
		})
		.catch(async (err) => {
			// `/stop` answers in the chat for itself.
			if (err.code === 'CANCELLED') {
				speakResult('The task was stopped by the user.');
				return;
			}
			log.error('voice delegation error:', err.message || err);
			const message = err.message?.slice(0, 300) || 'unknown';
			speakResult(`The task failed: ${message}`); // first, as on success
			await postToChat(session, `Voice task failed: ${message}`);
		})
		.finally(() => {
			chatProgress?.clear();
			session.pending--;
			if (active === session) resetIdleTimer(session);
			try {
				scheduler.reloadJobs(); // the agent may have edited a jobs file; mirrors index.js
			} catch (err) {
				log.error('voice: jobs reload failed:', err.message);
			}
		});
}

function escapeXml(text) {
	return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Include the intervening conversation: a hand-off often contains only a fragment. */
function renderDelegation(input, transcript) {
	const bounded = transcript.length > TRANSCRIPT_MAX_CHARS ? `…${transcript.slice(-TRANSCRIPT_MAX_CHARS)}` : transcript;
	const delta = bounded ? `\n  <transcript_delta>${escapeXml(bounded)}</transcript_delta>` : '';
	return `<realtime_delegation>\n  <input>${escapeXml(input)}</input>${delta}\n</realtime_delegation>`;
}

/* -------------------------------------------------------------------- call */

function handleLiveEvent(session, call, event) {
	// A closed call still delivers events until its sideband shuts: during a
	// restart it is `session.call` until the new one opens.
	if (active !== session || session.call !== call || !call.isOpen()) return;
	switch (event.type) {
		case 'turn.done': {
			const text = event.turn?.transcript?.trim();
			log.info(`voice ${event.turn?.role}: ${text}`);
			const speech = text && !/^\[[^\]]*\]?$/.test(text); // noise turn: "[sniff", "[breath"
			if (speech) session.transcript.push(`${event.turn.role}: ${text}`);
			if (event.turn?.role !== 'user') break;
			const turn = session.userTurn;
			if (turn?.text === null) {
				turn.text = text || '';
				for (const [id, repeat] of turn.repeats) acceptDelegation(session, call, id, repeat);
				turn.repeats.clear();
				if (speech && turn.duringWork && !session.delegated.size) {
					turn.forwarded = true;
					session.recoveredTexts.add(speechKey(text));
					log.info(`voice follow-up from transcript: ${text}`);
					queueVoiceRequest(session, call, null, text);
				}
			}
			armDispatch(session);
			break;
		}
		case 'turn.created':
			log.info(`voice ${event.turn?.role} turn started`);
			if (event.turn?.role !== 'user') break;
			// GPT-Live also acknowledges a request made while it says a result without
			// delegating it: the first turn after a result is recovered like one during work.
			session.userTurn = {
				text: null,
				duringWork: session.resultCall === call || session.latest?.call === call,
				forwarded: false,
				repeats: new Map(),
			};
			session.resultCall = null;
			session.userTurns++;
			session.delegated.clear(); // the user may now repeat a request on purpose
			armDispatch(session);
			stopOutput(session);
			resetIdleTimer(session);
			break;
		case 'delegation.created':
			handleDelegation(session, call, event);
			break;
		case 'error':
			log.warn('GPT-Live error:', JSON.stringify(event.error || event).slice(0, 300));
			break;
		default: // undocumented wire: first sample of each other type, once per join
			if (session.unhandled.has(event.type)) break;
			session.unhandled.add(event.type);
			log.info(`GPT-Live unhandled ${event.type}: ${JSON.stringify(event).slice(0, 300)}`);
	}
}

async function openCall(session) {
	let call = null;
	call = await openLiveCall({
		instructions: getLiveInstructions({
			botName: session.botName,
			userName: session.userName,
			mode: sessions.getMode(session.channelId),
		}),
		onAudio: packet => {
			if (active === session && session.call === call && call?.isOpen()) session.outputActivity.receive(packet);
		},
		onEvent: event => call && handleLiveEvent(session, call, event),
		onClose: (reason) => {
			if (active !== session || session.call !== call) return;
			log.info(`voice: GPT-Live call ended (${reason}), leaving`);
			postToChat(session, `🔇 Voice assistant left: the voice call ended (${reason}).`);
			leaveVoice();
		},
	});
	return call;
}

/**
 * `/new` and mode switches reset the channel's agent session: the call's own
 * conversation memory is reset with it. Delegations already queued keep running
 * and report to the chat only.
 */
async function restartVoiceCall(channelId) {
	const session = active;
	if (!session || session.channelId !== channelId) return;
	// Two resets in a row: only the latest one installs its call.
	const generation = ++session.callGeneration;
	const isCurrent = () => active === session && session.callGeneration === generation;
	if (session.batch) dispatchBatch(session, session.batch);
	session.userTurn = null;
	session.latest = null;
	session.recoveredTexts.clear();
	session.transcript = []; // belongs to the conversation being reset
	session.delegated.clear();
	session.call.close();
	session.outputActivity.close();
	stopOutput(session, 'reset');
	session.outputRtp = null;
	try {
		const call = await openCall(session);
		if (isCurrent()) session.call = call;
		else call.close();
	} catch (err) {
		if (!isCurrent()) return;
		log.error('voice call restart failed:', err.message);
		await postToChat(session, `🔇 Voice assistant left: ${err.message.slice(0, 300)}`);
		leaveVoice();
	}
}

/* ------------------------------------------------------------------- input */

/** Forward the authorized user's Opus packets to the call as they are. */
function subscribeInput(session, userId) {
	if (userId !== config.AUTHORIZED_USER_ID || session.input) return;
	const stream = session.connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
	session.input = stream;
	stream.on('data', packet => session.call.pushOpus(packet));
	stream.on('error', err => log.warn('voice receive error:', err.message));
	stream.on('close', () => { if (session.input === stream) session.input = null; });
}

/**
 * Join `channel` and start the assistant. Caller has already validated
 * availability, channel type and agent. The `joining` guard is held here so it
 * covers every path (/voice, autojoin, boot scan).
 */
async function joinVoice(channel) {
	if (active || joining) throw new Error('Voice assistant already active');
	joining = channel.id;
	try {
		return await connectAndStart(channel);
	} finally {
		joining = null;
	}
}

async function connectAndStart(channel) {
	const client = getClient();
	const startedAt = Date.now();
	let discordReadyMs;

	const connection = joinVoiceChannel({
		channelId: channel.id,
		guildId: channel.guild.id,
		adapterCreator: channel.guild.voiceAdapterCreator,
		selfDeaf: false,
		selfMute: false,
	});

	const session = {
		channelId: channel.id,
		channelName: resolveChannelName(channel),
		connection,
		call: null,
		callGeneration: 0,
		player: null,
		output: null,
		outputRtp: null,
		input: null,
		// Delegations not started yet (see handleDelegation), counted in `pending`.
		batch: null,
		// Delegation texts since the last user turn (see handleDelegation).
		delegated: new Set(),
		latest: null, // newest batch until it returns a result
		resultCall: null, // call given a result since the last user turn
		recoveredTexts: new Set(),
		unhandled: new Set(), // GPT-Live event types already logged (see handleLiveEvent)
		userTurn: null,
		userTurns: 0, // user turns started, numbering them (batch.turn)
		transcript: [],
		pending: 0,
		idleTimer: null,
		botName: client.user.displayName || client.user.username,
		userName: 'user',
	};
	session.outputActivity = new OpusActivity(
		packet => { if (active === session) playOutput(session, packet); },
		err => log.warn('voice activity decode failed:', err.message),
	);

	// Independent setups of ~1 s each: run in parallel, the user can only speak once both are up.
	const ready = entersState(connection, VoiceConnectionStatus.Ready, 15_000).then(
		() => { discordReadyMs = Date.now() - startedAt; },
		(err) => { throw new Error(`could not join the voice channel (permissions?): ${err.message}`); },
	);
	const opening = (async () => {
		try {
			const user = await client.users.fetch(config.AUTHORIZED_USER_ID);
			session.userName = user.displayName || user.username;
		} catch (_) {}
		return openCall(session);
	})();
	try {
		[, session.call] = await Promise.all([ready, opening]);
	} catch (err) {
		// First failure wins; a call that opens afterwards is closed at once.
		opening.then(call => call.close(), () => {});
		connection.destroy();
		throw err;
	}
	// Losses during setup reach no handler: the Disconnected one is installed below,
	// the call's onClose is gated on `active`.
	if (connection.state.status !== VoiceConnectionStatus.Ready || !session.call.isOpen()) {
		session.call.close();
		connection.destroy();
		throw new Error('lost the voice channel or the voice call during setup');
	}

	session.player = createAudioPlayer({
		behaviors: { noSubscriber: NoSubscriberBehavior.Play, maxMissedFrames: 50 },
	});
	session.player.on('error', err => log.error('voice player error:', err.message));
	// Resource replacement does not pass through Idle.
	session.player.on('stateChange', (oldState, newState) => {
		if (oldState.resource === newState.resource) return;
		if (session.output?.resource === oldState.resource) session.output = null;
		reportOutput(oldState, newState);
	});
	connection.subscribe(session.player);

	// Subscribe now: 'start' only fires after a 100 ms pause, which would drop speech
	// already under way. The listener re-subscribes if the stream ever closes.
	connection.receiver.speaking.on('start', userId => subscribeInput(session, userId));
	subscribeInput(session, config.AUTHORIZED_USER_ID);

	// A Disconnected that neither resumes nor reconnects within 5 s is a real one.
	connection.on(VoiceConnectionStatus.Disconnected, async () => {
		if (active !== session) return;
		try {
			await Promise.race([
				entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
				entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
			]);
		} catch (_) {
			log.info('voice: disconnected, cleaning up');
			postToChat(session, '🔇 Voice assistant disconnected.');
			leaveVoice();
		}
	});
	connection.on('error', err => log.error('voice connection error:', err.message));

	// Implicit /new: the call starts with no memory, so the agent session starts fresh too.
	// Skipped while a task still runs there, like /new.
	if (!isBusy(session.channelId)) sessions.clearChannel(session.channelId);

	active = session;
	resetIdleTimer(session);
	log.info(`voice: listening ${Date.now() - startedAt} ms after the join (Discord ready at ${discordReadyMs} ms)`);
	// The bot shows in the channel well before it listens: the greeting is the cue to speak.
	session.call.appendContext(null, 'speakable', GREETING_NOTE);
	return session;
}

/**
 * Tear down the active session, if any. Safe to call twice. Delegations still
 * queued or running keep going and report to the chat.
 *
 * `suppressAutojoin` is passed only by the explicit `/voice` kick — the other
 * callers produce no voiceStateUpdate, so nothing could re-trigger autojoin.
 */
function leaveVoice({ suppressAutojoin = false } = {}) {
	const session = active;
	if (!session) return false;
	if (suppressAutojoin && sessions.getAutojoin(session.channelId)) suppressed.add(session.channelId);
	active = null;
	clearTimeout(session.idleTimer);
	if (session.batch) dispatchBatch(session, session.batch);
	session.call.close();
	session.outputActivity.close();
	session.input?.destroy();
	try { stopOutput(session, 'leave'); } catch (_) {}
	try { session.connection.destroy(); } catch (_) {}
	log.info(`voice: left channel ${session.channelId}`);
	return true;
}

/* ---------------------------------------------------------------- autojoin */

/**
 * Autojoin: connect on our own when the authorized user joins a voice channel
 * whose `autojoin` flag is set. Opt-in per channel — that IS the allowlist.
 *
 * Policy and session are orthogonal: `/autojoin` off leaves a connected bot
 * alone, `/voice` off suppresses the policy for the current stay only.
 * Following a move is leave + join, so the destination brings its own session.
 */

// Kicked out with `/voice` while autojoin was on; cleared when the user leaves
// the channel, so the kick holds for the current stay only.
const suppressed = new Set();

function clearAutojoinSuppression(channelId) {
	suppressed.delete(channelId);
}

function userVoiceChannelId(guild) {
	return guild?.voiceStates?.cache?.get(config.AUTHORIZED_USER_ID)?.channelId || null;
}

function isAutojoinTarget(channel) {
	return isVoiceModeAvailable()
		&& isSupportedVoiceChannel(channel)
		&& sessions.getAutojoin(channel.id)
		&& !suppressed.has(channel.id)
		// Presence check: makes this safe to call from the boot scan and /autojoin.
		&& userVoiceChannelId(channel.guild) === channel.id;
}

/**
 * Join `channel` if policy, live state and presence allow, then converge.
 * `seen` bounds the convergence chain: a channel that always fails to join would
 * otherwise bounce between here and reconcile forever.
 */
async function maybeAutojoin(channel, seen = new Set()) {
	if (active || joining) return;
	if (seen.has(channel.id)) return;
	if (!isAutojoinTarget(channel)) return;
	seen.add(channel.id);

	try {
		const session = await joinVoice(channel);
		log.info(`voice: autojoined ${channel.id}`);
		await postToChat(session, `🎙️ Autojoin — voice assistant joined **${resolveChannelName(channel)}** (mode **${sessions.getMode(channel.id)}**, agent **${sessions.getAgent(channel.id)}**, model **${sessions.getModel(channel.id)}**). Send \`/voice\` to stop it.`);
	} catch (err) {
		log.error('voice autojoin failed:', err.message || err);
		// Not awaited: nothing guards joins until reconcile below runs.
		postToChat({ channelId: channel.id }, `🔇 Autojoin failed: ${String(err.message || err).slice(0, 300)}`);
	}

	await reconcileAutojoin(channel.guild, seen);
}

/**
 * Converge the live session on the user's current channel. Runs after every
 * attempt: the join window is wide, and a move during it was either dropped by
 * the `joining` guard or found no session to tear down. Also recovers a failed
 * join, whose destination event was swallowed the same way.
 */
async function reconcileAutojoin(guild, seen) {
	const nowId = userVoiceChannelId(guild);
	if (getActiveVoiceChannelId() === nowId) return; // converged (both null included)
	if (getActiveVoiceChannelId()) {
		log.info('voice: user moved during a join, backing out');
		leaveVoice();
	}
	if (!nowId) return;
	const next = guild.channels.cache.get(nowId);
	if (next) await maybeAutojoin(next, seen);
}

/**
 * voiceStateUpdate also fires on mute/deafen/stream/camera, and for every member
 * including the bot itself (a follow emits a burst). Both filtered up front.
 */
async function handleVoiceStateUpdate(oldState, newState) {
	if ((newState?.id || oldState?.id) !== config.AUTHORIZED_USER_ID) return;

	const from = oldState?.channelId || null;
	const to = newState?.channelId || null;
	if (from === to) return; // not a channel transition

	if (from) suppressed.delete(from); // leaving re-arms autojoin there

	// Checked before any availability gate: an active session must always be able
	// to shut down.
	if (from && from === getActiveVoiceChannelId()) {
		log.info(`voice: user left ${from}, leaving`);
		leaveVoice();
	}

	if (to) await maybeAutojoin(newState.channel);
}

/**
 * The gateway only delivers voiceStateUpdate on CHANGES, so a user already in an
 * autojoin channel at boot never triggers one. Converge once on ClientReady.
 */
async function scanAutojoinOnBoot() {
	if (!isVoiceModeAvailable()) return;
	const client = getClient();
	for (const channelId of sessions.listAutojoinChannelIds()) {
		const channel = client.channels.cache.get(channelId);
		if (!channel) continue;
		await maybeAutojoin(channel);
		if (active) return; // one voice channel at a time
	}
}

module.exports = {
	isVoiceModeAvailable,
	isSupportedVoiceChannel,
	getActiveVoiceChannelId,
	joinVoice,
	leaveVoice,
	restartVoiceCall,
	maybeAutojoin,
	clearAutojoinSuppression,
	handleVoiceStateUpdate,
	scanAutojoinOnBoot,
};
