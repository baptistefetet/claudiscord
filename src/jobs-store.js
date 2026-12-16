const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const cron = require('node-cron');
const {
	ADMIN_JOBS_FILE,
	SANDBOX_HOST_JOBS_FILE,
	SANDBOX_JOBS_FILE,
	JOB_SCRIPTS_DIR,
} = require('./config');
const log = require('./logger');

const REQUIRED_FIELDS = ['id', 'prompt', 'cron', 'channelId'];
const SCRIPT_RUNNERS = {
	sh: ['bash', '-eo', 'pipefail'],
	js: ['node'], mjs: ['node'], cjs: ['node'],
	py: ['python3'],
};

function scriptRunner({ id, script }) {
	if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
	const ext = path.extname(script).slice(1);
	if (!Object.hasOwn(SCRIPT_RUNNERS, ext) || script !== `${JOB_SCRIPTS_DIR}/${id}.${ext}`) return null;
	return SCRIPT_RUNNERS[ext];
}

// Reject mistakes at the agent's INSERT or UPDATE, before a job can run.
function scriptGuard(name, event) {
	const paths = Object.keys(SCRIPT_RUNNERS).map(ext => `'${JOB_SCRIPTS_DIR}/' || NEW.id || '.${ext}'`);
	return `CREATE TRIGGER IF NOT EXISTS ${name} BEFORE ${event} ON jobs
	WHEN trim(NEW.script, char(9,10,11,12,13,32)) <> '' AND (
		NEW.id = '' OR NEW.id GLOB '*[^A-Za-z0-9_-]*' OR NEW.script NOT IN (${paths.join(', ')})
	) BEGIN
		SELECT RAISE(ABORT, 'Expected ${JOB_SCRIPTS_DIR}/<job-id>.<extension> in script');
	END;`;
}

// STRICT rejects mistyped values at insert time — the table is also written
// by agents through the sqlite3 CLI, outside claudiscord's validation.
const SCHEMA = `
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS jobs (
	id              TEXT PRIMARY KEY,
	channel_id      TEXT NOT NULL,
	channel_name    TEXT,
	prompt          TEXT NOT NULL,
	cron            TEXT NOT NULL,
	remaining       INTEGER NOT NULL DEFAULT 0,
	isolated        INTEGER NOT NULL DEFAULT 1 CHECK (isolated IN (0, 1)),
	created         TEXT,
	last_run        TEXT,
	last_session_id TEXT,
	description     TEXT,
	script          TEXT
) STRICT;
-- Also catch direct DELETEs from agents. A replacement with the same ID owns its files.
CREATE TABLE IF NOT EXISTS deleted_jobs (id TEXT PRIMARY KEY) STRICT;
CREATE TRIGGER IF NOT EXISTS queue_script_cleanup AFTER DELETE ON jobs BEGIN
	INSERT OR IGNORE INTO deleted_jobs(id) VALUES (OLD.id);
END;
CREATE TRIGGER IF NOT EXISTS keep_reused_scripts AFTER INSERT ON jobs BEGIN
	DELETE FROM deleted_jobs WHERE id = NEW.id;
END;
`;

function fileFor(mode) {
	if (mode === 'admin') return ADMIN_JOBS_FILE;
	if (mode === 'sandbox') {
		if (!SANDBOX_HOST_JOBS_FILE) throw new Error('Sandbox is not configured (SANDBOX_HOME unset)');
		return SANDBOX_HOST_JOBS_FILE;
	}
	throw new Error(`Unknown job mode: ${mode}`);
}

// busy_timeout is per-connection, so every invocation must set it. The
// .timeout dot-command (unlike PRAGMA busy_timeout) emits no result row,
// which would corrupt -json output.
function runSqlite(file, sql, { json = false } = {}) {
	// The sandbox user owns its database directory. Never follow a replacement link as root.
	const args = ['-bail', '-nofollow', ...(json ? ['-json'] : []), file];
	return execFileSync('sqlite3', args, {
		input: `.timeout 5000\n${sql}`,
		stdio: 'pipe',
		encoding: 'utf8',
	});
}

function sqlLit(value) {
	if (value === null || value === undefined) return 'NULL';
	return `'${String(value).replace(/'/g, "''")}'`;
}

