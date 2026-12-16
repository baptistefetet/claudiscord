const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } = require('node:fs');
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
	const scripts = home + '/.claudiscord/scripts';
	const sandboxScripts = home + '/sandbox/.claudiscord/scripts';
	for (const dir of [scripts, sandboxScripts]) mkdirSync(dir, { recursive: true });
	const file = home + '/.claudiscord/jobs.db';
	const sandboxFile = home + '/sandbox/.claudiscord/jobs.db';
	const config = {
		ADMIN_JOBS_FILE: file, ADMIN_USER_HOME: home, SANDBOX_USER_HOME: '/home/claude',
		SANDBOX_HOST_JOBS_FILE: sandboxFile, SANDBOX_JOBS_FILE: '/home/claude/.claudiscord/jobs.db',
		STATE_DIR: '.claudiscord', JOB_SCRIPTS_DIR: 'scripts',
		ADMIN_SESSIONS_FILE: home + '/sessions.json', VALID_AGENTS: ['codex'], CHANNEL_DEFAULT_AGENT: 'codex',
		JOB_SCRIPT_TIMEOUT_MS: 500, JOB_SCRIPT_MAX_BYTES: 256, KILL_GRACE_MS: 50,
	};
	const runs = [];
	const messages = [];
	const deliveries = [];
	const stubs = {
		'./config': config,
		'./logger': { info() {}, warn() {}, error() {} },
		'./container': { spawnSandboxScript },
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
	store.ensureDb(file);
	const sessions = load('sessions', stubs);
	stubs['./sessions'] = sessions;
	stubs['./jobs-store'] = store;
	stubs['./spawn'] = load('spawn', stubs);
	const { run, reloadJobs, handleSessionCleared } = load('scheduler', stubs, '{ run: executeJob, ...module.exports }');
	sessions.onSessionCleared(handleSessionCleared);
	const sql = (query, db = file) => execFileSync('sqlite3', ['-bail', db, '.timeout 5000', query], {
		encoding: 'utf8', stdio: 'pipe',
	}).trim();
	const job = { id: 'test', channelId: '123', prompt: 'Read', mode: 'admin', isolated: true };
	function script(source, id = job.id, ext = 'sh') {
		writeFileSync(`${scripts}/${id}.${ext}`, source);
		return `scripts/${id}.${ext}`;
	}
	return { file, sandboxFile, scripts, sandboxScripts, script, store, sessions, sql, run, reloadJobs, job, runs, messages, deliveries };
}

