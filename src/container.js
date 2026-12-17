const { execFile, execFileSync } = require('child_process');
const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');
const {
	CLAUDE_BIN,
	CODEX_BIN,
	SANDBOX_HOST_HOME,
	SANDBOX_USER_HOME,
	SANDBOX_CODEX_HOME,
	STATE_DIR,
	JOBS_FILENAME,
	JOB_SCRIPTS_DIR,
	SCHEDULING_DOC_FILENAME,
	CONTAINER_NAME,
	DOCKER_IMAGE,
	CONTAINER_CPUS,
	DOCKER_CMD_TIMEOUT,
} = require('./config');
const { getDefaultAgentsMd, getSchedulingDoc } = require('./prompts');
const { ensureDb } = require('./jobs-store');
const { spawnCollect, probeVersion } = require('./spawn');
const log = require('./logger');

const DOCKERFILE_DIR = path.resolve(__dirname, '..');
const SANDBOX_CODEX_CONFIG = `cli_auth_credentials_store = "file"
`;

// Where the host CLIs appear inside the container. The image reaches each one
// through a wrapper in /usr/local/bin that picks the highest version present in
// the corresponding mount.
const CLAUDE_BIN_MOUNT = '/opt/claude-bin';
const CODEX_RELEASES_MOUNT = '/opt/codex-releases';

// Env var naming a run's process tree inside the container, for `/stop`.
const RUN_MARKER = 'CLAUDISCORD_RUN';

// UID/GID of the 'claude' user inside the container. By convention the
// container is built (via scripts/rebuild-sandbox.sh) with IDs that match
// SANDBOX_HOME's owner, so we read them back from the directory itself.
// Falls back to 1001:1001 if the directory doesn't exist yet.
function readSandboxIds() {
	try {
		const st = fs.statSync(SANDBOX_HOST_HOME);
		return { uid: st.uid, gid: st.gid };
	} catch {
		return { uid: 1001, gid: 1001 };
	}
}
const { uid: SANDBOX_UID, gid: SANDBOX_GID } = readSandboxIds();

// Sandbox availability: requires both Docker installed AND SANDBOX_HOME
// configured. Either missing piece disables sandbox mode gracefully.
// The flag is exported as DOCKER_AVAILABLE for backward compat with callers,
// but it now reflects the combined precondition.
let DOCKER_AVAILABLE = true;
try {
	execFileSync('docker', ['--version'], { stdio: 'ignore', timeout: 5000 });
} catch {
	DOCKER_AVAILABLE = false;
	log.warn('Docker not detected — sandbox mode disabled');
}
if (DOCKER_AVAILABLE && !SANDBOX_HOST_HOME) {
	DOCKER_AVAILABLE = false;
	log.warn('SANDBOX_HOME unset — sandbox mode disabled');
}

function docker(...args) {
	return execFileSync('docker', args, { encoding: 'utf8', timeout: DOCKER_CMD_TIMEOUT }).trim();
}

// docker inspect on a non-existent object prints a Go template error to
// stderr that we otherwise don't care about (we already treat the throw as
// "doesn't exist"). Silencing stderr here keeps journald clean.
function dockerQuiet(...args) {
	return execFileSync('docker', args, {
		encoding: 'utf8',
		timeout: DOCKER_CMD_TIMEOUT,
		stdio: ['ignore', 'pipe', 'ignore'],
	}).trim();
}

function ensureImage() {
	if (!DOCKER_AVAILABLE) return;
	try {
		dockerQuiet('image', 'inspect', DOCKER_IMAGE);
		log.info(`Docker image '${DOCKER_IMAGE}' found`);
	} catch {
		log.info(`Docker image '${DOCKER_IMAGE}' not found, building...`);
		execFileSync('docker', ['build', '-t', DOCKER_IMAGE, DOCKERFILE_DIR], {
			encoding: 'utf8',
			timeout: 600000,
			stdio: 'inherit',
		});
		log.info(`Docker image '${DOCKER_IMAGE}' built`);
	}
}