function ensureDb(file) {
	// Convert only exact launchers of a job's own file. Never parse arbitrary shell
	// code or drop a check, which would turn its prompt into an unconditional run.
	const dir = path.join(path.dirname(file === SANDBOX_HOST_JOBS_FILE ? SANDBOX_JOBS_FILE : file), JOB_SCRIPTS_DIR);
	const runners = Object.entries(SCRIPT_RUNNERS).map(([ext, argv]) => `('${argv.join(' ')}', '.${ext}')`);
	runSqlite(file, `${SCHEMA}
		WITH runners(cmd, ext) AS (VALUES ${runners.join(', ')})
		UPDATE jobs SET script = '${JOB_SCRIPTS_DIR}/' || id || ext FROM runners
		WHERE (SELECT user_version FROM pragma_user_version) < 8
		  AND script IN (cmd || ' ' || ${sqlLit(dir + '/')} || id || ext,
		                 cmd || ' "' || ${sqlLit(dir + '/')} || id || ext || '"');
		${scriptGuard('check_script_insert', 'INSERT')}
		${scriptGuard('check_script_update', 'UPDATE OF id, script')}
		PRAGMA user_version = 8;
		COMMIT;`);
}

// The sandbox controls both directory names. Pin each directory without following
// links, then unlink only direct children whose exact filename stem is a deleted ID.
function removeScripts(file, ids) {
	const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
	const state = fs.openSync(path.dirname(file), flags);
	let scripts;
	try {
		scripts = fs.openSync(`/proc/self/fd/${state}/${JOB_SCRIPTS_DIR}`, flags);
		const dir = `/proc/self/fd/${scripts}`;
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isFile() && !entry.isSymbolicLink()) continue;
			const { name, ext } = path.parse(entry.name);
			if (ext && ids.has(name)) fs.rmSync(path.join(dir, entry.name), { force: true });
		}
	} catch (err) {
		if (scripts !== undefined || err.code !== 'ENOENT') throw err;
	} finally {
		if (scripts !== undefined) fs.closeSync(scripts);
		fs.closeSync(state);
	}
}

// Acknowledge after unlinking. A failed cleanup can retry on the next reload,
// even after a restart. Never infer deletions from a missing or invalid job list.
function cleanupScripts(file, ids) {
	if (!ids.size) return;
	try {
		removeScripts(file, ids);
		runSqlite(file, `DELETE FROM deleted_jobs WHERE id IN (${[...ids].map(sqlLit).join(',')});`);
	} catch (err) {
		log.warn(`Failed to clean job scripts for ${file}: ${err.message}`);
	}
}

function rowToJob(row) {
	return {
		id: row.id,
		prompt: row.prompt?.trim() === '' ? '' : row.prompt,
		script: row.script?.trim() ? row.script : null,
		cron: row.cron,
		remaining: row.remaining,
		isolated: row.isolated !== 0,
		channelId: row.channel_id,
		channelName: row.channel_name,
		created: row.created,
		lastRun: row.last_run,
		lastSessionId: row.last_session_id,
		description: row.description,
	};
}

function readJobsDb(file) {
	// Opening a missing database would create an empty root-owned file (the
	// sandbox db must stay owned by the container user), so bail out first.
	if (!fs.existsSync(file)) return [];
	try {
		// Read active and deleted IDs in one snapshot, including jobs with invalid schedules.
		const out = runSqlite(file, `
			WITH ids AS (SELECT id FROM jobs UNION ALL SELECT id FROM deleted_jobs)
			SELECT ids.id, jobs.id IS NULL AS deleted, channel_id, channel_name, prompt, script,
				cron, remaining, isolated, created, last_run, last_session_id, description
			FROM ids LEFT JOIN jobs USING (id);`, { json: true });
		const rows = out.trim() ? JSON.parse(out) : [];
		cleanupScripts(file, new Set(rows.filter(row => row.deleted).map(row => row.id)));
		return rows.filter(row => !row.deleted).map(rowToJob);
	} catch (err) {
		log.warn(`Failed to read jobs db ${file}: ${err.message}`);
		return [];
	}
}

function validateJob(job) {
	if (!job || typeof job !== 'object') return false;
	for (const field of REQUIRED_FIELDS) {
		if (job[field] === undefined || job[field] === null) return false;
	}
	if (typeof job.id !== 'string' || !job.id) return false;
	if (typeof job.prompt !== 'string' || (!job.prompt && !job.script)) return false;
	if (job.script && !scriptRunner(job)) {
		log.warn(`Job '${job.id}' needs a script path like ${JOB_SCRIPTS_DIR}/${job.id}.sh`);
		return false;
	}
	if (typeof job.cron !== 'string' || !cron.validate(job.cron)) return false;
	if (typeof job.channelId !== 'string' || !job.channelId) return false;
	return true;
}