test('a session reset removes only the matching jobs and their scripts across both databases', t => {
	const { sandboxFile, scripts, sandboxScripts, store, sessions, sql, messages, deliveries } = setup(t);
	store.ensureDb(sandboxFile);
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, isolated) VALUES
		('follow-up', '123', 'Read', '* * * * *', 0),
		('monitor', '123', 'Check', '* * * * *', 1);`);
	sql(`INSERT INTO jobs (id, channel_id, prompt, script, cron, isolated) VALUES
		('watch', '123', '', 'scripts/watch.mjs', '* * * * *', 0),
		('other', '456', 'Read', NULL, '* * * * *', 0);`, sandboxFile);
	for (const dir of [scripts, sandboxScripts]) {
		for (const name of ['follow-up.sh', 'watch.mjs', 'monitor.py', 'other.sh']) writeFileSync(dir + '/' + name, '');
	}
	sessions.setSessionId('123', 'active');
	sessions.clearChannel('123');
	assert.equal(existsSync(scripts + '/follow-up.sh'), false);
	assert.equal(existsSync(sandboxScripts + '/watch.mjs'), false);
	assert.ok(existsSync(scripts + '/watch.mjs'));
	assert.ok(existsSync(sandboxScripts + '/follow-up.sh'));
	assert.ok(existsSync(scripts + '/monitor.py'));
	assert.ok(existsSync(sandboxScripts + '/other.sh'));
	assert.deepEqual(store.loadAllJobs().map(job => job.id), ['monitor', 'other']);
	assert.deepEqual(deliveries.map(d => d.id), ['123']);
	assert.match(messages[0], /2 non-isolated job.*deleted.*session reset.*`follow-up`, `watch`/);
	sessions.setSessionId('123', 'next');
	sessions.clearChannel('123');
	assert.equal(messages.length, 1);
});

test('upgrading preserves existing jobs and cleanup survives a restart', t => {
	const { file, scripts, sql, store } = setup(t);
	sql(`DROP TRIGGER queue_script_cleanup;
		DROP TRIGGER keep_reused_scripts;
		DROP TRIGGER check_script_insert;
		DROP TRIGGER check_script_update;
		DROP TABLE deleted_jobs;
		PRAGMA user_version = 6;
		INSERT INTO jobs (id, channel_id, prompt, cron, script)
		VALUES ('check', '123', 'Read', '* * * * *', 'bash -eo pipefail "${scripts}/check.sh"');`);
	store.ensureDb(file);
	assert.equal(sql('PRAGMA user_version'), '8');
	assert.equal(store.loadAllJobs()[0].script, 'scripts/check.sh');
	writeFileSync(scripts + '/check.sh', '');
	sql("DELETE FROM jobs WHERE id = 'check'");
	store.ensureDb(file);
	assert.deepEqual(store.loadAllJobs(), []);
	assert.equal(existsSync(scripts + '/check.sh'), false);
});

test('startup converts exact file launchers in each environment and skips unrecognized commands', t => {
	const { file, sandboxFile, scripts, sql, store } = setup(t);
	store.ensureDb(sandboxFile);
	for (const db of [file, sandboxFile]) {
		const dir = db === file ? scripts : '/home/claude/.claudiscord/scripts';
		sql(`DROP TRIGGER check_script_insert;
			DROP TRIGGER check_script_update;
			PRAGMA user_version = 7;
			INSERT INTO jobs (id, channel_id, prompt, cron, script) VALUES
				('watch', '123', 'Read', '* * * * *', 'node ${dir}/watch.mjs'),
				('args', '123', 'Read', '* * * * *', 'node ${dir}/args.mjs reply'),
				('inline', '123', 'Read', '* * * * *', 'echo ok');`, db);
		store.ensureDb(db);
		store.ensureDb(db);
		assert.equal(sql("SELECT script FROM jobs WHERE id='watch'", db), 'scripts/watch.mjs');
		assert.equal(sql("SELECT script FROM jobs WHERE id='inline'", db), 'echo ok');
	}
	assert.deepEqual(store.loadAllJobs().map(j => j.mode + ':' + j.id), ['admin:watch', 'sandbox:watch']);
});

test('SQLite only accepts a relative script path owned by this job', t => {
	const { sql } = setup(t);
	const insert = "INSERT INTO jobs (id, channel_id, prompt, cron, script) VALUES ('test','123','','* * * * *',";
	assert.throws(() => sql(insert + "'df -P /')"), /Expected scripts/);
	sql(insert + "'scripts/test.sh')");
	for (const value of ['bash scripts/test.sh', '/scripts/test.sh', '../test.sh', 'scripts/../test.sh',
		'scripts/other.sh', 'scripts/test.sh arg', 'scripts/test.txt', 'scripts/test.extra.sh']) {
		assert.throws(() => sql(`UPDATE jobs SET script='${value}'`), /Expected scripts/);
	}
	assert.throws(() => sql("UPDATE jobs SET id='other'"), /Expected scripts/);
	assert.equal(sql('SELECT script FROM jobs'), 'scripts/test.sh');
});

test('non-executable Node scripts run with no extra arguments', async t => {
	const { job, run, runs, script } = setup(t);
	await run({ ...job, script: script("console.log(process.argv.length, import.meta.filename)", job.id, 'mjs') });
	assert.match(runs[0].prompt, /\n2 .*\/\.claudiscord\/scripts\/test\.mjs\n$/);
});

test('missing files and links to other scripts never trigger the agent', async t => {
	const { job, run, runs, messages, scripts, script } = setup(t);
	script('echo unexpected', 'other');
	symlinkSync('other.sh', scripts + '/test.sh');
	await run({ ...job, script: 'scripts/test.sh' });
	await run({ ...job, id: 'missing', script: 'scripts/missing.sh' });
	assert.deepEqual(runs, []);
	assert.equal(messages.length, 2);
	for (const message of messages) assert.match(message, /Pre-check failed/);
});

test('a reload cleans up committed SQL deletes, preserving other files and reused IDs', t => {
	const { sql, scripts, reloadJobs } = setup(t);
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron) VALUES
		('task', '123', 'Run', '* * * * *'), ('retained', '123', 'Run', '* * * * *');`);
	for (const name of ['task.sh', 'task.mjs', 'task.extra.sh', 'task-2.sh', 'retained.sh']) {
		writeFileSync(scripts + '/' + name, '');
	}
	sql('BEGIN IMMEDIATE; DELETE FROM jobs; ROLLBACK;');
	reloadJobs();
	assert.ok(existsSync(scripts + '/task.sh'));
	sql(`BEGIN IMMEDIATE;
		DELETE FROM jobs;
		INSERT INTO jobs (id, channel_id, prompt, cron) VALUES ('retained', '456', 'New', '* * * * *');
		COMMIT;`);
	reloadJobs();
	assert.equal(existsSync(scripts + '/task.sh'), false);
	assert.equal(existsSync(scripts + '/task.mjs'), false);
	assert.ok(existsSync(scripts + '/task.extra.sh'));
	assert.ok(existsSync(scripts + '/task-2.sh'));
	assert.ok(existsSync(scripts + '/retained.sh'));
	assert.equal(sql('SELECT count(*) FROM deleted_jobs'), '0');
});

