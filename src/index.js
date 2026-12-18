const fs = require('fs');
const path = require('path');
const config = require('./config');
const { ADMIN_USER_HOME, STATE_DIR, ADMIN_JOBS_FILE, ADMIN_SCHEDULING_DOC, ADMIN_FILES_DIR, SANDBOX_FILES_DIR } = config;
const { ensureDb } = require('./jobs-store');
const { getSystemPrompt, getSchedulingDoc, readLexicon } = require('./prompts');
const log = require('./logger');
const sessions = require('./sessions');
const { ensureImage, DOCKER_AVAILABLE } = require('./container');
const { executePrompt } = require('./executor');
const { isBusy } = require('./queue');
const { createClient, login, splitMessage, sendChunked, startTypingIndicator, startProgressReporter, resolveChannelName } = require('./discord');
const { handleCommand, dispatchSlashCommand, getRegisteredCommands, setPromptRunner } = require('./commands');
const { transcribeVoiceMessage } = require('./stt');
const { leaveVoice, handleVoiceStateUpdate, scanAutojoinOnBoot } = require('./voice');
const { saveUploads } = require('./uploads');
const scheduler = require('./scheduler');
const { Events, ChannelType, MessageFlags, ApplicationCommandType, ApplicationCommandOptionType } = require('discord.js');

process.on('unhandledRejection', err => {
	log.error('Unhandled rejection:', err);
});
process.on('uncaughtException', err => {
	log.error('Uncaught exception:', err);
});

const client = createClient();

// Per channel, the batch not started yet: messages sent while it waits join it.
const batches = new Map();
// Per channel, settles once the latest batch has posted its answer, so the next
// batch's echo cannot land between the chunks of that answer.
const lastDelivery = new Map();
const WAIT_EMOJI = '⏳';

// Threads whose starter-message fetch is in flight. Siblings await it so they
// cannot overtake the claimant (executePrompt enqueues synchronously).
const starterGate = new Map();

