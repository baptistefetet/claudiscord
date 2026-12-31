const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync, rmSync, writeFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');
const queue = require('../src/queue');

// Exercise the real model map, session file and dispatcher without credentials or CLI probes.
function setup(t) {
	const dir = execFileSync('mktemp', ['-d', '/tmp/claudiscord-models.XXXXXXXX'], { encoding: 'utf8' }).trim();
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const stubs = {
		'./logger': { info() {}, warn() {} },
		'./queue': queue,
		'./login': { finishPendingLogin: () => false },
		'./diff': { finishPendingDepotPath: () => false, cancelPendingDepotPath() {} },
		'./voice': { getActiveVoiceChannelId: () => null, restartVoiceCall() {} },
		'./container': { DOCKER_AVAILABLE: true },
		'./attachments': { takeAttachments: text => ({ text, files: [] }) },
	};
	function load(name, mocks = stubs) {
		const filename = require.resolve(`../src/${name}`);
		const source = readFileSync(filename, 'utf8') + '\nreturn module.exports';
		return compileFunction(source, ['require', 'module', 'process', '__dirname'], { filename })(
			id => mocks[id] ?? (id.startsWith('.') || id === 'discord.js' ? {} : require(id)),
			{}, { env: { DISCORD_TOKEN: 'test', AUTHORIZED_USER_ID: 'test' } }, dir,
		);
	}
	stubs['./config'] = load('config', { dotenv: { config() {} }, child_process: { execFileSync() {} } });
	const file = dir + '/sessions.json';
	stubs['./config'].ADMIN_SESSIONS_FILE = file;
	const sessions = load('sessions');
	stubs['./sessions'] = sessions;
	const calls = [];
	stubs['./spawn'] = {
		spawnCollect(bin, args, options) {
			calls.push({ args, options });
			if (args[0] === 'app-server') {
				options.onLine('{"method":"turn/completed","params":{"turn":{"status":"completed"}}}', { end() {} });
			}
			let stdout = args.includes('--model') ? '{"type":"result","session_id":"abc"}' : '{"type":"thread.started","thread_id":"abc"}';
			if (options.input.includes('"/compact"')) stdout = '{"type":"system","subtype":"compact_boundary"}\n' + stdout;
			return { code: 0, stdout };
		},
	};
	stubs['./claude'] = load('claude');
	stubs['./codex'] = { ...load('codex'), getCodexContext: () => null };
	const { executePrompt } = load('executor');
	const commands = load('commands');
	const channel = { id: '123', send(text) { this.reply = text; } };
	async function send(content, options) {
		channel.reply = null;
		if (options) await commands.dispatchSlashCommand({ channel, channelId: channel.id, name: content, options });
		else assert.ok(await commands.handleCommand({ channel, content }));
		return channel.reply;
	}
	return { sessions, send, commands, file, load, executePrompt, calls };
}

test('text and slash model changes keep the conversation and survive restart and fork', async t => {
	const { sessions, send, commands, load } = setup(t);
	const option = commands.getRegisteredCommands().find(c => c.name === '/model').options[0];
	assert.equal(option.name, 'name');
	assert.equal(option.choices, undefined);
	assert.match(await send('/status'), /claude.*\(opus\)/);
	await send('/codex');
	assert.match(await send('/status'), /codex.*\(astra\)/);
	sessions.setSessionId('123', 'live');
	sessions.setContext('123', { used: 100 });
	assert.match(await send('/model', { name: ' Sol ' }), /set to .*sol/);
	for (const bad of ['', 'opus', 'constructor', 'astra sol']) {
		assert.match(await send(`/model ${bad}`), /Invalid model.*astra.*sol/);
	}
	assert.match(await send('/status'), /codex.*\(sol\)/);
	const restored = load('sessions');
	restored.load();
	assert.equal(restored.getModel('123'), 'sol');
	assert.equal(restored.getSession('123').sessionId, 'live');
	assert.deepEqual(restored.getContext('123'), { used: 100 });
	assert.ok(restored.forkChannel('fork', '123'));
	restored.ensureFromParent('thread', '123');
	restored.clearChannel('123');
	assert.equal(restored.getModel('123'), 'astra');
	assert.equal(restored.getModel('thread'), 'astra');
	assert.equal(restored.getModel('fork'), 'sol');
});

test('reset, mode and agent switches restore defaults, including before the first prompt', async t => {
	const { send, sessions, file } = setup(t);
	writeFileSync(file, JSON.stringify({ channels: { '123': { agent: 'claude', model: 'sol' }, old: { agent: 'codex' } } }));
	sessions.load();
	assert.equal(sessions.getModel('123'), 'opus');
	assert.equal(sessions.getModel('old'), 'astra');
	assert.match(await send('/model SONNET'), /set to .*sonnet/);
	assert.match(await send('/model sol'), /Invalid model.*opus.*sonnet/);
	await queue.runQueued('123', async () => assert.match(await send('/model opus'), /running/));
	assert.equal(sessions.getModel('123'), 'sonnet');
	await send('/new');
	assert.equal(sessions.getModel('123'), 'opus');
	await send('/model sonnet');
	await send('/codex');
	assert.equal(sessions.getModel('123'), 'astra');
	await send('/model sol');
	await send('/sandbox');
	assert.equal(sessions.getModel('123'), 'astra');
});

test('agent arguments follow the session, scheduled prompts use their own model without a deadline', async t => {
	const { send, executePrompt, calls } = setup(t);
	for (const [agent, flag, primary, other, name, defaultName] of [
		['claude', '--model', 'opus', 'sonnet', 'sonnet', 'opus'],
		['codex', '-m', 'gpt-6.3-astra', 'gpt-6.2-sol', 'sol', 'astra'],
	]) {
		await send('/' + agent);
		async function check(expected, options = {}) {
			await executePrompt(agent, 'admin', options.compact ? '/compact' : 'prompt', { channelId: '123', systemPrompt: 'system', ...options });
			const call = calls.at(-1);
			assert.equal(call.options.timeoutMs, undefined);
			assert.equal(call.options.cancelKey, '123');
			if (call.args[0] === 'app-server') {
				const resume = JSON.parse(call.options.input.trim().split('\n').at(-1));
				assert.equal(resume.params.model, expected);
				assert.equal(resume.params.config.model_reasoning_effort, 'xhigh');
			} else {
				assert.equal(call.args[call.args.indexOf(flag) + 1], expected);
				assert.ok(call.args.some(arg => arg.includes('xhigh')));
			}
			return call.args;
		}
		await check(primary);
		await check(other, { scheduled: true, requireSession: true });
		await check(other, { scheduled: true, channelId: undefined, queueKey: '123' });
		await check(primary);
		await send('/model ' + name);
		assert.ok((await check(other)).includes('abc'));
		await check(other, { ephemeral: true });
		await check(other, { compact: true, requireSession: true });
		await send('/model ' + defaultName);
		assert.ok((await check(primary)).includes('abc'));
	}
});
