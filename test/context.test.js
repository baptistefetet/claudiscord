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
const { rolloutContext, getCodexContext } = load('codex', '{ rolloutContext, getCodexContext }');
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
	const result = await executeClaude(prompt, { systemPrompt: 'system', timeoutMs: 3000 }, {
		spawn: (args, opts) => {
			assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
			return spawnCollect(process.execPath, ['-e', cli], opts);
		},
	});
	assert.equal(result.result, prompt);
	assert.equal(result.sessionId, 'abc');
	assert.equal(conversationLine(result.context), '\nConversation: 120k / 400k tokens (30%)');
});

test('Claude respects custom and disabled compaction, ignores subagents and never guesses a limit', () => {
	const events = [
		{ type: 'assistant', message: { model: 'main', usage: { input_tokens: 85000 } } },
		{ type: 'assistant', parent_tool_use_id: 'tool', message: { usage: { input_tokens: 17 } } },
		{ type: 'result', modelUsage: { main: { contextWindow: 1000000 } } },
	];
	assert.equal(conversationLine(contextFromEvents(events)), '\nConversation: 85k tokens');
	const summary = { isAutoCompactEnabled: true, maxTokens: 340000 };
	events.push({ type: 'control_response', response: { request_id: 'context', response: summary } });
	assert.equal(contextFromEvents(events).limit, 340000);
	summary.isAutoCompactEnabled = false;
	assert.equal(conversationLine(contextFromEvents(events)), '\nConversation: 85k / 1M tokens (9%)');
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
	assert.equal(conversationLine(rolloutContext(tail)), '\nConversation: 119k / 258k tokens (46%)');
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
	assert.equal(conversationLine(rolloutContext(count(850, null))), '\nConversation: 850 tokens');
	assert.equal(conversationLine(await getCodexContext('admin', null)), '');
	assert.equal(await getCodexContext('sandbox', '*'), null);
});
