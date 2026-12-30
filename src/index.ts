import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
	OAuthCredentials,
	OAuthLoginCallbacks,
} from "@earendil-works/pi-ai";
import {
	getMarkdownTheme,
	type ExtensionAPI,
	type ExtensionContext,
	type ProviderConfig,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import {
	buildAgySpawnSpec,
	describeMissingAgyBinary,
	resolveAgyBinary,
} from "./acp/binary-resolver.ts";
import { BackgroundActivityController } from "./background/background-controller.ts";
import { LiveWorkStore } from "./background/live-work-store.ts";
import { RestartWake } from "./background/restart-wake.ts";
import { joinConfinement } from "./acp/confinement.ts";
import { AcpProcessManager } from "./acp/process-manager.ts";
import {
	ANTIGRAVITY_API_ID,
	ANTIGRAVITY_BASE_URL,
	ANTIGRAVITY_PROVIDER_ID,
	CatalogProbeCoordinator,
	type ChatModelConfig,
	type DiscoveredCatalogSnapshot,
	getSeedModels,
	probeLiveAntigravityCatalog,
	readCachedCatalog,
} from "./catalog/model-discovery.ts";
import { tryAcquireCatalogProbeLock } from "./catalog/probe-lock.ts";
import {
	describeBridgeConfigFileProblem,
	findBridgeConfigFileProblems,
	loadBridgeConfig,
	resolveModelCachePath,
	resolvePiAgentDir,
} from "./config.ts";
import { discoverAgySkillDirectoriesForPi } from "./session/customization-mounter.ts";
import { IdleAgyReleaser } from "./session/idle-release.ts";
import { trimDetails } from "./session/branch-anchor.ts";
import { trimNow, trimWhenLong } from "./session/pi-trim.ts";
import { extractVisibleMessages } from "./session/reconcile.ts";
import { TurnCoordinator } from "./session/turn-coordinator.ts";
import {
	AgyTurnMirrorBroker,
	createAgyMirrorToolDefinitions,
} from "./tools/agy-mirror-tools.ts";
import { createAgyToolRendererResolver } from "./tools/agy-renderers.ts";
import {
	registerAntigravityCommands,
	ToolActivationController,
} from "./ui/commands.ts";
import {
	AUTONOMOUS_ENTRY_TYPE,
	isAutonomousEntryData,
	renderAutonomousEntry,
	setAgyModelNames,
} from "./ui/background-activity.ts";
import { updateAntigravityStatusBar } from "./ui/status-bar.ts";

const SENTINEL_API_KEY = "agy-managed";
const TEN_YEARS_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const MODEL_CACHE_STALE_MS = 6 * 60 * 60 * 1000;

/**
 * 读取 Pi 的 `trust.json` 判断指定工作目录在 `resources_discover` 早期阶段是否已被授予项目信任。
 */
function checkProjectTrustedFromStore(cwd: string): boolean {
	try {
		const trustFile = path.join(resolvePiAgentDir(), "trust.json");
		if (!fs.existsSync(trustFile)) return false;
		const parsed: unknown = JSON.parse(fs.readFileSync(trustFile, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
		const store = parsed as Record<string, unknown>;
		const isWin = process.platform === "win32";
		const norm = (p: string) => {
			let resolved = p;
			try {
				resolved = fs.realpathSync(p);
			} catch {
				resolved = path.resolve(p);
			}
			return isWin ? resolved.toLowerCase() : resolved;
		};

		const normalizedStore = new Map<string, boolean>();
		for (const [k, v] of Object.entries(store)) {
			if (typeof v === "boolean") {
				normalizedStore.set(norm(k), v);
			}
		}

		let current = norm(cwd);
		while (true) {
			const decision = normalizedStore.get(current);
			if (typeof decision === "boolean") {
				return decision;
			}
			const parent = path.dirname(current);
			if (parent === current) return false;
			current = parent;
		}
	} catch {
		return false;
	}
}

/**
 * Pi × Antigravity ACP 桥接扩展主入口。
 */
export default function antigravityBridgeExtension(pi: ExtensionAPI): void {
	let currentConfig = loadBridgeConfig();
	const processManager = new AcpProcessManager();
	const mirrorBroker = new AgyTurnMirrorBroker();
	const coordinator = new TurnCoordinator(pi, processManager, mirrorBroker, currentConfig);
	const toolActivation = new ToolActivationController(pi);
	// Fork: other extensions can confine the agy process of a session (see confinement.ts).
	const leaveConfinement = joinConfinement((id) => coordinator.releaseConfinement(id));
	// Fork: stop agy processes of quiet sessions (stale MCP sign-ins, see idle-release.ts).
	// Demand-driven: the 60s sweep timer only runs while at least one agy process is live.
	const idleReleaser = new IdleAgyReleaser(
		coordinator,
		() => coordinator.config.idleReleaseMinutes,
		() => processManager.hasLiveProcesses,
	);
	processManager.setOnProcessAcquired(() => {
		idleReleaser.ensureRunning();
	});

	const isCatalogCacheFresh = (
		disk: DiscoveredCatalogSnapshot | undefined,
	): disk is DiscoveredCatalogSnapshot =>
		Boolean(
			disk &&
				typeof disk.updatedAt === "number" &&
				Date.now() - disk.updatedAt <= MODEL_CACHE_STALE_MS &&
				disk.models.length > 0,
		);

	const applyCachedSnapshot = (disk: DiscoveredCatalogSnapshot | undefined): ChatModelConfig[] => {
		if (disk?.tier) {
			coordinator.setLatestTier(disk.tier);
		}
		if (disk?.models && disk.models.length > 0) {
			currentModels = disk.models;
		}
		return currentModels;
	};

	const cachedCatalog = readCachedCatalog();
	if (cachedCatalog?.tier) {
		coordinator.setLatestTier(cachedCatalog.tier);
	}
	let currentModels: ChatModelConfig[] = cachedCatalog?.models ?? getSeedModels();
	const probeCoordinator = new CatalogProbeCoordinator();
	// Display names for models agy reports in its transcripts (subagents, own turns).
	setAgyModelNames((baseId) => currentModels.find((model) => model.id === baseId)?.name);

	const buildProviderConfig = (models: ChatModelConfig[]): ProviderConfig => ({
		name: "Google Antigravity (ACP)",
		baseUrl: ANTIGRAVITY_BASE_URL,
		apiKey: SENTINEL_API_KEY,
		api: ANTIGRAVITY_API_ID,
		models,
		streamSimple: (model, context, options) => coordinator.streamSimple(model, context, options),
		async refreshModels(refreshCtx) {
			if (!refreshCtx.allowNetwork || probeCoordinator.isShutdown) {
				return applyCachedSnapshot(readCachedCatalog());
			}
			if (!refreshCtx.force) {
				const disk = readCachedCatalog();
				if (isCatalogCacheFresh(disk)) {
					return applyCachedSnapshot(disk);
				}
				const releaseLock = tryAcquireCatalogProbeLock(resolveModelCachePath());
				if (!releaseLock) {
					return applyCachedSnapshot(readCachedCatalog());
				}
				let handedOff = false;
				try {
					const rechecked = readCachedCatalog();
					if (isCatalogCacheFresh(rechecked) || probeCoordinator.isShutdown) {
						return applyCachedSnapshot(rechecked);
					}
					const cwd = process.cwd();
					handedOff = true;
					// Ownership of releaseLock transfers into probeLiveAntigravityCatalog so the
					// lock is never dropped while the underlying probe process is still alive.
					const snapshot = await probeLiveAntigravityCatalog(
						processManager,
						coordinator.config,
						cwd,
						{ signal: refreshCtx.signal, force: false, releaseLock },
					);
					if (snapshot.tier) {
						coordinator.setLatestTier(snapshot.tier);
					}
					currentModels = snapshot.models;
					return snapshot.models;
				} finally {
					if (!handedOff) {
						releaseLock();
					}
				}
			}
			const snapshot = await probeLiveAntigravityCatalog(
				processManager,
				coordinator.config,
				process.cwd(),
				{ signal: refreshCtx.signal, force: refreshCtx.force },
			);
			if (snapshot.tier) {
				coordinator.setLatestTier(snapshot.tier);
			}
			currentModels = snapshot.models;
			return snapshot.models;
		},
		oauth: {
			name: "Google Antigravity CLI (agy)",
			isSubscription: true,
			async login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
				callbacks.onProgress?.(
					"The official agy CLI manages the sign-in locally; this extension never reads or stores OAuth tokens.",
				);
				const binOptions = {
					configuredBin: coordinator.config.agyBin,
					geminiDir: coordinator.config.geminiDir,
				};
				const bin = resolveAgyBinary(binOptions);
				if (!bin) {
					throw new Error(describeMissingAgyBinary(binOptions));
				}

				// 先探测当前本机 agy 是否已处于有效登录态
				try {
					const snapshot = await probeLiveAntigravityCatalog(
						processManager,
						coordinator.config,
						process.cwd(),
						callbacks.signal,
					);
					if (snapshot.models.length > 0) {
						currentModels = snapshot.models;
						if (snapshot.tier) coordinator.setLatestTier(snapshot.tier);
						return {
							access: SENTINEL_API_KEY,
							refresh: SENTINEL_API_KEY,
							expires: Date.now() + TEN_YEARS_MS,
						};
					}
				} catch {
					// 未登录或探测失败时继续后续引导
				}

				const activeCtx = coordinator.getActiveContext();
				if (activeCtx?.mode === "tui") {
					throw new Error(
						"Inside the interactive TUI, press Esc and run `/agy login` (it hands the terminal to agy for the sign-in and takes it back), or run `agy acp --login` in a separate terminal.",
					);
				}

				const loginSpec = buildAgySpawnSpec(bin, [
					"acp",
					"--login",
					"--gemini-dir",
					coordinator.config.geminiDir,
				]);
				const res = spawnSync(loginSpec.command, loginSpec.args, {
					stdio: "inherit",
					windowsVerbatimArguments: loginSpec.windowsVerbatimArguments,
				});
				if (res.status !== 0) {
					throw new Error("The agy sign-in did not complete. Run `agy acp --login` in a separate terminal and try again.");
				}

				return {
					access: SENTINEL_API_KEY,
					refresh: SENTINEL_API_KEY,
					expires: Date.now() + TEN_YEARS_MS,
				};
			},
			async refreshToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
				return {
					...credentials,
					access: SENTINEL_API_KEY,
					expires: Date.now() + TEN_YEARS_MS,
				};
			},
			getApiKey(): string {
				return SENTINEL_API_KEY;
			},
		},
	});

	// 1. 注册 Antigravity 自定义 Provider
	pi.registerProvider(ANTIGRAVITY_PROVIDER_ID, buildProviderConfig(currentModels));

	// 2. 注册模式 A 镜像工具定义与全局渲染器（支持历史回放与 HTML 导出渲染）
	const mirrorTools = createAgyMirrorToolDefinitions(mirrorBroker, (agySessionId) => {
		coordinator.cancelAgySessionById(agySessionId);
	});
	for (const tool of mirrorTools) {
		pi.registerTool(tool);
	}
	pi.registerToolRenderer(createAgyToolRendererResolver());

	// 2b. What agy does between Pi turns (background tasks, turns it takes on its own):
	// a live widget and session cards. Display only; nothing goes to agy or the model.
	const liveWork = new LiveWorkStore(() => path.join(resolvePiAgentDir(), "cache", "antigravity-live-work"));
	const background = new BackgroundActivityController(pi, coordinator, liveWork);
	mirrorBroker.setEmptyResultNote((context) => background.emptyResultNote(context));
	coordinator.setOutOfTurnListener((agySessionId, update) => background.onOutOfTurnUpdate(agySessionId, update));
	coordinator.setTurnBlockingWorkChecker((agySessionId) => background.hasTurnBlockingWork(agySessionId));
	coordinator.setTurnBlockingWorkSummaryProvider((agySessionId) =>
		background.turnBlockingWorkSummary(agySessionId),
	);
	coordinator.setPendingWorkChecker((agySessionId, options) =>
		background.hasPendingWork(agySessionId, options),
	);
	coordinator.setTurnEndedListener((agySessionId) => background.noteTurnEnded(agySessionId));
	pi.registerEntryRenderer(AUTONOMOUS_ENTRY_TYPE, (entry, options, theme) => {
		if (!isAutonomousEntryData(entry.data)) return undefined;
		return renderAutonomousEntry(
			entry.data,
			options.expanded,
			theme,
			// Below the box, padded like an assistant message.
			(text) => new Markdown(text, 1, 0, getMarkdownTheme()),
			options.keyHint("app.tools.expand", "to expand"),
		);
	});

	// 3. 注册 `/agy` 命令族
	const refreshAndReRegisterModels = async (
		ctx: ExtensionContext,
		overrideSignal?: AbortSignal,
		releaseLock?: () => void,
	): Promise<number> => {
		const signal = overrideSignal ?? ctx.signal;
		if (probeCoordinator.isShutdown) {
			releaseLock?.();
			return currentModels.length;
		}
		const snapshot = await probeLiveAntigravityCatalog(
			processManager,
			coordinator.config,
			ctx.cwd,
			{ signal, force: true, releaseLock },
		);
		if (signal?.aborted || probeCoordinator.isShutdown) {
			return currentModels.length;
		}
		if (snapshot.tier) {
			coordinator.setLatestTier(snapshot.tier);
		}
		currentModels = snapshot.models;
		pi.registerProvider(ANTIGRAVITY_PROVIDER_ID, buildProviderConfig(currentModels));
		updateAntigravityStatusBar(ctx, coordinator.config, coordinator.getTelemetrySnapshot());
		return currentModels.length;
	};

	registerAntigravityCommands({
		pi,
		processManager,
		coordinator,
		onRefreshProviderModels: refreshAndReRegisterModels,
		onLogout: () => {
			background.stop();
		},
	});

	// 4. 注册可选的反向 AGY Skills 发现钩子
	pi.on("resources_discover", (event) => {
		const isTrusted =
			coordinator.getActiveContext()?.cwd === event.cwd
				? (coordinator.getActiveContext()?.isProjectTrusted() ?? false)
				: checkProjectTrustedFromStore(event.cwd);
		const cfg = loadBridgeConfig({ cwd: event.cwd, isProjectTrusted: isTrusted });
		const skillDirs = discoverAgySkillDirectoriesForPi(cfg, event.cwd);
		if (skillDirs.length === 0) {
			return undefined;
		}
		return { skillPaths: skillDirs };
	});

	// Fork: a restart ends agy's watchers; the session must hear of it (see restart-wake.ts).
	const restartWake = new RestartWake(pi, liveWork);

	// 5. 会话生命周期与状态栏同步钩子
	let activePiSessionId: string | undefined;

	pi.on("session_start", async (event, ctx) => {
		if (probeCoordinator.isShutdown) {
			return;
		}
		const sessionEpoch = probeCoordinator.beginSession();

		let nextPiSessionId: string | undefined;
		try {
			nextPiSessionId = ctx.sessionManager?.getSessionId?.();
		} catch {
			nextPiSessionId = undefined;
		}
		const previousPiSessionId =
			activePiSessionId && activePiSessionId !== nextPiSessionId ? activePiSessionId : undefined;
		activePiSessionId = nextPiSessionId;

		let invalidatePrevious: Promise<void> | undefined;
		if (previousPiSessionId) {
			background.stop();
			invalidatePrevious = coordinator.invalidatePiSession(previousPiSessionId).catch(() => {});
		}

		const configSource = { cwd: ctx.cwd, isProjectTrusted: ctx.isProjectTrusted() };
		currentConfig = loadBridgeConfig(configSource);
		// Fork: an antigravity.json with a typing mistake would otherwise lose its settings silently.
		if (ctx.hasUI) {
			for (const problem of findBridgeConfigFileProblems(configSource)) {
				ctx.ui.notify(describeBridgeConfigFileProblem(problem), "warning");
			}
		}
		coordinator.setConfig(currentConfig);
		coordinator.setActiveContext(ctx);
		toolActivation.syncForContext(ctx, currentConfig);
		background.sync(ctx);
		restartWake.check(ctx, event.reason);
		idleReleaser.ensureRunning();

		if (invalidatePrevious) {
			await invalidatePrevious;
		}
		if (!probeCoordinator.isSessionCurrent(sessionEpoch)) {
			return;
		}

		// Only refresh a stale catalog in interactive UI sessions; headless runs should not spawn agy acp on startup unless an Antigravity turn actually runs.
		// When a disk cache already exists, non-Antigravity sessions wait until an Antigravity model is selected, and a cross-process lock avoids stampeding on mass restarts.
		if (ctx.hasUI) {
			const diskCache = readCachedCatalog();
			const shouldBackgroundProbe =
				!diskCache ||
				(!isCatalogCacheFresh(diskCache) && ctx.model?.provider === ANTIGRAVITY_PROVIDER_ID);
			if (shouldBackgroundProbe) {
				probeCoordinator.startBackgroundProbe({
					epoch: sessionEpoch,
					cachePath: resolveModelCachePath(),
					isCacheFresh: () => {
						const rechecked = readCachedCatalog();
						if (isCatalogCacheFresh(rechecked)) {
							applyCachedSnapshot(rechecked);
							return true;
						}
						return false;
					},
					run: async (signal, releaseLock) => {
						await refreshAndReRegisterModels(ctx, signal, releaseLock);
					},
				});
			}
		}
	});

	pi.on("model_select", (_event, ctx) => {
		if (probeCoordinator.isShutdown) {
			return;
		}
		coordinator.setActiveContext(ctx);
		toolActivation.syncForContext(ctx, coordinator.config);
		background.sync(ctx);
		updateAntigravityStatusBar(ctx, coordinator.config, coordinator.getTelemetrySnapshot());
		if (ctx.hasUI && ctx.model?.provider === ANTIGRAVITY_PROVIDER_ID && !isCatalogCacheFresh(readCachedCatalog())) {
			probeCoordinator.startBackgroundProbe({
				epoch: probeCoordinator.currentEpoch,
				cachePath: resolveModelCachePath(),
				isCacheFresh: () => {
					const rechecked = readCachedCatalog();
					if (isCatalogCacheFresh(rechecked)) {
						applyCachedSnapshot(rechecked);
						return true;
					}
					return false;
				},
				run: async (signal, releaseLock) => {
					await refreshAndReRegisterModels(ctx, signal, releaseLock);
				},
			});
		}
	});

	pi.on("before_agent_start", (_event, ctx) => {
		coordinator.setActiveContext(ctx);
		toolActivation.syncForContext(ctx, coordinator.config);
		background.clearLive();
	});

	pi.on("input", (event, ctx) => {
		if (
			ctx.model?.provider === ANTIGRAVITY_PROVIDER_ID &&
			event.streamingBehavior === "steer" &&
			typeof ctx.isIdle === "function" &&
			!ctx.isIdle()
		) {
			coordinator.notifySteerInputQueued(
				ctx.sessionManager.getSessionId(),
				() => (typeof ctx.hasPendingMessages === "function" ? ctx.hasPendingMessages() : false),
				{ text: event.text, images: event.images },
			);
		}
		return { action: "continue" };
	});

	async function anchorTurn(event: TurnEndEvent, ctx: ExtensionContext): Promise<void> {
		background.sync(ctx);
		const stopReason = event.message.role === "assistant" ? event.message.stopReason : undefined;
		if (stopReason === "toolUse") {
			updateAntigravityStatusBar(ctx, coordinator.config, coordinator.getTelemetrySnapshot());
			return;
		}
		if (
			stopReason === "aborted" ||
			stopReason === "error" ||
			event.outcome !== "completed"
		) {
			if (stopReason === "aborted" || event.outcome === "aborted") {
				coordinator.cancelActiveTurnForPiSession(ctx.sessionManager.getSessionId());
			}
			if (stopReason === "aborted" || stopReason === "error") {
				const visible = extractVisibleMessages(event.context.llmMessages);
				await coordinator.persistTurnAnchor(visible, ctx.sessionManager.getSessionId());
			}
			updateAntigravityStatusBar(ctx, coordinator.config, coordinator.getTelemetrySnapshot());
			return;
		}
		const visible = extractVisibleMessages(event.context.llmMessages);
		await coordinator.persistTurnAnchor(visible, ctx.sessionManager.getSessionId());
		updateAntigravityStatusBar(ctx, coordinator.config, coordinator.getTelemetrySnapshot());
	}

	pi.on("turn_end", async (event: TurnEndEvent, ctx) => {
		// The user can choose another model while a reply comes in.
		if (ctx.model?.provider !== ANTIGRAVITY_PROVIDER_ID || (event.message.role === "assistant" && event.message.provider !== ANTIGRAVITY_PROVIDER_ID)) return;
		await anchorTurn(event, ctx);
		// Fork: a session that runs for days stays fast (pi-trim.ts).
		const trim = trimWhenLong(ctx.sessionManager.getBranch(), event.context.contextEntries);
		return trim && { entries: [...event.entries, trim] };
	});

	pi.on("agent_end", (event, ctx) => {
		restartWake.agentEnded(event.messages);
		// 若用户在本地工具执行间隙按下 Esc 中断退出，同步结算挂起的后台 MCP 请求并异步发送 session/cancel
		coordinator.cancelActiveTurnForPiSession(ctx.sessionManager.getSessionId());
		updateAntigravityStatusBar(ctx, coordinator.config, coordinator.getTelemetrySnapshot());
	});

	pi.on("agent_settled", (_event, ctx) => {
		restartWake.agentSettled(ctx);
	});

	pi.on("session_before_compact", (event, ctx) => {
		// Fork: Antigravity writes no summaries for Pi (thin-client-policy.ts), so `/compact` cuts Pi's copy (pi-trim.ts).
		if (ctx.model?.provider !== ANTIGRAVITY_PROVIDER_ID) return undefined;
		const trim = trimNow(ctx.sessionManager.getBranch(), ctx.sessionManager.buildSessionProjection().entries);
		return trim && { compaction: { ...trim, tokensBefore: event.preparation.tokensBefore } };
	});

	pi.on("session_compact", async (event, ctx) => {
		if (trimDetails(event.compactionEntry)) return;
		// 上下文压缩完成后关闭旧 ACP 会话，使下一轮请求自动携带压缩摘要开启轻装新会话
		background.stop();
		await coordinator.invalidatePiSession(ctx.sessionManager.getSessionId());
		updateAntigravityStatusBar(ctx, coordinator.config, coordinator.getTelemetrySnapshot());
	});

	pi.on("session_tree", (_event, ctx) => {
		coordinator.setActiveContext(ctx);
		coordinator.followTree(ctx.sessionManager.getSessionId());
		background.sync(ctx);
		updateAntigravityStatusBar(ctx, coordinator.config, coordinator.getTelemetrySnapshot());
	});

	pi.on("session_shutdown", async () => {
		activePiSessionId = undefined;
		leaveConfinement();
		probeCoordinator.beginShutdown();
		idleReleaser.stop();
		restartWake.stop();
		try {
			background.end();
		} finally {
			await coordinator.dispose();
			await probeCoordinator.waitForSettled();
		}
	});
}