client.on(Events.MessageCreate, async message => {
	if (message.author.bot) return;
	// Creating a thread posts a ThreadCreated system message whose `content` is
	// the thread NAME, which would otherwise be treated as a prompt.
	if (message.system) return;

	const channel = message.channel;
	const isDM = channel.type === ChannelType.DM;
	const isGuildText = channel.type === ChannelType.GuildText;
	const isPublicThread = channel.type === ChannelType.PublicThread;
	// A voice channel's built-in text chat shares the voice channel's ID.
	const isGuildVoice = channel.type === ChannelType.GuildVoice;
	if (!isDM && !isGuildText && !isPublicThread && !isGuildVoice) return;

	const content = message.content.trim();
	const isVoice = message.flags?.has(MessageFlags.IsVoiceMessage) || false;
	if (!content && !isVoice && message.attachments.size === 0) return;

	// Strict authorization: silently ignore every other user.
	if (message.author.id !== config.AUTHORIZED_USER_ID) return;

	// Before commands/uploads, so they see the inherited mode.
	if (isPublicThread) sessions.ensureFromParent(channel.id, channel.parentId);

	// Voice message → transcription via Groq Whisper. Text wins if both present.
	let prompt = content;
	if (!prompt && isVoice) {
		if (!config.GROQ_API_KEY) {
			log.warn('Voice message received but GROQ_API_KEY not set, ignoring');
			return;
		}
		const audio = message.attachments.find(a => a.contentType?.startsWith('audio/'));
		if (!audio) return;
		try {
			prompt = (await transcribeVoiceMessage(audio, {
				apiKey: config.GROQ_API_KEY,
				model: config.STT_MODEL,
				language: config.STT_LANGUAGE,
				lexicon: readLexicon(sessions.getMode(channel.id)),
			})).trim();
			if (!prompt) return;
			const spacer = '\n\u200B'; // Keep a blank line before the reply.
			const chunks = splitMessage(`🎙️ ${prompt}`, config.DISCORD_MAX_MSG_LENGTH - spacer.length);
			chunks[chunks.length - 1] += spacer;
			for (const chunk of chunks) {
				try { await channel.send(chunk); } catch { break; }
			}
		} catch (err) {
			log.error('STT failed:', err.message);
			await message.channel.send(`Transcription failed: ${err.message?.slice(0, 200) || 'unknown'}`).catch(() => {});
			return;
		}
	}
	// What the user sees of this message, before any prefix meant for the agent.
	let shown = prompt;

	// Before handleCommand, so an upload is saved even when the text alongside it
	// is a command. A voice message's lone attachment is the audio, handled by STT
	// above.
	if (!isVoice && message.attachments.size > 0) {
		const uploadMode = sessions.getMode(channel.id);
		try {
			const saved = await saveUploads([...message.attachments.values()], uploadMode);
			const list = saved.map(n => `\`${n}\``).join(', ');
			await channel.send(`📎 Received ${saved.length} file(s): ${list}`).catch(() => {});
			// Paths as the agent sees them, so it reads the file instead of
			// searching for the name.
			const dir = uploadMode === 'sandbox' ? SANDBOX_FILES_DIR : ADMIN_FILES_DIR;
			const paths = saved.map(n => `${dir}/${n}`).join('\n');
			// A file sent alone still reaches the agent, which otherwise would not
			// know it exists.
			if (!prompt) shown = `📎 ${saved.join(', ')}`;
			prompt = `[Files attached to this message:]\n${paths}${prompt ? `\n\n[Message:]\n${prompt}` : ''}`;
		} catch (err) {
			log.error('Upload failed:', err.message);
			await channel.send(`Upload failed: ${err.message?.slice(0, 200) || 'unknown'}`).catch(() => {});
			return;
		}
	}

	// Commands first (they manage their own responses). An empty text is never
	// one, nor an answer to a pending /login or /git question.
	if (content && await handleCommand(message)) return;

	await runPrompt(channel, {
		prompt,
		shown,
		userName: message.author.displayName || message.author.username,
		react: () => message.react(WAIT_EMOJI),
	});
});

/**
 * Run a prompt in a channel and post the answer. The message path, /fork for a
 * new thread's first turn, which has no message to react to, /btw and /compact.
 *
 * `aside` (/btw, /compact) is the message anchoring the answer, or a promise of
 * it: the run takes its queue slot before the anchor is posted. It is a turn of
 * its own: never batched, and it never claims the thread starter, which belongs
 * to the session's first real turn. `ephemeral` and `compact`: see executor.js.
 */
