const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync, rmSync } = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const queue = require('../src/queue');

// Exercise the real scheduler, Bash and SQLite without a bot login or a live job.
function load(name, stubs, result = 'module.exports') {
	const filename = require.resolve(`../src/${name}`);
	const local = createRequire(filename);
	const source = readFileSync(filename, 'utf8') + '\nreturn ' + result;
	return compileFunction(source, ['require', 'module'], { filename })(
		id => stubs[id] ?? local(id), { exports: {} },
	);
}

function setup(t, spawnSandboxCheck) {
	const home = execFileSync('mktemp', ['-d', '/tmp/claudiscord-jobs.XXXXXXXX'], { encoding: 'utf8' }).trim();
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const file = home + '/jobs.db';
	const config = {
		ADMIN_JOBS_FILE: file, ADMIN_USER_HOME: home, SANDBOX_USER_HOME: '/home/claude',
		PRE_CHECK_TIMEOUT_MS: 500, PRE_CHECK_MAX_BYTES: 256, KILL_GRACE_MS: 50,
	};
	const runs = [];
	const messages = [];
	const stubs = {
		'./config': config,
		'./logger': { info() {}, warn() {}, error() {} },
		'./container': { spawnSandboxCheck },
		'./sessions': { getAgent: () => 'codex' },
		'./prompts': { getSystemPrompt: () => 'system' },
		'./executor': {
			async executePrompt(agent, mode, prompt, options) {
				runs.push({ mode, prompt, options });
				return { result: 'done', sessionId: 'session', files: [] };
			},
		},
		'./discord': {
			getClient: () => ({
				users: { fetch: async () => ({ username: 'user' }) },
				channels: { fetch: async id => ({ id, name: 'channel' }) },
			}),
			sendToChannel: async (id, text) => messages.push(text),
		},
	};
	const store = load('jobs-store', stubs);
	store.ensureDb(file);
	stubs['./jobs-store'] = store;
	stubs['./spawn'] = load('spawn', stubs);
	const run = load('scheduler', stubs, 'executeJob');
	const sql = query => execFileSync('sqlite3', ['-bail', file, '.timeout 5000', query], { encoding: 'utf8' }).trim();
	const job = { id: 'test', channelId: '123', prompt: 'Read', mode: 'admin', isolated: true };
	return { file, store, sql, run, job, runs, messages };
}

test('blank output leaves a one-shot pending until a check returns data', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const { file, store, sql, run, runs, messages } = setup(t);
	assert.equal(sql('PRAGMA user_version'), '5');
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, remaining, last_run)
		VALUES ('once', '123', 'Read', '* * * * *', 1, 'previous');`);
	store.ensureDb(file);
	const read = () => store.loadAllJobs()[0];
	assert.equal(read().preCheck, null);
	sql("UPDATE jobs SET pre_check = 'echo diagnostic >&2\necho \" \"'");
	await run(read());
	assert.deepEqual(runs, []);
	assert.deepEqual(messages, []);
	assert.equal(read().remaining, 1);
	assert.equal(read().lastRun, 'previous');
	sql("UPDATE jobs SET pre_check = 'echo first\necho second'");
	await run(read());
	assert.deepEqual(runs, []);
	t.mock.timers.tick(60_000);
	await run(read());
	assert.match(runs[0].prompt, /^Read\n\n\[.*untrusted.*\]\nfirst\nsecond\n$/);
	assert.equal(runs[0].options.sessionId, null);
	assert.equal(read(), undefined);
});

test('a live session gets data without the service environment or Bash source', async t => {
	const { run, job, runs } = setup(t);
	process.env.PRE_CHECK_TEST = 'hidden';
	t.after(() => { delete process.env.PRE_CHECK_TEST; });
	await run({ ...job, isolated: false, preCheck: 'test "$PWD" = "$HOME"\ntest -z "$PRE_CHECK_TEST"\necho ok' });
	assert.match(runs[0].prompt, /^\[scheduled job .*\n\nRead\n\n\[.*\]\nok\n$/);
	assert.equal(runs[0].options.channelId, job.channelId);
	assert.equal(runs[0].options.requireSession, true);
});

test('an unconditional job passes the original prompt unchanged', async t => {
	const { run, job, runs } = setup(t);
	await run(job);
	assert.equal(runs[0].prompt, job.prompt);
});

test('empty and whitespace-only scripts load as unconditional jobs', async t => {
	const { store, sql, run, runs } = setup(t);
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, pre_check) VALUES
		('empty', '123', 'Read', '* * * * *', ''),
		('spaces', '123', 'Read', '* * * * *', ' \t\n ');`);
	for (const job of store.loadAllJobs()) {
		assert.equal(job.preCheck, null);
		await run(job);
	}
	assert.deepEqual(runs.map(r => r.prompt), ['Read', 'Read']);
});

test('a command reading stdin cannot consume the remaining pre-check script', async t => {
	const { run, job, runs } = setup(t);
	await run({ ...job, preCheck: "cat\necho after\ncat <<'END'\n$HOME\nEND\n" });
	assert.match(runs[0].prompt, /^Read\n\n\[.*\]\nafter\n\$HOME\n$/);
});

test('a pre-check failure never forwards partial output or consumes a run', async t => {
	const { run, job, runs, messages, store, sql } = setup(t);
	sql("INSERT INTO jobs (id, channel_id, prompt, cron, remaining) VALUES ('test', '123', 'Read', '* * * * *', 1)");
	await run({ ...job, preCheck: 'echo private; false | cat; echo ignored' });
	assert.equal(messages.length, 1);
	assert.match(messages[0], /Pre-check failed .*exit code 1/);
	assert.doesNotMatch(messages[0], /private/);
	assert.equal(store.loadAllJobs()[0].remaining, 1);
	assert.equal(store.loadAllJobs()[0].lastRun, null);
	assert.deepEqual(runs, []);
});

test('timeout and combined stdout/stderr byte limit fail closed', async t => {
	const { run, job, runs, messages } = setup(t);
	await run({ ...job, preCheck: 'exec sleep 3' });
	await run({ ...job, id: 'large', preCheck: 'echo é; printf "%254s" x >&2' });
	assert.match(messages[0], /exceeded .* s/);
	assert.match(messages[1], /output exceeded 256 bytes/);
	assert.deepEqual(runs, []);
});

test('sandbox checks run outside the channel queue and never fall back to host Bash', async t => {
	const calls = [];
	const { run, job, runs, messages } = setup(t, (args, options) => {
		calls.push({ busy: queue.isBusy(job.channelId), args: args.slice(-3), input: options.input });
		throw new Error('no Docker');
	});
	await run({ ...job, mode: 'sandbox', preCheck: 'echo unexpected' });
	assert.deepEqual(calls, [{ busy: false, args: ['-c', '--', 'echo unexpected'], input: undefined }]);
	assert.match(messages[0], /Pre-check failed/);
	assert.deepEqual(runs, []);
});

test('a sandbox check forwards only stdout to the sandbox agent', async t => {
	const { run, job, runs } = setup(t, () => ({ code: 0, stdout: 'a\0b', stderr: 'private' }));
	await run({ ...job, mode: 'sandbox', preCheck: 'echo unexpected' });
	assert.equal(runs[0].mode, 'sandbox');
	assert.match(runs[0].prompt, /^Read\n\n\[.*\]\na\\0b$/);
});
