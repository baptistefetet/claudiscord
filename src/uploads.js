const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const {
	ADMIN_FILES_DIR,
	SANDBOX_HOST_FILES_DIR,
	SANDBOX_FILES_DIR,
	CONTAINER_NAME,
	DOCKER_CMD_TIMEOUT,
} = require('./config');
const { writeSandboxUpload, ensureContainer, DOCKER_AVAILABLE } = require('./container');
const log = require('./logger');

// Build a filesystem-safe basename and make it unique within the current batch.
// Across batches we intentionally overwrite by name (see AGENTS.md "File uploads").
function uniqueName(rawName, used) {
	const base = (path.basename(rawName || 'file').replace(/[\x00-\x1f]/g, '').trim()) || 'file';
	if (!used.has(base)) { used.add(base); return base; }
	const ext = path.extname(base);
	const stem = base.slice(0, base.length - ext.length);
	let i = 2;
	let candidate;
	do { candidate = `${stem}-${i}${ext}`; i++; } while (used.has(candidate));
	used.add(candidate);
	return candidate;
}

// Download each Discord attachment and persist it into the channel mode's
// .claudiscord/files dir. Returns the list of saved names (for the Discord echo).
// Throws on the first failed download — the caller surfaces it to the channel.
async function saveUploads(attachments, mode) {
	const useSandbox = mode === 'sandbox' && DOCKER_AVAILABLE && Boolean(SANDBOX_HOST_FILES_DIR);
	const dir = useSandbox ? SANDBOX_HOST_FILES_DIR : ADMIN_FILES_DIR;
	if (!useSandbox) fs.mkdirSync(dir, { recursive: true });

	const used = new Set();
	const names = [];
	for (const att of attachments) {
		const res = await fetch(att.url);
		if (!res.ok) throw new Error(`download failed for ${att.name || 'file'} (${res.status})`);
		const buf = Buffer.from(await res.arrayBuffer());
		const name = uniqueName(att.name, used);
		if (useSandbox) writeSandboxUpload(name, buf);
		else fs.writeFileSync(path.join(dir, name), buf);
		names.push(name);
	}
	log.info(`Saved ${names.length} upload(s) to ${dir}: ${names.join(', ')}`);
	return names;
}

// Empties the directory and prints one dot per non-directory entry removed, so
// the count survives any file name. find never follows symlinks, and in the
// sandbox it runs as the container user: a planted link is removed, never its
// target.
const CLEAN_SCRIPT = 'test -d "$1" || exit 0; exec find "$1" -mindepth 1 -type d -delete -o ! -type d -delete -printf .';

// Delete everything in a mode's uploads dir. Resolves { count, error }; count is
// what was actually removed, even when some entries failed.
function cleanUploads(mode) {
	let cmd = 'sh';
	let args = ['-c', CLEAN_SCRIPT, 'sh', ADMIN_FILES_DIR];
	if (mode === 'sandbox') {
		if (!DOCKER_AVAILABLE || !SANDBOX_HOST_FILES_DIR) return Promise.resolve({ count: 0, error: 'sandbox not available' });
		try {
			ensureContainer();
		} catch (err) {
			return Promise.resolve({ count: 0, error: err.message });
		}
		cmd = 'docker';
		args = ['exec', CONTAINER_NAME, 'sh', '-c', CLEAN_SCRIPT, 'sh', SANDBOX_FILES_DIR];
	}
	return new Promise(resolve => execFile(cmd, args, { encoding: 'utf8', timeout: DOCKER_CMD_TIMEOUT },
		(err, stdout, stderr) => resolve({
			count: (stdout || '').length,
			error: err ? (String(stderr || '').trim() || err.message) : null,
		})));
}

module.exports = { saveUploads, cleanUploads };