/**
 * Load jobs from both admin and sandbox databases. Each returned job has
 * `mode` stamped on it so the scheduler knows where to run and which
 * database to update.
 */
function loadAllJobs() {
	const admin = readJobsDb(ADMIN_JOBS_FILE)
		.filter(j => {
			if (validateJob(j)) return true;
			log.warn(`Skipping invalid admin job '${j.id}'`);
			return false;
		})
		.map(j => ({ ...j, mode: 'admin' }));
	const sandbox = SANDBOX_HOST_JOBS_FILE
		? readJobsDb(SANDBOX_HOST_JOBS_FILE)
			.filter(j => {
				if (validateJob(j)) return true;
				log.warn(`Skipping invalid sandbox job '${j.id}'`);
				return false;
			})
			.map(j => ({ ...j, mode: 'sandbox' }))
		: [];
	return [...admin, ...sandbox];
}

function jobKey(job) {
	return `${job.mode}:${job.id}`;
}

/**
 * Update lastRun / remaining / channelName for a job, atomically in a single
 * sqlite3 transaction. If remaining reaches 0, the job row is deleted.
 * Returns true if the job was removed.
 */
function recordJobRun(job, { channelName = null, lastSessionId = null } = {}) {
	const file = fileFor(job.mode);
	const id = sqlLit(job.id);
	const sets = [`last_run = ${sqlLit(new Date().toISOString())}`];
	if (channelName) sets.push(`channel_name = ${sqlLit(channelName)}`);
	// Diagnostic only: UUID of the agent session for this run (Claude/Codex
	// transcript on disk), never resumed from here. An isolated job allocates a
	// fresh one each run; a non-isolated one reports the channel's own session.
	if (lastSessionId || !job.prompt) sets.push(`last_session_id = ${sqlLit(lastSessionId)}`);

	// changes() inside the DELETE's WHERE still reports the decrement UPDATE
	// (it only refreshes once the DELETE completes), so an infinite job
	// (remaining = 0, never decremented) is not swept up. The final SELECT
	// reads the DELETE's own count.
	const out = runSqlite(file, `
BEGIN IMMEDIATE;
UPDATE jobs SET ${sets.join(', ')} WHERE id = ${id};
UPDATE jobs SET remaining = remaining - 1 WHERE id = ${id} AND remaining > 0;
DELETE FROM jobs WHERE id = ${id} AND remaining = 0 AND changes() > 0;
COMMIT;
SELECT changes() AS removed;
`, { json: true });

	const removed = JSON.parse(out)[0].removed > 0;
	if (removed) log.info(`Job '${jobKey(job)}' removed (remaining reached 0)`);
	return removed;
}

/**
 * Remove a job row outright, bypassing the `remaining` lifecycle. Returns false
 * when the row was already gone — the eager cleanup may have deleted it first,
 * and its notification must not be doubled.
 */
function deleteJob(job) {
	const out = runSqlite(fileFor(job.mode), `
DELETE FROM jobs WHERE id = ${sqlLit(job.id)};
SELECT changes() AS removed;
`, { json: true });
	return JSON.parse(out)[0].removed > 0;
}

/**
 * Remove every non-isolated job bound to a channel, in BOTH databases, and
 * return what was removed. Both are swept because a job's mode is the database
 * it lives in: a channel that just switched mode would otherwise strand the
 * rows of the mode it left. One unreachable database (sandbox home not mounted)
 * must not sink the other, hence the per-file catch.
 */
function deleteNonIsolatedJobs(channelId) {
	const cid = sqlLit(channelId);
	const removed = [];
	for (const mode of ['admin', 'sandbox']) {
		let file;
		try { file = fileFor(mode); } catch { continue; }
		if (!fs.existsSync(file)) continue;
		try {
			// The SELECT is the only statement producing rows, so it owns the -json
			// output; reading it inside the transaction keeps it in sync with the
			// DELETE. Nothing is printed at all when no row matches.
			const out = runSqlite(file, `
BEGIN IMMEDIATE;
SELECT id FROM jobs WHERE channel_id = ${cid} AND isolated = 0;
DELETE FROM jobs WHERE channel_id = ${cid} AND isolated = 0;
COMMIT;
`, { json: true });
			for (const row of (out.trim() ? JSON.parse(out) : [])) removed.push({ mode, id: row.id });
		} catch (err) {
			log.warn(`Failed to delete non-isolated jobs of channel ${channelId} in ${mode} db: ${err.message}`);
		}
	}
	return removed;
}

module.exports = { loadAllJobs, jobKey, scriptRunner, recordJobRun, deleteJob, deleteNonIsolatedJobs, ensureDb };
