const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { dirname } = require('node:path');
const { compileFunction } = require('node:vm');

// Keep tests independent of installed agents, credentials and Discord.
function load(name, result, stubs = {}) {
	const filename = require.resolve(`../src/${name}`);
	const source = readFileSync(filename, 'utf8') + '\nreturn ' + result;
	const config = { CLAUDE_BIN: '/bin/claude', CLAUDE_AVAILABLE: true, CODEX_AVAILABLE: true };
	return compileFunction(source, ['require', 'module', '__dirname'], { filename })(
		id => stubs[id] ?? (id === './config' ? config : id.startsWith('.') || id === 'discord.js' ? {} : require(id)),
		{}, dirname(filename),
	);
}

const { executeClaude, contextFromEvents } = load('claude', '{ executeClaude, contextFromEvents }', {
	'./logger': { info() {} },
});
const { rolloutContext, getCodexContext, executeCodex } = load('codex', '{ rolloutContext, getCodexContext, executeCodex }', {
	'./logger': { info() {} },
});
const conversationLine = load('commands', 'conversationLine');

test('Claude asks for its effective window after the answer, without another turn', async () => {
	const { spawnCollect } = load('spawn', 'module.exports', { './queue': require('../src/queue') });
	const cli = `
		const send = event => console.log(JSON.stringify(event));
		const lines = require('node:readline').createInterface({ input: process.stdin });
		lines.on('line', line => {
			const e = JSON.parse(line);
			if (e.type === 'user') {
				send({ type: 'assistant', message: { usage: { input_tokens: 1000 } } });
				send({ type: 'assistant', message: {
					content: [{ type: 'text', text: e.message.content }],
					usage: { input_tokens: 2000, cache_creation_input_tokens: 18000, cache_read_input_tokens: 100000 },
				} });
				send({ type: 'result', num_turns: 2, session_id: 'abc', usage: { input_tokens: 121000 } });
			} else if (e.request.subtype === 'get_context_usage' && e.request.detail === 'summary') {
				send({ type: 'control_response', response: { request_id: e.request_id,
					response: { maxTokens: 400000, autoCompactThreshold: 367000 } } });
			}
		});
	`;
	const prompt = '-Hello\n"world"';
	const result = await executeClaude(prompt, { systemPrompt: 'system' }, {
		spawn: (args, opts) => {
			assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
			return spawnCollect(process.execPath, ['-e', cli], { ...opts, timeoutMs: 3000 });
		},
	});
	assert.equal(result.result, prompt);
	assert.equal(result.sessionId, 'abc');
	assert.equal(conversationLine(result.context), '\nLast measured context: 120k / 400k tokens (30%)');
});

test('Claude reports the size left by a compaction, and fails when none happened', async () => {
	const { spawnCollect } = load('spawn', 'module.exports', { './queue': require('../src/queue') });
	const compact = (events) => executeClaude('/compact', { systemPrompt: 'system', sessionId: 'abc', compact: true }, {
		spawn: (args, opts) => spawnCollect(process.execPath, ['-e', `
			const send = event => console.log(JSON.stringify(event));
			require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
				const e = JSON.parse(line);
				if (e.type === 'user') ${JSON.stringify(events)}.forEach(send);
				else send({ type: 'control_response', response: { request_id: e.request_id,
					response: { totalTokens: 19000, maxTokens: 1000000 } } });
			});
		`], { ...opts, timeoutMs: 3000 }),
	});
	const result = { type: 'result', num_turns: 0, session_id: 'abc', result: '' };
	const { context } = await compact([{ type: 'system', subtype: 'compact_boundary' }, result]);
	assert.deepEqual(context, { used: 19000 });
	await assert.rejects(compact([{ ...result, result: 'Not enough messages to compact.' }]), /Not enough messages/);
});

test('Codex compacts through the App Server and waits for the end of the turn', async () => {
	const { spawnCollect } = load('spawn', 'module.exports', { './queue': require('../src/queue') });
	const compact = (turn, resumed = { result: {} }) => executeCodex('/compact', { systemPrompt: 'system', sessionId: 'abc', compact: true }, {
		spawn: (args, opts) => {
			assert.deepEqual(args, ['app-server']);
			return spawnCollect(process.execPath, ['-e', `
				const send = event => console.log(JSON.stringify(event));
				require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
					const { id, method, params } = JSON.parse(line);
					if (method === 'thread/resume') send({ id, ...${JSON.stringify(resumed)} });
					if (method !== 'thread/compact/start') return;
					send({ id, result: {} });
					send({ method: 'turn/completed', params: { threadId: params.threadId, turn: ${JSON.stringify(turn)} } });
				});
			`], { ...opts, timeoutMs: 3000 });
		},
	});
	assert.deepEqual(await compact({ status: 'completed', error: null }), { result: '', sessionId: 'abc' });
	await assert.rejects(compact({ status: 'failed', error: { message: 'usage limit' } }), /usage limit/);
	await assert.rejects(compact({ status: 'interrupted', error: null }), /compaction failed/);
	await assert.rejects(compact(null, { error: { message: 'no rollout found' } }), /no rollout found/);
	await assert.rejects(compact(null, { error: { message: '' } }), /compaction failed/);
});

test('Claude respects custom and disabled compaction, ignores subagents and never guesses a limit', () => {
	const events = [
		{ type: 'assistant', message: { model: 'main', usage: { input_tokens: 85000 } } },
		{ type: 'assistant', parent_tool_use_id: 'tool', message: { usage: { input_tokens: 17 } } },
		{ type: 'result', modelUsage: { main: { contextWindow: 1000000 } } },
	];
	assert.equal(conversationLine(contextFromEvents(events)), '\nLast measured context: 85k tokens');
	const summary = { isAutoCompactEnabled: true, maxTokens: 340000 };
	events.push({ type: 'control_response', response: { request_id: 'context', response: summary } });
	assert.equal(contextFromEvents(events).limit, 340000);
	summary.isAutoCompactEnabled = false;
	assert.equal(conversationLine(contextFromEvents(events)), '\nLast measured context: 85k / 1M tokens (9%)');
});

function count(input, window = 258400, total = input) {
	return JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
		total_token_usage: { input_tokens: 900000 },
		last_token_usage: { input_tokens: input, cached_input_tokens: 100, output_tokens: 0, total_tokens: total },
		model_context_window: window,
	} } });
}

test('Codex uses the last request and only applies caps covering the full context', () => {
	const tail = [count(420, 475000), count(118974), '{"type":"token_count"'].join('\n');
	assert.equal(conversationLine(rolloutContext(tail)), '\nLast measured context: 119k / 258k tokens (46%)');
	const config = { model_auto_compact_token_limit: 180000 };
	assert.equal(rolloutContext(tail, config).limit, 180000);
	config.model_auto_compact_token_limit_scope = 'body_after_prefix';
	assert.equal(rolloutContext(tail, config).limit, 258400);
	config.model_post_turn_compact_threshold_percent = 50;
	assert.equal(rolloutContext(tail, config).limit, 129200);
});

test('Codex handles compaction, missing limits and empty sessions', async () => {
	const tail = count(244451) + '\n{"type":"compacted"}\n';
	assert.equal(rolloutContext(tail), null);
	assert.equal(rolloutContext(tail + count(0, 258400, 25405)).used, 25405);
	assert.equal(conversationLine(rolloutContext(count(850, null))), '\nLast measured context: 850 tokens');
	assert.equal(conversationLine(await getCodexContext('admin', null)), '');
	assert.equal(await getCodexContext('sandbox', '*'), null);
});
