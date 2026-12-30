/**
 * Fork: lets another extension keep the agy process of one Pi session, a subagent's, in the
 * session's own folder and in a sandbox.
 *
 * The requests of a subagent come to the copy of this extension that main loaded, which knows
 * only main's folder. And agy runs its own shell and edit tools, so the tools that Pi takes away
 * from a subagent do not hold it back. Only the operating system can. The extension that makes
 * the session (pi-extras) knows where it works and what it may change; this package knows what
 * agy needs. They meet in a registry on `globalThis`, so neither package imports the other:
 *
 * - `clients`: each running copy of this extension. Nobody there means that this package is
 *   missing, or too old to confine agy, and the other side must then refuse a session that
 *   depends on it.
 * - `sessions`: the confinement of a Pi session, by its session id. This package looks it up
 *   before each use of an agy process, and `wrap` gives the command that agy runs under.
 *
 * A confined session gets an agy process of its own, which no other session uses. When the
 * process ends, also in the middle of a turn, the session's next message goes on with its agy
 * conversation (`confinedAnchors`).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { liveWorkDir, SessionFile } from "../background/live-work-store.ts";
import type { AgySessionAnchor } from "../session/checkpoint-sync.ts";
import type { AcpProcessProfile } from "./process-manager.ts";

export const CONFINEMENT_KEY = Symbol.for("pi-antigravity-thin-client.confinement.v1");

/** What a confined session reads when a `/reload` of Pi ends its turn. pi-extras knows it by its first words and by `cutOff`, and goes on. */
export const CUT_OFF_ERROR =
	"Antigravity stopped in the middle of its work, because Pi reloaded. Its conversation is kept: a new message goes on with it.";

/** The same, when agy's conversation lacks a message of the turn: to go on there would leave that message out in silence. */
export const NOT_READ_ERROR = "Antigravity stopped before it read the last message.";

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
	/** The session must not change the user's files, so agy never starts for it without a command around it. */
	readonly readOnly: boolean;
	/** Set here when a turn that agy has all messages of was cut off. The other side clears it when it goes on, so that it does so once. */
	cutOff?: boolean;
	/**
	 * The command to put before agy's, and its environment. An empty command starts agy as it is, for a session
	 * that may write. An error means that agy must not start.
	 */
	wrap(needs: AgyNeeds, env: NodeJS.ProcessEnv): { readonly prefix: readonly string[]; readonly env: NodeJS.ProcessEnv };
}

export interface ConfinementClient {
	/** Ends every agy process that the confinement `id` started. */
	release(id: string): Promise<void>;
}

export interface ConfinementRegistry {
	readonly clients: Set<ConfinementClient>;
	readonly sessions: Map<string, Confinement>;
	/** Where the version before kept what is in `confinedAnchors` now. A /reload can bring its map along. */
	anchors?: ReadonlyMap<string, { readonly data?: unknown }>;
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

const isAnchor = (value: unknown): value is AgySessionAnchor =>
	typeof value === "object" && value !== null && "version" in value && value.version === 1 && "agySessionId" in value && typeof value.agySessionId === "string";

/**
 * Where each confined session is in its agy conversation. In files, because the extension can write
 * only to main's Pi session, and a subagent goes on after Pi started again. live-work-store.ts prunes the folder.
 */
export const confinedAnchors = new SessionFile<AgySessionAnchor>(liveWorkDir, ".anchor.json", isAnchor);

export function confinedAnchorOf(piSessionId: string): AgySessionAnchor | undefined {
	const before = confinementRegistry().anchors?.get(piSessionId)?.data;
	return confinedAnchors.read(piSessionId)?.value ?? (isAnchor(before) ? before : undefined);
}

export function sessionConfinement(piSessionId: string): Confinement | undefined {
	return confinementRegistry().sessions.get(piSessionId);
}

/**
 * The part of the process profile that a confined session changes. agy's MCP servers stay off in a
 * read-only one: they can change things outside the sandbox, and a sign-in that one of them renews
 * would be lost with the process.
 */
export function confinedProfile(confinement: Confinement | undefined): Partial<AcpProcessProfile> {
	return confinement ? { confinement, ...(confinement.readOnly ? { inheritMcp: false } : {}) } : {};
}

/**
 * The tools of a read-only session's agent. Its agent file turns the MCP servers off, and an agent file
 * that names no tools has neither a shell nor a search. The sandbox, not this list, keeps the session read-only.
 */
export const READ_ONLY_TOOLS: readonly string[] = ["read_file", "run_command", "manage_task", "search_web"];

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
	if (profile.confinement.readOnly && wrapped.prefix.length === 0) {
		throw new Error("The confinement of this read-only session gave no command to run agy under.");
	}
	const [command, ...args] = [...wrapped.prefix, spec.command, ...spec.args];
	return { command, args, env: wrapped.env };
}
