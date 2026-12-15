const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, rmSync } = require('node:fs');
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

function setup(t, spawnSandboxScript) {
	const home = execFileSync('mktemp', ['-d', '/tmp/claudiscord-jobs.XXXXXXXX'], { encoding: 'utf8' }).trim();
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const file = home + '/jobs.db';
	const sandboxFile = home + '/sandbox.db';
	const config = {
		ADMIN_JOBS_FILE: file, ADMIN_USER_HOME: home, SANDBOX_USER_HOME: '/home/claude',
		SANDBOX_HOST_JOBS_FILE: sandboxFile,
		JOB_SCRIPT_TIMEOUT_MS: 500, JOB_SCRIPT_MAX_BYTES: 256, KILL_GRACE_MS: 50,
	};
	const runs = [];
	const messages = [];
	const deliveries = [];
	const stubs = {
		'./config': config,
		'./logger': { info() {}, warn() {}, error() {} },
		'./container': { spawnSandboxScript },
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
			async sendToChannel(id, text, files, options) {
				messages.push(text);
				deliveries.push({ id, files, options });
			},
		},
	};
	const store = load('jobs-store', stubs);
	store.ensureJobDatabases();
	stubs['./jobs-store'] = store;
	stubs['./spawn'] = load('spawn', stubs);
	const run = load('scheduler', stubs, 'executeJob');
	const sql = (query, db = file) => execFileSync('sqlite3', ['-bail', db, '.timeout 5000', query], { encoding: 'utf8' }).trim();
	const job = { id: 'test', channelId: '123', prompt: 'Read', mode: 'admin', isolated: true };
	return { file, sandboxFile, store, sql, run, job, runs, messages, deliveries };
}

test('startup migrates both job databases in place and can run again', t => {
	const { file, sandboxFile, store, sql } = setup(t);
	assert.equal(existsSync(sandboxFile), false);
	store.ensureDb(sandboxFile);
	for (const db of [file, sandboxFile]) {
		sql(`ALTER TABLE jobs RENAME COLUMN script TO pre_check;
			PRAGMA user_version = 5;
			INSERT INTO jobs (id, channel_id, prompt, cron, pre_check, isolated, remaining, description, last_session_id)
			VALUES ('same', '123', 'Read', '* * * * *', 'echo one\necho two', 0, 3, '#42', 'old');`, db);
	}
	// Unmigrated databases cannot run their prompts without the checks.
	assert.deepEqual(store.loadAllJobs(), []);
	store.ensureJobDatabases();
	store.ensureJobDatabases();
	for (const db of [file, sandboxFile]) {
		assert.equal(sql('PRAGMA user_version', db), '6');
		assert.equal(sql("SELECT name FROM pragma_table_info('jobs') WHERE name IN ('script','pre_check')", db), 'script');
	}
	const jobs = store.loadAllJobs();
	assert.deepEqual(jobs.map(j => j.mode), ['admin', 'sandbox']);
	for (const job of jobs) {
		assert.equal(job.script, 'echo one\necho two');
		assert.equal(job.prompt, 'Read');
		assert.equal(job.description, '#42');
		assert.equal(job.isolated, false);
		assert.equal(job.remaining, 3);
		assert.equal(job.lastSessionId, 'old');
	}
});

test('blank output leaves a one-shot pending until a check returns data', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const { file, store, sql, run, runs, messages } = setup(t);
	assert.equal(sql('PRAGMA user_version'), '6');
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, remaining, last_run)
		VALUES ('once', '123', 'Read', '* * * * *', 1, 'previous');`);
	store.ensureDb(file);
	const read = () => store.loadAllJobs()[0];
	assert.equal(read().script, null);
	sql("UPDATE jobs SET script = 'echo diagnostic >&2\necho \" \"'");
	await run(read());
	assert.deepEqual(runs, []);
	assert.deepEqual(messages, []);
	assert.equal(read().remaining, 1);
	assert.equal(read().lastRun, 'previous');
	sql("UPDATE jobs SET script = 'echo first\necho second'");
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
	process.env.JOB_SCRIPT_TEST = 'hidden';
	t.after(() => { delete process.env.JOB_SCRIPT_TEST; });
	await run({ ...job, isolated: false, script: 'test "$PWD" = "$HOME"\ntest -z "$JOB_SCRIPT_TEST"\necho ok' });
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
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, script) VALUES
		('empty', '123', 'Read', '* * * * *', ''),
		('spaces', '123', 'Read', '* * * * *', ' \t\n ');`);
	for (const job of store.loadAllJobs()) {
		assert.equal(job.script, null);
		await run(job);
	}
	assert.deepEqual(runs.map(r => r.prompt), ['Read', 'Read']);
});

test('a command reading stdin cannot consume the remaining pre-check script', async t => {
	const { run, job, runs } = setup(t);
	await run({ ...job, script: "cat\necho after\ncat <<'END'\n$HOME\nEND\n" });
	assert.match(runs[0].prompt, /^Read\n\n\[.*\]\nafter\n\$HOME\n$/);
});