test('sandbox cleanup never follows links and retries after a directory is restored', t => {
	const { sql, scripts, sandboxFile, sandboxScripts, store, reloadJobs } = setup(t);
	store.ensureDb(sandboxFile);
	writeFileSync(scripts + '/same.sh', 'keep');
	rmSync(sandboxScripts, { recursive: true });
	symlinkSync(scripts, sandboxScripts);
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron) VALUES ('same','123','Run','* * * * *');`, sandboxFile);
	assert.equal(store.deleteJob({ mode: 'sandbox', id: 'same' }), true);
	reloadJobs();
	assert.equal(readFileSync(scripts + '/same.sh', 'utf8'), 'keep');
	assert.equal(sql('SELECT id FROM deleted_jobs', sandboxFile), 'same');
	unlinkSync(sandboxScripts);
	mkdirSync(sandboxScripts);
	symlinkSync(scripts + '/same.sh', sandboxScripts + '/same.sh');
	reloadJobs();
	assert.equal(existsSync(sandboxScripts + '/same.sh'), false);
	assert.ok(existsSync(scripts + '/same.sh'));
	assert.equal(sql('SELECT count(*) FROM deleted_jobs', sandboxFile), '0');
});

test('blank output leaves a one-shot pending until a check returns data', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const { file, scripts, store, sql, run, runs, messages } = setup(t);
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, remaining, last_run)
		VALUES ('once', '123', 'Read', '* * * * *', 1, 'previous');`);
	store.ensureDb(file);
	const read = () => store.loadAllJobs()[0];
	assert.equal(read().script, null);
	writeFileSync(scripts + '/once.sh', 'echo diagnostic >&2\necho " "');
	sql("UPDATE jobs SET script = 'scripts/once.sh'");
	await run(read());
	assert.deepEqual(runs, []);
	assert.deepEqual(messages, []);
	assert.equal(read().remaining, 1);
	assert.equal(read().lastRun, 'previous');
	assert.ok(existsSync(scripts + '/once.sh'));
	writeFileSync(scripts + '/once.sh', 'echo first\necho second');
	await run(read());
	assert.deepEqual(runs, []);
	t.mock.timers.tick(60_000);
	await run(read());
	assert.match(runs[0].prompt, /^Read\n\n\[.*untrusted.*\]\nfirst\nsecond\n$/);
	assert.equal(runs[0].options.sessionId, null);
	assert.equal(existsSync(scripts + '/once.sh'), false);
	assert.equal(read(), undefined);
});

test('a live session gets data without the service environment or Bash source', async t => {
	const { run, job, runs, script } = setup(t);
	process.env.JOB_SCRIPT_TEST = 'hidden';
	t.after(() => { delete process.env.JOB_SCRIPT_TEST; });
	await run({ ...job, isolated: false, script: script('test "$PWD" = "$HOME"\ntest -z "$JOB_SCRIPT_TEST"\necho ok') });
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
	const { run, job, runs, script } = setup(t);
	await run({ ...job, script: script("cat\necho after\ncat <<'END'\n$HOME\nEND\n") });
	assert.match(runs[0].prompt, /^Read\n\n\[.*\]\nafter\n\$HOME\n$/);
});

