/**
 * Fork: cross-process lock for background Antigravity catalog probes.
 *
 * When many Pi sessions start or resume at once (for example after tmux restore or a bulk
 * restart) while the disk cache is missing or stale, only one process should spawn an `agy acp`
 * probe at a time instead of stampeding one launcher per pane.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const DEFAULT_PROBE_LOCK_STALE_MS = 90_000;
export const DEFAULT_EMPTY_LOCK_GRACE_MS = 2_000;

interface ProbeLockPayload {
	pid: number;
	startedAt: number;
	token: string;
}

interface LockIdentity {
	dev: number;
	ino: number;
	token?: string;
}

type LockInspection =
	| { kind: "missing" }
	| { kind: "live" }
	| { kind: "stale"; identity: LockIdentity };

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function parseToken(raw: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"token" in parsed &&
			typeof parsed.token === "string" &&
			parsed.token.length > 0
		) {
			return parsed.token;
		}
	} catch {
		// Unparseable or empty lock file
	}
	return undefined;
}

function inspectLock(
	lockPath: string,
	staleMs: number,
	emptyGraceMs: number,
	nowMs: number,
): LockInspection {
	let fd: number | undefined;
	try {
		fd = fs.openSync(lockPath, "r");
		const stat = fs.fstatSync(fd);
		const raw = fs.readFileSync(fd, "utf8");
		const identity: LockIdentity = {
			dev: stat.dev,
			ino: stat.ino,
			token: parseToken(raw),
		};

		if (nowMs - stat.mtimeMs >= staleMs) {
			return { kind: "stale", identity };
		}

		if (raw.trim().length === 0) {
			return nowMs - stat.mtimeMs >= emptyGraceMs
				? { kind: "stale", identity }
				: { kind: "live" };
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return nowMs - stat.mtimeMs >= emptyGraceMs
				? { kind: "stale", identity }
				: { kind: "live" };
		}

		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"pid" in parsed &&
			typeof parsed.pid === "number"
		) {
			return isPidAlive(parsed.pid)
				? { kind: "live" }
				: { kind: "stale", identity };
		}

		return nowMs - stat.mtimeMs >= emptyGraceMs
			? { kind: "stale", identity }
			: { kind: "live" };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { kind: "missing" };
		}
		return { kind: "live" };
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close error
			}
		}
	}
}

function unlinkIfMatchingLock(lockPath: string, expected: LockIdentity): boolean {
	let fd: number | undefined;
	try {
		fd = fs.openSync(lockPath, "r");
		const stat = fs.fstatSync(fd);
		if (stat.dev !== expected.dev || stat.ino !== expected.ino) {
			return false;
		}
		if (expected.token !== undefined) {
			const raw = fs.readFileSync(fd, "utf8");
			if (parseToken(raw) !== expected.token) {
				return false;
			}
		}
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close error
			}
		}
	}

	try {
		const latest = fs.lstatSync(lockPath);
		if (latest.dev !== expected.dev || latest.ino !== expected.ino) {
			return false;
		}
		fs.unlinkSync(lockPath);
		return true;
	} catch {
		return false;
	}
}

function createLockAtomically(
	lockPath: string,
	payload: ProbeLockPayload,
): { created: true; identity: LockIdentity } | { created: false; code?: string } {
	const dir = path.dirname(lockPath);
	const tmpPath = path.join(
		dir,
		`.${path.basename(lockPath)}.${process.pid}.${payload.token}.tmp`,
	);
	const encoded = JSON.stringify(payload);

	try {
		const tmpFd = fs.openSync(tmpPath, "wx", 0o600);
		let stat: fs.Stats;
		try {
			fs.writeFileSync(tmpFd, encoded, "utf8");
			stat = fs.fstatSync(tmpFd);
		} finally {
			fs.closeSync(tmpFd);
		}

		try {
			fs.linkSync(tmpPath, lockPath);
			return {
				created: true,
				identity: { dev: stat.dev, ino: stat.ino, token: payload.token },
			};
		} catch (linkErr) {
			const code = (linkErr as NodeJS.ErrnoException).code;
			if (code === "EEXIST") {
				return { created: false, code };
			}
			if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV" && code !== "ENOSYS") {
				return { created: false, code };
			}
		} finally {
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// Ignore temp cleanup error
			}
		}
	} catch (err) {
		try {
			fs.unlinkSync(tmpPath);
		} catch {
			// Ignore temp cleanup error
		}
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV" && code !== "ENOSYS") {
			return { created: false, code };
		}
	}

	// Fallback for filesystems without hard-link support
	try {
		const fd = fs.openSync(lockPath, "wx", 0o600);
		let stat: fs.Stats;
		try {
			fs.writeFileSync(fd, encoded, "utf8");
			stat = fs.fstatSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		return {
			created: true,
			identity: { dev: stat.dev, ino: stat.ino, token: payload.token },
		};
	} catch (error) {
		return { created: false, code: (error as NodeJS.ErrnoException).code };
	}
}

export function resolveCatalogProbeLockPath(cachePath: string): string {
	return `${cachePath}.probe.lock`;
}

/**
 * Attempts a non-blocking exclusive lock next to `cachePath`.
 * Returns a release function when acquired, or `undefined` if another live process holds it.
 */
export function tryAcquireCatalogProbeLock(
	cachePath: string,
	options: { staleMs?: number; emptyGraceMs?: number; nowMs?: number } = {},
): (() => void) | undefined {
	const staleMs = options.staleMs ?? DEFAULT_PROBE_LOCK_STALE_MS;
	const emptyGraceMs = options.emptyGraceMs ?? DEFAULT_EMPTY_LOCK_GRACE_MS;
	const nowMs = options.nowMs ?? Date.now();
	const lockPath = resolveCatalogProbeLockPath(cachePath);
	const payload: ProbeLockPayload = {
		pid: process.pid,
		startedAt: nowMs,
		token: crypto.randomBytes(12).toString("hex"),
	};

	try {
		fs.mkdirSync(path.dirname(lockPath), { recursive: true });
	} catch {
		return undefined;
	}

	for (let attempt = 0; attempt < 3; attempt++) {
		const result = createLockAtomically(lockPath, payload);
		if (result.created) {
			const owned = result.identity;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				unlinkIfMatchingLock(lockPath, owned);
			};
		}

		if (result.code !== "EEXIST") {
			return undefined;
		}
		if (attempt === 2) {
			return undefined;
		}

		const inspection = inspectLock(lockPath, staleMs, emptyGraceMs, nowMs);
		if (inspection.kind === "missing") {
			continue;
		}
		if (inspection.kind === "stale") {
			unlinkIfMatchingLock(lockPath, inspection.identity);
			continue;
		}
		return undefined;
	}

	return undefined;
}