test('a pre-check failure never forwards partial output or consumes a run', async t => {
	const { run, job, runs, messages, store, sql } = setup(t);
	sql("INSERT INTO jobs (id, channel_id, prompt, cron, remaining) VALUES ('test', '123', 'Read', '* * * * *', 1)");
	await run({ ...job, script: 'echo private; false | cat; echo ignored' });
	assert.equal(messages.length, 1);
	assert.match(messages[0], /Pre-check failed .*exit code 1/);
	assert.doesNotMatch(messages[0], /private/);
	assert.equal(store.loadAllJobs()[0].remaining, 1);
	assert.equal(store.loadAllJobs()[0].lastRun, null);
	assert.deepEqual(runs, []);
});

test('timeout and combined stdout/stderr byte limit fail closed', async t => {
	const { run, job, runs, messages } = setup(t);
	await run({ ...job, script: 'exec sleep 3' });
	await run({ ...job, id: 'large', script: 'echo é; printf "%254s" x >&2' });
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
	await run({ ...job, mode: 'sandbox', script: 'echo unexpected' });
	assert.deepEqual(calls, [{ busy: false, args: ['-c', '--', 'echo unexpected'], input: undefined }]);
	assert.match(messages[0], /Pre-check failed/);
	assert.deepEqual(runs, []);
});

test('a sandbox check forwards only stdout to the sandbox agent', async t => {
	const { run, job, runs, store, sandboxFile } = setup(t, () => ({ code: 0, stdout: 'a\0b', stderr: 'private' }));
	store.ensureDb(sandboxFile);
	await run({ ...job, mode: 'sandbox', script: 'echo unexpected' });
	assert.equal(runs[0].mode, 'sandbox');
	assert.match(runs[0].prompt, /^Read\n\n\[.*\]\na\\0b$/);
});

test('jobs with neither a script nor a prompt are ignored', t => {
	const { sql, store } = setup(t);
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, script) VALUES
		('empty', '123', '', '* * * * *', NULL),
		('blank', '123', ' \n', '* * * * *', '\t ');`);
	assert.deepEqual(store.loadAllJobs(), []);
});

test('script-only output goes directly to Discord without mentions or agent processing', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const { sql, store, run, messages, deliveries, runs } = setup(t);
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, script, remaining, last_session_id)
		VALUES ('direct', '123', '', '* * * * *',
			'echo @everyone; echo "[[attach: /example]]"; echo NOTIFY_NONE; echo private >&2', 2, 'old');`);
	const [job] = store.loadAllJobs();
	await run(job);
	await run(job);
	assert.deepEqual(runs, []);
	assert.deepEqual(messages, ["📋 **Job 'direct'**\n@everyone\n[[attach: /example]]\nNOTIFY_NONE\n"]);
	assert.deepEqual(deliveries, [{ id: '123', files: [], options: { allowedMentions: { parse: [] } } }]);
	const [saved] = store.loadAllJobs();
	assert.equal(saved.remaining, 1);
	assert.ok(saved.lastRun);
	assert.equal(saved.lastSessionId, null);
});

test('a silent standalone script consumes a one-shot even with a whitespace prompt', async t => {
	const { sql, store, run, runs, messages } = setup(t);
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, script, remaining)
		VALUES ('quiet', '123', ' \t\n', '* * * * *', 'echo " "; echo note >&2', 1);`);
	await run(store.loadAllJobs()[0]);
	assert.deepEqual(store.loadAllJobs(), []);
	assert.deepEqual(runs, []);
	assert.deepEqual(messages, []);
});

test('script-only failures count once and never publish partial output', async t => {
	const { sql, store, run, runs, messages } = setup(t);
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, script, remaining) VALUES
		('failed', '123', '', '* * * * *', 'echo private; exit 7', 1),
		('large', '123', '', '* * * * *', 'printf "%257s" x', 1),
		('slow', '123', '', '* * * * *', 'exec sleep 3', 1);`);
	for (const job of store.loadAllJobs().sort((a, b) => a.id.localeCompare(b.id))) await run(job);
	assert.deepEqual(store.loadAllJobs(), []);
	assert.deepEqual(runs, []);
	assert.equal(messages.length, 3);
	assert.match(messages[0], /Script failed .*exit code 7/);
	assert.doesNotMatch(messages[0], /private/);
	assert.match(messages[1], /output exceeded 256 bytes/);
	assert.match(messages[2], /exceeded .* s/);
});

test('a standalone sandbox script runs and updates only its own database', async t => {
	const { sql, store, run, runs, messages, file, sandboxFile } = setup(t, () => ({ code: 0, stdout: 'sandbox' }));
	store.ensureDb(sandboxFile);
	for (const db of [file, sandboxFile]) {
		sql(`INSERT INTO jobs (id, channel_id, prompt, cron, script, remaining)
			VALUES ('same', '123', '', '* * * * *', 'echo host', 1);`, db);
	}
	await run(store.loadAllJobs().find(job => job.mode === 'sandbox'));
	assert.deepEqual(store.loadAllJobs().map(job => job.mode), ['admin']);
	assert.deepEqual(messages, ["📋 **Job 'same'**\nsandbox"]);
	assert.deepEqual(runs, []);
});