async function runPrompt(channel, { prompt, shown, userName, react = null, aside = null, ephemeral = false, compact = false }) {
	const isDM = channel.type === ChannelType.DM;
	const isPublicThread = channel.type === ChannelType.PublicThread;
	const channelId = channel.id;
	// Threads have no topic of their own, so both name and topic fall back to the
	// parent. Normally cached (Guilds intent); fetch as a fallback.
	let parentChannel = null;
	if (isPublicThread) {
		parentChannel = channel.parent;
		if (!parentChannel && channel.parentId) {
			try { parentChannel = await client.channels.fetch(channel.parentId); }
			catch (err) { log.warn(`Failed to fetch thread parent ${channel.parentId}: ${err.message}`); }
		}
	}
	const threadName = isPublicThread ? resolveChannelName(channel) : null;
	const channelName = isPublicThread
		? (parentChannel ? resolveChannelName(parentChannel) : '<unknown>')
		: resolveChannelName(channel);
	sessions.setLastName(channelId, threadName || channelName);

	const mode = sessions.getMode(channelId);
	const agent = sessions.getAgent(channelId);
	const botName = client.user.displayName || client.user.username;
	const channelTopic = isPublicThread
		? (parentChannel?.topic || null)
		: (!isDM ? (channel.topic || null) : null);

	// On a thread's first turn, prepend the message it was forked from — it lives
	// in the parent and reaches the thread only as a dropped system message.
	// claimStarter + starterGate make this race-safe against concurrent first
	// turns, which all see a null sessionId. A /fork thread skips it: its anchor
	// only repeats the first prompt, and the forked session has the context.
	if (isPublicThread && !sessions.getForkFrom(channelId)) {
		const pendingStarter = starterGate.get(channelId);
		if (pendingStarter) {
			await pendingStarter;
		} else if (!aside && !sessions.getSession(channelId).sessionId && sessions.claimStarter(channelId)) {
			let releaseStarter;
			starterGate.set(channelId, new Promise(r => { releaseStarter = r; }));
			try {
				const starter = await channel.fetchStarterMessage();
				const starterText = starter?.content?.trim();
				if (starterText) {
					const starterAuthor = starter.author?.id === client.user.id
						? botName
						: (starter.author?.displayName || starter.author?.username || 'someone');
					prompt = `[This thread was created from the following message by ${starterAuthor}:]\n${starterText}\n\n[Message:]\n${prompt}`;
				}
			} catch (err) {
				// Standalone thread (no anchor) or deleted anchor → Unknown Message (10008): ignore.
				if (err.code !== 10008) log.warn(`fetchStarterMessage failed for thread ${channelId}: ${err.message}`);
			} finally {
				starterGate.delete(channelId);
				releaseStarter();
			}
		}
	}

	// Messages sent while the channel is busy are merged into one turn, closed when
	// it reaches the head of the queue. Discord cannot reorder them (nor can a bot
	// delete them in a DM), so they are echoed right before the merged answer.
	const item = { prompt, shown, reaction: null };
	const open = batches.get(channelId);
	if (aside) {
		// Closed, so a message typed after the aside queues behind it.
		if (open) batches.delete(channelId);
	} else if (open && open.agent === agent && open.mode === mode) {
		item.reaction = react?.().catch(() => null) || null;
		open.items.push(item);
		return; // the batch owner answers
	}
	const batch = { agent, mode, waited: isBusy(channelId), items: [item], ready: null };
	const anchor = aside && Promise.resolve(aside);
	if (anchor) react = () => anchor.then(m => m?.react(WAIT_EMOJI));
	if (batch.waited) item.reaction = react?.().catch(() => null) || null;
	if (!aside) batches.set(channelId, batch);
	const previousDelivery = lastDelivery.get(channelId) || Promise.resolve();
	let delivered;
	const delivery = new Promise(resolve => { delivered = resolve; });
	lastDelivery.set(channelId, delivery);
	const takeBatch = () => {
		if (batches.get(channelId) === batch) batches.delete(channelId);
		for (const { reaction } of batch.items) {
			reaction?.then(r => r?.users.remove(client.user.id)).catch(() => {});
		}
		batch.ready = previousDelivery;
		// An aside's question is already shown by the message it replies to.
		if (batch.waited && !aside) {
			const quoted = batch.items
				.map(i => i.shown.split('\n').map(line => `> ${line}`).join('\n'))
				.join('\n\n');
			// No mentions: the user's text already pinged once.
			batch.ready = previousDelivery
				.then(() => sendChunked(channel, `📨\n${quoted}`, { allowedMentions: { parse: [] } }))
				.catch(err => log.warn(`Batch echo failed: ${err.message}`));
		}
		return batch.items.map(i => i.prompt).join('\n\n');
	};

	// sessionId is resolved inside executePrompt, within the channel queue, so
	// back-to-back messages cannot race the first generated UUID.
	const promptOptions = {
		channelId,
		systemPrompt: getSystemPrompt({
			botName,
			userName,
			mode,
			channelId,
			channelName,
			threadName,
			channelTopic,
			isDM,
			channelAgent: agent,
		}),
		tier: 'high',
	};

	// Unthreaded when the anchor failed or was deleted meanwhile. No ping, like
	// any other answer.
	const replyTo = async () => {
		const message = await anchor;
		return message
			? { reply: { messageReference: message, failIfNotExists: false }, allowedMentions: { repliedUser: false } }
			: undefined;
	};
	// A slash /compact turns its own message into its outcome. False when that
	// message is the user's (text path) or cannot be edited.
	const editAside = async (text) => {
		const message = compact && await anchor;
		if (message?.author?.id !== client.user.id) return false;
		return message.edit(text).then(() => true, () => false);
	};
	let stopTyping = null;
	const progress = startProgressReporter(channel);
	try {
		stopTyping = startTypingIndicator(channel);
		const result = await executePrompt(agent, mode, takeBatch, {
			...promptOptions,
			ephemeral,
			compact,
			requireSession: compact,
			stopInfo: compact ? { label: 'the compaction' } : undefined,
			onProgress: progress.update,
		});
		await batch.ready;

		stopTyping();
		stopTyping = null;
		// Before the answer, not in the finally: the progress line has nothing
		// left to report, and clearing it afterwards would leave it standing next
		// to the reply it was describing.
		progress.clear();

		const agentLabel = agent === 'codex' ? 'Codex' : 'Claude Code';
		const responseText = compact
			? 'Conversation compacted.'
			: result.result || (result.files.length ? '' : `Empty response from ${agentLabel}.`);
		if (!await editAside(responseText)) await sendChunked(channel, responseText, await replyTo(), result.files);
	} catch (err) {
		if (stopTyping) stopTyping();

		// A cancel is an operator decision, not a fault.
		if (err.code === 'CANCELLED') log.info('Prompt stopped by the user');
		else log.error('Message handling error:', err.message || err);

		let errMsg;
		if (err.code === 'CODEX_NOT_AVAILABLE') {
			errMsg = `Codex is not installed or no longer available in **${mode}** mode.`;
		} else if (err.code === 'CLAUDE_NOT_AVAILABLE') {
			errMsg = `Claude Code is not installed or no longer available in **${mode}** mode.`;
		} else if (err.code === 'CODEX_NOT_AUTHENTICATED') {
			errMsg = 'Codex authentication failed. Select Codex in this channel and run `/login`.';
		} else if (err.code === 'CANCELLED') {
			// `/stop` answers for itself, once the process is really gone.
			errMsg = null;
			await editAside('Compaction stopped.');
		} else if (err.code === 'SESSION_REQUIRED') {
			errMsg = compact ? 'No conversation to compact here.' : 'No conversation here yet — send it as a normal message.';
		} else if (err.code === 'CHANNEL_CONTEXT_CHANGED') {
			errMsg = 'Channel mode or agent changed while your message(s) were waiting. Send again.';
		} else if (err.message === 'Docker is not installed on this host') {
			errMsg = 'Docker is not installed — switch this channel to admin mode with `/admin`.';
		} else {
			const agentLabel = agent === 'codex' ? 'Codex' : 'Claude Code';
			errMsg = `${agentLabel} error: ${err.message?.slice(0, 300) || 'unknown'}`;
		}
		await batch.ready;
		if (errMsg && !await editAside(errMsg)) await channel.send({ ...await replyTo(), content: errMsg }).catch(e => log.error('Failed to send error message:', e));
	} finally {
		progress.clear();
		delivered();
		if (lastDelivery.get(channelId) === delivery) lastDelivery.delete(channelId);
		scheduler.reloadJobs(); // the agent may have edited a jobs file, even on error
	}
}