function chownContainerUser(target) {
	try {
		execFileSync('chown', ['-h', `${SANDBOX_UID}:${SANDBOX_GID}`, target], { timeout: 5000 });
	} catch (err) {
		log.warn(`chown ${target} failed: ${err.message}`);
	}
}

// The sandbox owns its home and can plant symlinks there: lstat (a dangling symlink
// counts as present), refuse non-directories, and create files with O_EXCL so root
// never writes through a link. Created entries are handed to the container user.
const lexists = (p) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;

function ensureSandboxDir(dir) {
	if (!lexists(dir)) {
		fs.mkdirSync(dir);
		chownContainerUser(dir);
	} else if (!fs.lstatSync(dir).isDirectory()) {
		throw new Error(`${dir} is not a directory`);
	}
}

function seedSandboxFile(file, content, mode = 0o644) {
	if (lexists(file)) return false;
	fs.writeFileSync(file, content, { flag: 'wx', mode });
	chownContainerUser(file);
	return true;
}

function ensureStorage() {
	const home = SANDBOX_HOST_HOME;
	const isNew = !fs.existsSync(home);
	fs.mkdirSync(home, { recursive: true });
	if (isNew) chownContainerUser(home);

	// Seed a default AGENTS.md (customizable)
	if (seedSandboxFile(path.join(home, 'AGENTS.md'), getDefaultAgentsMd())) log.info(`Created AGENTS.md in ${home}`);

	ensureSandboxDir(path.join(home, '.claude'));
	const codexDir = path.join(home, '.codex');
	ensureSandboxDir(codexDir);
	seedSandboxFile(path.join(codexDir, 'config.toml'), SANDBOX_CODEX_CONFIG, 0o600);

	ensureSandboxDir(path.join(home, STATE_DIR));
	ensureSandboxDir(path.join(home, STATE_DIR, JOB_SCRIPTS_DIR));
	const jobsFile = path.join(home, STATE_DIR, JOBS_FILENAME);
	if (!lexists(jobsFile)) {
		ensureDb(jobsFile);
		chownContainerUser(jobsFile);
	}

	// Regenerated, not seeded — a local edit is overwritten.
	refreshContainerFile(path.join(home, STATE_DIR, SCHEDULING_DOC_FILENAME), getSchedulingDoc('sandbox'));
}

/**
 * Rewrite a file the container user owns, in place, only when its content differs.
 *
 * Everything goes through ONE O_NOFOLLOW descriptor. The sandbox owns this
 * directory and can replace the file with a symlink into the host: a path-based
 * write would follow it as root, and a path-based chown would then hand the target
 * to the container user. O_NOFOLLOW turns that into an ELOOP the open reports.
 * The comparison also matters on its own — ensureStorage() runs before every
 * sandbox operation, and an unconditional write would mean a chown each time.
 */