test('a pre-check failure never forwards partial output or consumes a run', async t => {
	const { run, job, runs, messages, store, sql, script } = setup(t);
	sql("INSERT INTO jobs (id, channel_id, prompt, cron, remaining) VALUES ('test', '123', 'Read', '* * * * *', 1)");
	await run({ ...job, script: script('echo private; false | cat; echo ignored') });
	assert.equal(messages.length, 1);
	assert.match(messages[0], /Pre-check failed .*exit code 1/);
	assert.doesNotMatch(messages[0], /private/);
	assert.equal(store.loadAllJobs()[0].remaining, 1);
	assert.equal(store.loadAllJobs()[0].lastRun, null);
	assert.deepEqual(runs, []);
});

test('timeout and combined stdout/stderr byte limit fail closed', async t => {
	const { run, job, runs, messages, script } = setup(t);
	await run({ ...job, script: script('exec sleep 3') });
	await run({ ...job, id: 'large', script: script('echo é; printf "%254s" x >&2', 'large') });
	assert.match(messages[0], /exceeded .* s/);
	assert.match(messages[1], /output exceeded 256 bytes/);
	assert.deepEqual(runs, []);
});

test('sandbox checks run outside the channel queue and never fall back to host Bash', async t => {
	const calls = [];
	const { run, job, runs, messages } = setup(t, (args, options) => {
		calls.push({ busy: queue.isBusy(job.channelId), args: args.slice(-4), input: options.input });
		throw new Error('no Docker');
	});
	await run({ ...job, mode: 'sandbox', script: 'scripts/test.sh' });
	assert.deepEqual(calls, [{ busy: false, args: ['/home/claude/.claudiscord/scripts/test.sh', 'bash', '-eo', 'pipefail'], input: undefined }]);
	assert.match(messages[0], /Pre-check failed/);
	assert.deepEqual(runs, []);
});

test('a sandbox check forwards only stdout to the sandbox agent', async t => {
	const { run, job, runs, store, sandboxFile } = setup(t, () => ({ code: 0, stdout: 'a\0b', stderr: 'private' }));
	store.ensureDb(sandboxFile);
	await run({ ...job, mode: 'sandbox', script: 'scripts/test.mjs' });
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
	const { sql, store, run, messages, deliveries, runs, script } = setup(t);
	script('echo @everyone; echo "[[attach: /example]]"; echo NOTIFY_NONE; echo private >&2', 'direct');
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, script, remaining, last_session_id)
		VALUES ('direct', '123', '', '* * * * *', 'scripts/direct.sh', 2, 'old');`);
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
	const { sql, store, run, runs, messages, script } = setup(t);
	script('echo " "; echo note >&2', 'quiet');
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, script, remaining)
		VALUES ('quiet', '123', ' \t\n', '* * * * *', 'scripts/quiet.sh', 1);`);
	await run(store.loadAllJobs()[0]);
	assert.deepEqual(store.loadAllJobs(), []);
	assert.deepEqual(runs, []);
	assert.deepEqual(messages, []);
});

test('script-only failures count once and never publish partial output', async t => {
	const { sql, store, run, runs, messages, script } = setup(t);
	script('echo private; exit 7', 'failed');
	script('printf "%257s" x', 'large');
	script('exec sleep 3', 'slow');
	sql(`INSERT INTO jobs (id, channel_id, prompt, cron, script, remaining) VALUES
		('failed', '123', '', '* * * * *', 'scripts/failed.sh', 1),
		('large', '123', '', '* * * * *', 'scripts/large.sh', 1),
		('slow', '123', '', '* * * * *', 'scripts/slow.sh', 1);`);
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
			VALUES ('same', '123', '', '* * * * *', 'scripts/same.sh', 1);`, db);
	}
	await run(store.loadAllJobs().find(job => job.mode === 'sandbox'));
	assert.deepEqual(store.loadAllJobs().map(job => job.mode), ['admin']);
	assert.deepEqual(messages, ["📋 **Job 'same'**\nsandbox"]);
	assert.deepEqual(runs, []);
});