// Routes a handler's channel.send() calls onto one non-ephemeral interaction
// response: first send → reply, later ones → follow-ups. A 2 s timer defers so
// Discord's 3 s ack window holds, without a "thinking" placeholder on fast
// commands. The 15-min token lifetime bounds a command's runtime.
function makeInteractionResponder(interaction) {
	const realChannel = interaction.channel;
	let acked = false;        // an initial response (reply or defer) was sent
	let deferred = false;
	let firstFilled = false;  // the deferred placeholder has received its content
	let deferPromise = null;
	let broken = false;       // interaction unusable → fall back to the real channel

	const deferTimer = setTimeout(() => {
		if (acked || broken) return;
		acked = true; deferred = true;
		deferPromise = interaction.deferReply().then(() => {}, () => { broken = true; });
	}, 2000);

	// Falls back to a plain channel message once the interaction is unusable: the
	// 15-min token can expire while a command waits in an execution queue. The
	// fallback only loses the "used /command" grouping — output is never dropped.
	// Resolves to the posted Message, like channel.send (null if all failed).
	const send = async (text) => {
		if (broken) return realChannel.send(text);
		try {
			if (!acked) {
				acked = true;
				clearTimeout(deferTimer);
				const response = await interaction.reply({ content: text, withResponse: true });
				firstFilled = true;
				return response.resource?.message || null;
			}
			if (deferPromise) await deferPromise;   // let an in-flight defer settle first
			if (broken) return realChannel.send(text);
			if (deferred && !firstFilled) {
				firstFilled = true;
				return await interaction.editReply({ content: text });
			}
			return await interaction.followUp({ content: text });
		} catch (err) {
			broken = true;
			return realChannel.send(text).catch(() => null);
		}
	};

	const finish = async () => {
		clearTimeout(deferTimer);
		if (deferPromise) await deferPromise;
		if (broken || firstFilled) return;
		if (!acked) {                  // handler sent nothing, fast → ack so it doesn't error
			acked = true;
			await interaction.reply({ content: '✅' }).catch(() => {});
		} else if (deferred) {         // deferred but nothing sent → clear the placeholder
			await interaction.editReply({ content: '✅' }).catch(() => {});
		}
	};

	return { send, finish };
}

