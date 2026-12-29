/**
 * Fork: lets another extension keep the agy process of one Pi session read-only.
 *
 * agy runs its own shell and edit tools, so the tools that Pi takes away from a read-only
 * subagent do not hold it back. Only the operating system can. The extension that makes such
 * a session (pi-extras) knows what the session may see; this package knows what agy needs.
 * They meet in a registry on `globalThis`, so neither package imports the other:
 *
 * - `clients`: each running copy of this extension. Nobody there means that this package is
 *   missing, or too old to confine agy, and the other side must then refuse the session.
 * - `sessions`: the confinement of a Pi session, by its session id. This package looks it up
 *   before each use of an agy process, and `wrap` gives the command that agy runs under.
 *
 * A confined session gets an agy process of its own, which no other session uses.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AcpProcessProfile } from "./process-manager.ts";

export const CONFINEMENT_KEY = Symbol.for("pi-antigravity-thin-client.confinement.v1");

/** What agy needs beside a read-only view of the files. All paths are absolute. */
export interface AgyNeeds {
	/** Files and folders that it must be able to read: its program and mounted plugins. */
	readonly read: readonly string[];
	/** Its own folders. It must be able to write there, but the changes can end with the process. */
	readonly scratch: readonly string[];
	/** Folders whose changes must stay: its history, which this package reads during a turn. */
	readonly kept: readonly string[];
	/** Its own sign-in, which must not be hidden from it. */
	readonly logins: readonly string[];
}

export interface Confinement {
	/** Differs for each confinement, also for two of the same session. */
	readonly id: string;
	/** The folder that the session works in. */
	readonly cwd: string;
	/** The command to put before agy's, and its environment; an error means that agy must not start. */
	wrap(needs: AgyNeeds, env: NodeJS.ProcessEnv): { readonly prefix: readonly string[]; readonly env: NodeJS.ProcessEnv };
}

export interface ConfinementClient {
	/** Ends every agy process that the confinement `id` started. */
	release(id: string): Promise<void>;
}

export interface ConfinementRegistry {
	readonly clients: Set<ConfinementClient>;
	readonly sessions: Map<string, Confinement>;
}

export function confinementRegistry(): ConfinementRegistry {
	const host: typeof globalThis & { [CONFINEMENT_KEY]?: ConfinementRegistry } = globalThis;
	return (host[CONFINEMENT_KEY] ??= { clients: new Set(), sessions: new Map() });
}

/** Tells other extensions that this copy confines agy; returns the call that takes it back. */
export function joinConfinement(release: ConfinementClient["release"]): () => void {
	const { clients } = confinementRegistry();
	const client: ConfinementClient = { release };
	clients.add(client);
	return () => {
		clients.delete(client);
	};
}

export function sessionConfinement(piSessionId: string): Confinement | undefined {
	return confinementRegistry().sessions.get(piSessionId);
}

/**
 * The part of the process profile that a confined session changes. agy's MCP servers stay off:
 * they can change things outside the sandbox, and a sign-in that one of them renews would be
 * lost with the process.
 */
export function confinedProfile(confinement: Confinement | undefined): Partial<AcpProcessProfile> {
	return confinement ? { confinement, inheritMcp: false } : {};
}

const realOrSame = (file: string): string => (fs.existsSync(file) ? fs.realpathSync(file) : file);

/** Where agy keeps its files. It makes the kept folders, because only a folder that exists can be kept. */
export function agyNeeds(
	profile: Pick<AcpProcessProfile, "geminiDir" | "appDataDirName" | "mountedPluginPaths">,
	binPath: string,
	env: NodeJS.ProcessEnv,
): AgyNeeds {
	const home = env.HOME || os.homedir();
	const settings = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "antigravity");
	const cache = path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "antigravity");
	const appDataDir = path.join(profile.geminiDir, profile.appDataDirName || "antigravity-cli");
	const kept = ["conversations", "brain", "annotations"].map((name) => {
		const folder = path.join(appDataDir, name);
		fs.mkdirSync(folder, { recursive: true });
		return fs.realpathSync(folder);
	});
	return {
		read: [...new Set([binPath, realOrSame(binPath), ...profile.mountedPluginPaths])],
		scratch: [profile.geminiDir, settings, cache].filter((folder) => fs.existsSync(folder)).map(realOrSame),
		kept,
		logins: [path.join(appDataDir, "antigravity-oauth-token"), settings].map((file) =>
			path.join(realOrSame(path.dirname(file)), path.basename(file)),
		),
	};
}

/** The command that starts agy: its own, or under the session's confinement. */
export function confineSpawn(
	spec: { readonly command: string; readonly args: readonly string[] },
	env: NodeJS.ProcessEnv,
	profile: AcpProcessProfile,
	binPath: string,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
	if (!profile.confinement) return { command: spec.command, args: [...spec.args], env };
	const wrapped = profile.confinement.wrap(agyNeeds(profile, binPath, env), env);
	const [command, ...args] = wrapped.prefix;
	// An empty prefix would start agy with nothing around it.
	if (!command) throw new Error("The confinement of this session gave no command to run agy under.");
	return { command, args: [...args, spec.command, ...spec.args], env: wrapped.env };
}