function refreshContainerFile(file, content) {
	let fd;
	try {
		fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o644);
	} catch (err) {
		log.warn(`refresh ${file} failed: ${err.message}`);
		return;
	}
	try {
		if (fs.readFileSync(fd, 'utf8') === content) return;
		fs.ftruncateSync(fd, 0);
		fs.writeSync(fd, content, 0);
		fs.fchownSync(fd, SANDBOX_UID, SANDBOX_GID);
	} catch (err) {
		log.warn(`refresh ${file} failed: ${err.message}`);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Absolute host path of `bin`, following a PATH lookup for a bare name and the
 * whole symlink chain. null when it cannot be resolved.
 */
function resolveHostBin(bin) {
	try {
		const abs = bin.includes('/')
			? bin
			: execFileSync('which', [bin], { encoding: 'utf8', timeout: 5000 }).trim();
		return fs.realpathSync(abs);
	} catch {
		return null;
	}
}

/**
 * Mount source for the host Claude: the official installer's `versions/` dir,
 * of which the resolved binary is one `<semver>` file. The directory is the
 * source because an update writes a new file next to the old one and moves the
 * symlink — mounting the file would pin the container to the version present
 * at creation time. The image's wrapper picks the highest version at each run.
 *
 * null when the layout is not the installer's: `CLAUDE_BIN` accepts any path,
 * and mounting the parent of an arbitrary binary would expose whatever else
 * lives beside it to the sandbox.
 */
function claudeMountSource() {
	const claude = resolveHostBin(CLAUDE_BIN);
	if (!claude) {
		log.warn(`Claude binary not found at '${CLAUDE_BIN}' — sandbox Claude disabled`);
		return null;
	}
	const dir = path.dirname(claude);
	if (path.basename(dir) !== 'versions') {
		log.warn(`'${CLAUDE_BIN}' does not resolve into a Claude installer versions/ dir — sandbox Claude disabled`);
		return null;
	}
	// Read-only check: the container's non-root user must be able to traverse
	// the mount, which `scripts/rebuild-sandbox.sh` arranges once. Claudiscord
	// never changes host permissions itself — a sandbox prompt has no business
	// touching the admin environment's filesystem.
	if ((fs.statSync(dir).mode & 0o005) !== 0o005) {
		log.warn(`${dir} is not traversable by the container user — sandbox Claude will fail; rerun scripts/rebuild-sandbox.sh`);
	}
	return dir;
}

/**
 * Mount source for the host Codex: the Codex installer's `releases/` directory,
 * the resolved binary being `releases/<version>-<target>/bin/codex`. The parent
 * rather than the release because an update unpacks a new release next to the
 * old one and moves the `current` symlink — mounting one release would pin the
 * container to the version present at creation time. The image's wrapper picks
 * the highest version at each run.
 *
 * `releases/` and not `packages/standalone/` or CODEX_HOME itself: the Codex
 * installer puts the binaries under ~/.codex, alongside auth.json and
 * config.toml, and the sandbox has no business reading the admin's credentials.
 * The release dir also holds codex-resources/ and codex-path/, which the binary
 * resolves relative to itself, so the whole tree has to come along.
 *
 * null unless the resolved path has exactly that layout, so an unusual
 * `CODEX_BIN` cannot mount an unrelated tree into the sandbox.
 */
function codexMountSource() {
	const codex = resolveHostBin(CODEX_BIN);
	if (!codex) {
		log.warn(`Codex binary '${CODEX_BIN}' not found — sandbox Codex disabled`);
		return null;
	}
	const binDir = path.dirname(codex);
	const releaseDir = path.dirname(binDir);
	const releases = path.dirname(releaseDir);
	if (path.basename(binDir) !== 'bin' || path.basename(releases) !== 'releases') {
		log.warn(`'${CODEX_BIN}' does not resolve into a Codex installer releases/ dir — sandbox Codex disabled`);
		return null;
	}
	if ((fs.statSync(releases).mode & 0o005) !== 0o005) {
		log.warn(`${releases} is not traversable by the container user — sandbox Codex will fail`);
	}
	return releases;
}

/**
 * `-v` flags exposing the host CLIs to the container, read-only. A source that
 * cannot be established is a warning: the container stays useful for the other
 * agent and for `!shell`.
 */
function hostBinMounts() {
	const mounts = [];
	const claude = claudeMountSource();
	if (claude) mounts.push('-v', `${claude}:${CLAUDE_BIN_MOUNT}:ro`);
	const codex = codexMountSource();
	if (codex) mounts.push('-v', `${codex}:${CODEX_RELEASES_MOUNT}:ro`);
	return mounts;
}

function ensureContainer() {
	if (!DOCKER_AVAILABLE) throw new Error('Docker is not installed on this host');
	ensureStorage();

	// Silencing stderr: a missing container makes `docker inspect` write a Go
	// template error that would otherwise reach journald.
	let state = null;
	try {
		state = dockerQuiet('inspect', '-f', '{{.State.Status}}', CONTAINER_NAME);
	} catch {
		// No such container — fall through and create it.
	}
	if (state === 'running') return;
	if (state) {
		// A start of its own can fail (a mount source that vanished, for one).
		// Letting that throw beats falling through to `docker create`, which
		// would only fail again on the name this container already holds.
		docker('start', CONTAINER_NAME);
		log.info(`Started existing container '${CONTAINER_NAME}'`);
		return;
	}

	docker(
		'create',
		'--name', CONTAINER_NAME,
		'--init',
		'--cpus', String(CONTAINER_CPUS),
		'--restart', 'unless-stopped',
		'-e', 'TZ=Europe/Paris',
		'-v', `${SANDBOX_HOST_HOME}:${SANDBOX_USER_HOME}`,
		...hostBinMounts(),
		DOCKER_IMAGE,
	);
	docker('start', CONTAINER_NAME);
	log.info(`Created and started container '${CONTAINER_NAME}'`);
}

/**
 * Signal the in-container process started for `runId`, plus its descendants.
 *
 * `docker exec` leaves what it started running when its client dies, so a
 * sandbox `/stop` that only killed the local client would orphan the agent.
 * The target is found through a marker env var injected at exec time rather
 * than by command name: `pkill -f claude` would also hit the other channels'
 * agents, which share the single container.
 */
function killContainerRun(runId, signal) {
	// Both values are built here, never user input, but they end up in a shell
	// string — the guards keep it that way.
	if (!/^[0-9a-f-]{36}$/.test(runId) || !/^(TERM|KILL)$/.test(signal)) return;
	// Asynchronous on purpose: a synchronous `docker exec` would block the event
	// loop, and with it the Discord heartbeat and every other channel, for as
	// long as Docker takes to answer.
	execFile('docker', [
		'exec', CONTAINER_NAME, 'bash', '-c',
		`for p in /proc/[0-9]*; do grep -qz ${RUN_MARKER}=${runId} "$p/environ" 2>/dev/null && kill -${signal} "\${p#/proc/}" 2>/dev/null; done; true`,
	], { timeout: DOCKER_CMD_TIMEOUT }, (err) => {
		if (err) log.warn(`Container kill (${signal}) failed: ${err.message}`);
	});
}

// Marks a run's process tree inside the container so killContainerRun can find
// it. Inherited by the agent's own children, which is what makes them stoppable
// too.
function sandboxRunMarker() {
	const runId = randomUUID();
	return { runId, env: ['-e', `${RUN_MARKER}=${runId}`] };
}

// Rebuild the environment inside the container, keeping the run marker for cleanup.
function spawnSandboxScript(args, { env, ...options }) {
	ensureContainer();
	const { runId } = sandboxRunMarker();
	const vars = Object.entries(env).map(([key, value]) => `${key}=${value}`);
	return spawnCollect('docker', [
		'exec', '-u', 'claude', '-w', SANDBOX_USER_HOME, CONTAINER_NAME,
		'/usr/bin/env', '-i', ...vars, `${RUN_MARKER}=${runId}`, '/bin/bash', ...args,
	], { ...options, env: { PATH: process.env.PATH }, killInContainer: signal => killContainerRun(runId, signal) });
}

function isClaudeAvailableInContainer() {
	if (!DOCKER_AVAILABLE) return false;
	try {
		ensureContainer();
		execFileSync('docker', [
			'exec', CONTAINER_NAME, 'claude', '--version',
		], { stdio: 'ignore', timeout: 10000 });
		return true;
	} catch {
		return false;
	}
}

// Sandbox environment for Claude: run `claude` inside the container with
// permissions skipped (the container IS the sandbox boundary). A factory because
// ensureContainer() must run before each use.
function sandboxClaudeEnv() {
	ensureContainer();
	const label = `Container [${CONTAINER_NAME}]`;
	return {
		label,
		extraArgs: ['--dangerously-skip-permissions'],
		spawn: (args, opts = {}) => {
			const { runId, env } = sandboxRunMarker();
			return spawnCollect(
				'docker', ['exec', '-i', ...env, CONTAINER_NAME, 'claude', ...args],
				{ label, ...opts, killInContainer: signal => killContainerRun(runId, signal) },
			);
		},
		// Missing-binary detection is env-specific: docker exec exits non-zero
		// with a "not found" stderr rather than ENOENT.
		isUnavailable: (execution) => execution.stderr.includes('executable file not found')
			|| execution.stderr.includes('claude: not found'),
	};
}

function isCodexAvailableInContainer() {
	if (!DOCKER_AVAILABLE) return false;
	try {
		ensureContainer();
		execFileSync('docker', [
			'exec',
			'-e', `CODEX_HOME=${SANDBOX_CODEX_HOME}`,
			CONTAINER_NAME,
			'codex',
			'--version',
		], { stdio: 'ignore', timeout: 10000 });
		return true;
	} catch {
		return false;
	}
}

// Sandbox environment for Codex: run `codex` inside the container with CODEX_HOME
// pointing at the sandbox user's config. Missing-binary detection is env-specific
// (docker exec exits non-zero with a "not found" stderr rather than ENOENT).
function sandboxCodexEnv() {
	ensureContainer();
	const label = `Codex container [${CONTAINER_NAME}]`;
	return {
		label,
		spawn: (args, opts = {}) => {
			const { runId, env } = sandboxRunMarker();
			return spawnCollect(
				'docker',
				['exec', '-i', '-e', `CODEX_HOME=${SANDBOX_CODEX_HOME}`, ...env, '-w', SANDBOX_USER_HOME,
					CONTAINER_NAME, 'codex', ...args],
				{ label, ...opts, killInContainer: signal => killContainerRun(runId, signal) },
			);
		},
		isUnavailable: (execution) => execution.stderr.includes('executable file not found')
			|| execution.stderr.includes('codex: not found'),
	};
}

/**
 * Versions the agents report from inside the container. The read-only mounts
 * exist so these match the host's, so `/version` compares them and only speaks
 * up on a divergence — which is what a broken mount, a stale container or an
 * unreadable versions dir looks like from the outside.
 *
 * `{ error }` when the container itself cannot be reached.
 */
async function getSandboxVersions() {
	try {
		ensureContainer();
	} catch (err) {
		return { error: err.message };
	}
	const [claude, codex] = await Promise.all([
		probeVersion('docker', ['exec', CONTAINER_NAME, 'claude', '--version']),
		probeVersion('docker', [
			'exec', '-e', `CODEX_HOME=${SANDBOX_CODEX_HOME}`, CONTAINER_NAME, 'codex', '--version',
		]),
	]);
	return { claude, codex };
}

/**
 * Write an uploaded file into the sandbox volume's .claudiscord/files dir, then
 * chown it to the container's `claude` user so the non-root process can read it
 * through the bind-mount.
 */
function writeSandboxUpload(filename, buffer) {
	const dir = path.join(SANDBOX_HOST_HOME, STATE_DIR, 'files');
	ensureSandboxDir(path.dirname(dir));
	ensureSandboxDir(dir);
	const dest = path.join(dir, filename);
	const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fs.constants;
	fs.writeFileSync(dest, buffer, { flag: O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW });
	chownContainerUser(dest);
}

module.exports = {
	DOCKER_AVAILABLE,
	ensureImage,
	ensureContainer,
	sandboxRunMarker,
	killContainerRun,
	spawnSandboxScript,
	isClaudeAvailableInContainer,
	sandboxClaudeEnv,
	isCodexAvailableInContainer,
	sandboxCodexEnv,
	getSandboxVersions,
	writeSandboxUpload,
};
