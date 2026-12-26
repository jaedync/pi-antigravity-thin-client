import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL_HINT = "uv tool install -e ~/dev/fix-guards";

function isExternalCi(): boolean {
	return (
		process.env.GITHUB_ACTIONS === "true" ||
		process.env.GITLAB_CI === "true" ||
		process.env.BUILDKITE === "true"
	);
}

function realHomeDir(): string | undefined {
	try {
		return os.userInfo().homedir || undefined;
	} catch {
		return undefined;
	}
}

function findFixguardBinary(): string | undefined {
	const names = process.platform === "win32" ? ["fixguard.exe", "fixguard"] : ["fixguard"];
	const dirs: string[] = [];
	if (process.env.PATH) {
		dirs.push(...process.env.PATH.split(path.delimiter).filter(Boolean));
	}
	dirs.push(path.join(os.homedir(), ".local", "bin"));
	const realHome = realHomeDir();
	if (realHome) {
		dirs.push(path.join(realHome, ".local", "bin"));
	}
	for (const dir of dirs) {
		for (const name of names) {
			const candidate = path.join(dir, name);
			if (fs.existsSync(candidate)) return candidate;
		}
	}
	return undefined;
}

function runFixguard(bin: string, args: string[], cwd: string): { status: number; output: string } {
	const result = spawnSync(bin, args, {
		cwd,
		encoding: "utf8",
		timeout: 120_000,
	});
	if (result.error) {
		throw result.error;
	}
	return {
		status: result.status ?? 1,
		output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
	};
}

describe("fix-guards slop ratchet", () => {
	it("passes rule tests and repository baseline with zero regressions", (t) => {
		const bin = findFixguardBinary();
		if (!bin) {
			if (isExternalCi()) {
				t.skip("fixguard binary is not installed in external CI");
				return;
			}
			assert.fail(`fixguard is not installed. Install it with: ${INSTALL_HINT}`);
		}
		const res = runFixguard(bin, ["--test", "--root", REPO_ROOT], REPO_ROOT);
		assert.equal(res.status, 0, res.output);
	});

	it("bites with exit 1 on a deliberate violation and exits 0 on clean code", (t) => {
		const bin = findFixguardBinary();
		if (!bin) {
			if (isExternalCi()) {
				t.skip("fixguard binary is not installed in external CI");
				return;
			}
			assert.fail(`fixguard is not installed. Install it with: ${INSTALL_HINT}`);
		}
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-fixguard-bite-"));
		try {
			const guardDir = path.join(tmpDir, "lint", "fix-guards");
			const testDir = path.join(tmpDir, "test");
			fs.mkdirSync(guardDir, { recursive: true });
			fs.mkdirSync(testDir, { recursive: true });
			fs.copyFileSync(
				path.join(REPO_ROOT, "lint", "fix-guards", "fixguard.toml"),
				path.join(guardDir, "fixguard.toml"),
			);
			const sampleFile = path.join(testDir, "sample.test.ts");
			const cleanSource = "export async function ok(): Promise<number> {\n\treturn 42;\n}\n";
			fs.writeFileSync(sampleFile, cleanSource, "utf8");

			const init = runFixguard(bin, ["--update", "--root", tmpDir], tmpDir);
			assert.equal(init.status, 0, init.output);

			const clean = runFixguard(bin, ["--root", tmpDir], tmpDir);
			assert.equal(clean.status, 0, clean.output);

			const badSource =
				"export async function bad(): Promise<void> {\n\tawait new Promise((r) => setTimeout(r, 25));\n}\n";
			fs.writeFileSync(sampleFile, badSource, "utf8");
			const bite = runFixguard(bin, ["--root", tmpDir], tmpDir);
			assert.equal(bite.status, 1, `expected exit 1 on violation, got:\n${bite.output}`);
			assert.match(bite.output, /FAIL ts-test-fixed-sleep: test[\\/]sample\.test\.ts/);

			fs.writeFileSync(sampleFile, cleanSource, "utf8");
			const recovered = runFixguard(bin, ["--root", tmpDir], tmpDir);
			assert.equal(recovered.status, 0, recovered.output);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