// Discord adapter for slash commands: authorization and interaction→response
// translation live here, the neutral dispatch in commands.js.
client.on(Events.InteractionCreate, async interaction => {
	if (!interaction.isChatInputCommand()) return;

	// Interactions must be acked, so reject ephemerally rather than drop silently.
	if (interaction.user.id !== config.AUTHORIZED_USER_ID) {
		await interaction.reply({ content: '⛔ Not authorized.', flags: MessageFlags.Ephemeral }).catch(() => {});
		return;
	}
	if (!interaction.channel) {
		await interaction.reply({ content: 'Channel unavailable.', flags: MessageFlags.Ephemeral }).catch(() => {});
		return;
	}

	// Like the message path, before dispatching.
	if (interaction.channel.isThread?.()) sessions.ensureFromParent(interaction.channelId, interaction.channel.parentId);

	const responder = makeInteractionResponder(interaction);
	// Property reads still resolve against the real channel; only .send is routed.
	const channel = new Proxy(interaction.channel, {
		get(target, prop) {
			if (prop === 'send') return responder.send;
			const value = Reflect.get(target, prop, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});

	try {
		const options = Object.fromEntries(interaction.options.data.map(o => [o.name, o.value]));
		await dispatchSlashCommand({ channel, channelId: interaction.channelId, name: `/${interaction.commandName}`, options });
	} catch (err) {
		log.error('InteractionCreate error:', err.message || err);
		await responder.send(`Command error: ${err.message?.slice(0, 200) || 'unknown'}`).catch(() => {});
	} finally {
		await responder.finish().catch(() => {});
	}
});

// Autojoin adapter: voice.js owns the policy. discord.js does not await
// handlers, so the rejection must be caught here.
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
	handleVoiceStateUpdate(oldState, newState)
		.catch(err => log.error('voiceStateUpdate error:', err.message || err));
});

client.on(Events.ClientReady, async () => {
	log.info(`Connected as ${client.user.tag}`);
	try { await registerSlashCommands(); } catch (err) { log.warn('registerSlashCommands failed:', err.message); }
	try { await purgeInvalidChannels(); } catch (err) { log.warn('purgeInvalidChannels failed:', err.message); }
	// After purgeInvalidChannels: never try to join a channel that just got pruned.
	try { await scanAutojoinOnBoot(); } catch (err) { log.warn('scanAutojoinOnBoot failed:', err.message); }
	scheduler.start();
});

// Bulk-overwrite the global commands from commands.js's neutral metadata.
// Idempotent, so it is safe on every boot. Discord constraints: lowercase names,
// descriptions ≤ 100 chars. First-time propagation can take up to ~1h.
async function registerSlashCommands() {
	const data = getRegisteredCommands().map(c => ({
		name: c.name.slice(1).toLowerCase(),
		description: c.help.length > 100 ? `${c.help.slice(0, 99)}…` : c.help,
		type: ApplicationCommandType.ChatInput,
		dmPermission: true,
		options: (c.options || []).map(o => ({ ...o, type: ApplicationCommandOptionType.String, required: true })),
	}));
	await client.application.commands.set(data);
	log.info(`Registered ${data.length} global slash command(s)`);
}

// Drop sessions.json entries whose channel no longer exists. Strict on the error
// code: only Unknown Channel (10003) removes, so a flaky boot cannot nuke valid
// entries. Removing an entry takes its non-isolated jobs with it (sessions.js
// observer); its isolated jobs are left alone — the user manages their lifecycle.
async function purgeInvalidChannels() {
	const ids = sessions.listChannelIds();
	if (ids.length === 0) return;
	const removed = [];
	for (const id of ids) {
		try {
			await client.channels.fetch(id);
		} catch (err) {
			if (err.code === 10003) {
				sessions.removeChannel(id);
				removed.push(id);
			} else {
				log.warn(`purgeInvalidChannels: skip ${id} (${err.message})`);
			}
		}
	}
	if (removed.length) log.info(`purgeInvalidChannels: removed ${removed.length} stale channel(s): ${removed.join(', ')}`);
}

function shutdown(signal) {
	log.info(`Received ${signal}, shutting down...`);
	scheduler.stop();
	try { leaveVoice(); } catch (_) {}
	client.destroy();
	process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

async function start() {
	fs.mkdirSync(path.join(ADMIN_USER_HOME, STATE_DIR, config.JOB_SCRIPTS_DIR), { recursive: true, mode: 0o700 });
	ensureDb(ADMIN_JOBS_FILE);
	// Existing sandbox jobs can run or be deleted before the first container operation.
	if (config.SANDBOX_HOST_JOBS_FILE && fs.existsSync(config.SANDBOX_HOST_JOBS_FILE)) {
		try { ensureDb(config.SANDBOX_HOST_JOBS_FILE); }
		catch (err) { log.warn('Failed to prepare sandbox jobs:', err.message); }
	}
	// Regenerated, not seeded: the file is versioned with the code, so a local edit
	// is overwritten here. The sandbox copy is written by container.js.
	fs.writeFileSync(ADMIN_SCHEDULING_DOC, getSchedulingDoc('admin'));
	sessions.load();
	// After load(), which rebuilds entries in place and must not trigger cleanups.
	sessions.onSessionCleared(scheduler.handleSessionCleared);
	// Only the authorized user can trigger these commands, so the prompt is theirs.
	setPromptRunner(async (channel, prompt, options = {}) => {
		// Cache first (the interaction just cached them), so the run queues at once.
		const user = client.users.cache.get(config.AUTHORIZED_USER_ID)
			|| await client.users.fetch(config.AUTHORIZED_USER_ID);
		await runPrompt(channel, { prompt, shown: prompt, userName: user.displayName || user.username, ...options });
	});
	if (DOCKER_AVAILABLE) {
		try { ensureImage(); } catch (err) { log.warn('ensureImage failed:', err.message); }
	} else {
		log.warn('Starting without Docker — sandbox mode disabled');
	}
	await login();
}

start().catch(err => {
	log.error('Failed to start:', err);
	process.exit(1);
});
