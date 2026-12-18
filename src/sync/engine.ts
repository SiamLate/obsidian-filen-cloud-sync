/**
 * Sync engine: executes a SyncPlan in fixed phases (the design docs), with the
 * single-flight lock, incremental base persistence (every 25 ops), atomic
 * .filen-tmp downloads, folder-chain ensures and failure circuit-breaker.
 */

import { Platform } from "obsidian";
import type { App, Vault } from "obsidian";
import { DownloadIntegrityError, type DownloadResult, type FilenClient } from "../filen/client";
import { sha512Hex } from "../filen/crypto";
import type { StoredCredentials, UserEvent } from "../filen/types";
import {
	baseNameOf,
	formatBytes,
	isConfigPath,
	mapPool,
	normalizeVaultPath,
	pluralize,
	tryDecodeUtf8,
	utf8ToBytes,
	wholeSeconds,
} from "../util";
import type { FilenSyncSettings } from "../settings";
import { allowlistAllows, scanLocalVault } from "./localScan";
import { SyncLog } from "./log";
import { MergeDecision, mergeDecisionOps, planSync } from "./planner";
import { scanRemote } from "./remoteScan";
import {
	baseRecordsAsMap,
	loadDeviceId,
	loadState,
	mapIntoState,
	remoteTreeFromCache,
	remoteTreeToCache,
	saveState,
	STATE_SCHEMA_VERSION,
} from "./state";
import {
	BaseRecord,
	LocalFile,
	LocalTree,
	RemoteTree,
	RemoteTreeCache,
	SyncDirection,
	SyncOp,
	SyncPlan,
	SyncStateFile,
} from "./types";

/** v0.7.1 feature B: returned (and shown) when a run is blocked by the pause switch. */
export const SYNC_PAUSED_MESSAGE = "Syncing is paused — resume from the dashboard or settings";

export interface SyncProgress {
	phase: string;
	done: number;
	total: number;
	current?: string;
	/**
	 * v0.6.0 feature C: sub-op detail for chunked transfers, e.g.
	 * "3/7 chunks" — rendered under the counter in the progress modal.
	 */
	detail?: string;
}

export interface SyncRunOptions {
	manual?: boolean;
	ignoreMassChangeGuard?: boolean;
	/**
	 * v0.6.0 feature A: plan preview only. Identical scan → plan path, but NO
	 * ask-mode conflict resolution, NO execution, NO base/state ops mutations
	 * or persistence, NO per-op notices. The mass-change guard does NOT abort
	 * — the result flags `guardWouldAbort` instead. Returns status "dry-run".
	 */
	dryRun?: boolean;
	/** Progress callback for the manual-run progress modal (feature E). */
	onProgress?: (progress: SyncProgress) => void;
	/** Checked before every op — returning true cancels the run cleanly. */
	isCancelled?: () => boolean;
	/**
	 * v0.7.1 feature A: one-time direction override ("Push now" / "Pull now").
	 * Takes precedence over `settings.syncDirection` FOR THIS RUN ONLY — the
	 * persisted setting is never mutated. The empty-source hard guard applies
	 * to the overridden direction identically.
	 */
	direction?: SyncDirection;
}

export interface SyncRunResult {
	status: "ok" | "aborted" | "error" | "skipped" | "empty" | "dry-run" | "paused";
	message: string;
	plan?: SyncPlan;
	/**
	 * v0.6.0 feature A (dry runs only): the mass-change guard WOULD have
	 * aborted this plan in a real run — shown as a warning in the preview.
	 */
	guardWouldAbort?: boolean;
	/** Ops that failed (logged) during an otherwise completed run. */
	opFailures?: number;
	/** Paths skipped/excluded by the last local scan (dashboard, v0.4.0 F). */
	skippedCount?: number;
	/**
	 * v0.5.0: the remote tree used by a completed run — main.ts's shared-prefs
	 * post-run check reads it (no extra API call). Success paths only.
	 */
	remoteTree?: RemoteTree;
}

const PERSIST_EVERY_OPS = 25;
const MAX_CONSECUTIVE_FAILURES = 5;
const TMP_SUFFIX = ".filen-tmp";
/** v0.4.0 feature D: cached remote trees are trusted for at most 30 min. */
export const REMOTE_TREE_CACHE_TTL_MS = 30 * 60 * 1000;
/** v0.4.0 feature E: the merge view only opens for files ≤ 1 MiB. */
export const MERGE_MAX_BYTES = 1024 * 1024;

/**
 * Everything the interactive conflict resolver (v0.4.0 feature E) needs to
 * render the merge view. Only text-decodable files ≤ MERGE_MAX_BYTES ever
 * reach this — binaries/oversize fall back to the auto policy silently.
 */
export interface ConflictPromptRequest {
	path: string;
	localText: string;
	remoteText: string;
	localMtime: number;
	localSize: number;
	remoteMtime: number;
	remoteSize: number;
	integrity: DownloadResult["integrity"];
}

/** Ask-mode resolver: pauses a conflict op until the user picks a decision. */
export type ConflictResolution = MergeDecision | "skip";
export type ConflictResolver = (request: ConflictPromptRequest) => Promise<ConflictResolution>;

interface ConflictGroup {
	path: string;
	ops: SyncOp[];
	prompt: boolean;
	decisionOps?: SyncOp[];
}

interface WriteOptions {
	newOnly?: boolean;
	/** Optional conflict prerequisite, invoked only after staging the write. */
	beforeCommit?: () => Promise<boolean>;
}

/** Filen event timestamps are seconds in some API fields, ms in others. */
function eventTimestampMs(timestamp: number): number {
	return timestamp < 1e12 ? timestamp * 1000 : timestamp;
}

export class SyncEngine {
	private syncRunning = false;
	private syncPending = false;
	private opsSincePersist = 0;
	private consecutiveFailures = 0;
	private opFailures = 0;
	private cancelRequested = false;
	private activeOptions: SyncRunOptions | null = null;
	private progressDone = 0;
	private progressTotal = 0;
	/** per-run remote folder path → uuid cache ("" = sync root). */
	private remoteFolderCache = new Map<string, string>();
	private state: SyncStateFile | null = null;
	private base = new Map<string, BaseRecord>();
	/** Session-only shadow of the remote-tree cache for memory-only credential
	 *  mode (never written to disk in that mode — review m4). */
	private memoryTreeCache: RemoteTreeCache | null = null;

	constructor(
		private readonly app: App,
		private readonly client: FilenClient,
		private readonly getSettings: () => FilenSyncSettings,
		private readonly getCredentials: () => StoredCredentials | null,
		private readonly log: SyncLog,
		private readonly notify: (message: string) => void,
		/** v0.4.0 feature E: interactive conflict resolver (ask mode only). */
		private readonly conflictResolver: ConflictResolver | null = null,
		/** Explicit opt-in before a manual run can replace a file with unverified bytes. */
		private readonly confirmUnverified: ((path: string) => Promise<boolean>) | null = null,
	) {}

	get isRunning(): boolean {
		return this.syncRunning;
	}

	private get vault(): Vault {
		return this.app.vault;
	}

	/**
	 * v0.4.0 feature A: config paths are invisible to the Vault API — all IO
	 * for them branches to vault.adapter (readBinary/writeBinary/mkdir/
	 * trashSystem→trashLocal) instead of TFile-based ops.
	 */
	private isConfig(path: string): boolean {
		return isConfigPath(path, this.vault.configDir);
	}

	/**
	 * Out-of-scope config paths (sync disabled or not allowlisted) must be
	 * treated as "ignored ≠ deleted" by the planner — otherwise disabling
	 * config sync trashes every previously synced config file remotely, and
	 * other devices then trash their local copies (review M3).
	 */
	private protectConfigPath(path: string): boolean {
		if (!this.isConfig(path)) return false;
		const settings = this.getSettings();
		if (!settings.syncConfigDir) return true;
		return !allowlistAllows(
			normalizeVaultPath(path),
			normalizeVaultPath(this.vault.configDir),
			settings.configSyncAllowlist,
		);
	}

	/** Read file bytes for hash pre-passes; null when the file vanished. */
	private async readLocalBinary(path: string): Promise<ArrayBuffer | null> {
		if (this.isConfig(path)) {
			return await this.vault.adapter.readBinary(path);
		}
		const file = this.vault.getFileByPath(path);
		if (!file) return null;
		return await this.vault.readBinary(file);
	}

	/* ---------------- main entry ---------------- */

	async run(options: SyncRunOptions = {}): Promise<SyncRunResult> {
		// v0.7.1 feature B: the pause switch blocks EVERY trigger path (auto
		// interval, sync-on-save, startup, manual commands) right here — zero
		// planner/client activity, not even the single-flight lock.
		if (this.getSettings().syncPaused) {
			return { status: "paused", message: SYNC_PAUSED_MESSAGE };
		}
		if (this.syncRunning) {
			this.syncPending = true;
			return { status: "skipped", message: "sync already running — queued" };
		}
		this.syncRunning = true;
		try {
			let result: SyncRunResult;
			do {
				this.syncPending = false;
				result = await this.runOnce(options);
			} while (this.syncPending);
			return result;
		} finally {
			this.syncRunning = false;
		}
	}

	private async runOnce(options: SyncRunOptions): Promise<SyncRunResult> {
		this.activeOptions = options;
		this.cancelRequested = false;
		this.opFailures = 0;
		this.progressDone = 0;
		this.progressTotal = 0;
		try {
			return await this.runOnceInner(options);
		} finally {
			this.activeOptions = null;
		}
	}

	private emitProgress(phase: string, current?: string, detail?: string): void {
		this.activeOptions?.onProgress?.({
			phase,
			done: this.progressDone,
			total: this.progressTotal,
			current,
			detail,
		});
	}

	/**
	 * v0.6.0 feature C: chunk-level progress inside one upload/download op —
	 * op counters (done/total) stay untouched, only `current` + `detail`
	 * move with each completed chunk.
	 */
	private emitChunkProgress(op: SyncOp, phase: string): (done: number, total: number) => void {
		return (done, total) => this.emitProgress(phase, op.path, `${done}/${total} chunks`);
	}

	/** Cancel flag polled before each op (feature E "Cancel sync"). */
	private runCancelled(): boolean {
		if (!this.cancelRequested && this.activeOptions?.isCancelled?.()) {
			this.cancelRequested = true;
		}
		return this.cancelRequested;
	}

	private async runOnceInner(options: SyncRunOptions): Promise<SyncRunResult> {
		const credentials = this.getCredentials();
		if (!credentials) {
			return { status: "error", message: "not connected — connect your Filen account in settings" };
		}
		this.client.setCredentials(credentials);
		this.emitProgress("Scanning");

		this.state = loadState(this.app);
		// Memory-only mode: the persisted state never carries the tree cache
		// (it holds per-file keys), so restore the session shadow instead.
		if (this.getSettings().memoryOnlyCredentials && this.memoryTreeCache) {
			this.state.remoteTreeCache = this.memoryTreeCache;
		}
		if (this.state.schemaVersion !== STATE_SCHEMA_VERSION) {
			return { status: "error", message: "unsupported sync state schema — reset local sync state" };
		}
		// Fingerprint check: remote root must not have changed under us.
		if (this.state.remoteRootUuid.length > 0
			&& this.state.remoteRootUuid !== credentials.syncRootUuid) {
			const message = "remote sync folder changed — please disconnect and reconnect in settings";
			this.log.error(message);
			this.notify(message);
			return { status: "error", message };
		}
		this.state.remoteRootUuid = credentials.syncRootUuid;
		this.base = baseRecordsAsMap(this.state);
		this.opsSincePersist = 0;
		this.consecutiveFailures = 0;

		const settings = this.getSettings();

		// Scan both sides.
		const local = await scanLocalVault(this.vault, settings);
		// excluded is the authoritative count — every skipped path also lands
		// in excluded, so summing both double-counts (review m5).
		const skippedCount = local.excluded.size;
		if (local.collisions.length > 0) {
			const message = `case-collision: syncing ${local.collisions.map(g => g[0]).join(", ")}; `
				+ "skipped the other casing variant(s)";
			this.log.warn(message);
			this.notify(message);
		}
		/* ---- remote scan: events probe + cached tree (v0.4.0 feature D) ---- */
		// Manual runs ALWAYS fetch a full dir/tree (freshness guarantee); a
		// failed probe NEVER trusts silence — it forces a full fetch too.
		let remote: RemoteTree;
		let remoteFromCache = false;
		const treeCache = this.state.remoteTreeCache ?? null;
		const fastPoll = settings.fastRemotePolling && !options.manual;
		let probeEvents: UserEvent[] | null = null;
		if (fastPoll) {
			try {
				probeEvents = (await this.client.userEvents(treeCache?.eventWatermark ?? 0)).events;
			} catch (e) {
				this.log.warn(`events probe failed: ${errMsg(e)} — running a full remote scan instead`);
				probeEvents = null;
			}
		}
		if (
			fastPoll
			&& probeEvents !== null
			&& probeEvents.length === 0
			&& treeCache
			&& Date.now() - treeCache.fetchedAt < REMOTE_TREE_CACHE_TTL_MS
		) {
			remote = remoteTreeFromCache(treeCache);
			remoteFromCache = true;
			const ageMinutes = Math.round((Date.now() - treeCache.fetchedAt) / 60000);
			this.log.info(
				`remote scan: no events since watermark — using cached tree `
				+ `(${remote.files.size} files / ${remote.folders.size} folders, ${ageMinutes} min old; `
				+ "remote-folder pruning skipped)",
			);
		} else {
			// Watermark is anchored at fetch START — a remote event landing
			// between the tree snapshot and Date.now() would otherwise be
			// skipped until TTL expiry (review m3).
			const fetchStartedAt = Date.now();
			try {
				const scan = await scanRemote(this.client, credentials.syncRootUuid, loadDeviceId(this.app));
				remote = scan.tree;
				for (const skipped of scan.skipped) {
					this.log.warn(`remote skipped ${skipped.path}: ${skipped.reason}`);
				}
			} catch (e) {
				const message = `remote scan failed: ${errMsg(e)}`;
				this.log.error(message);
				if (options.manual) this.notify(message);
				return { status: "error", message };
			}
			// Rebuild the cache. Watermark: max event timestamp seen, or the
			// fetch start when the probe failed / the feed was empty.
			const watermark = probeEvents && probeEvents.length > 0
				? Math.max(...probeEvents.map(event => eventTimestampMs(event.timestamp)))
				: fetchStartedAt;
			this.state.remoteTreeCache = remoteTreeToCache(remote, Date.now(), watermark);
			this.memoryTreeCache = this.state.remoteTreeCache;
			if (fastPoll) {
				const probe = probeEvents === null ? "probe failed" : `${probeEvents.length} event(s)`;
				this.log.info(`remote scan: full dir tree fetched (${probe}; cache rebuilt)`);
			}
		}
		this.remoteFolderCache = new Map(remote.folders);
		this.log.info(
			`trees: local ${local.files.size} files / ${local.folders.size} folders `
			+ `(${local.excluded.size} excluded), remote ${remote.files.size} files / ${remote.folders.size} folders`,
		);

		// Hash-confirm pre-pass: size equal, whole-second mtime differs, remote
		// hash known → hash the local file so the planner can skip the transfer.
		const localHashes = new Map<string, string>();
		for (const [path, remoteFile] of remote.files) {
			const localFile = local.files.get(path);
			if (!localFile || !remoteFile.hash) continue;
			if (localFile.size !== remoteFile.size) continue;
			if (wholeSeconds(localFile.mtime) === wholeSeconds(remoteFile.lastModified)) continue;
			try {
				const buf = await this.readLocalBinary(path);
				if (!buf) continue;
				localHashes.set(path, await sha512Hex(buf));
			} catch (e) {
				this.log.warn(`hash-confirm read failed for ${path}: ${errMsg(e)}`);
			}
		}

		// Rename-detection pre-pass (feature D): hash local-only files whose
		// size matches a base-tracked remote whose local path vanished — the
		// planner confirms renames by content hash, ambiguity falls back to
		// plain delete + upload.
		const vanishedSizes = new Set<number>();
		for (const [path, record] of this.base) {
			if (local.files.has(path) || local.excluded.has(path)) continue;
			const remoteFile = remote.files.get(path);
			if (!remoteFile || remoteFile.uuid !== record.remoteUuid) continue;
			if (!remoteFile.hash || remoteFile.hash.length === 0) continue;
			vanishedSizes.add(remoteFile.size);
		}
		if (vanishedSizes.size > 0) {
			for (const [path, localFile] of local.files) {
				if (this.base.has(path) || remote.files.has(path)) continue;
				if (localHashes.has(path) || !vanishedSizes.has(localFile.size)) continue;
				try {
					const buf = await this.readLocalBinary(path);
					if (!buf) continue;
					localHashes.set(path, await sha512Hex(buf));
				} catch (e) {
					this.log.warn(`rename-detection hash failed for ${path}: ${errMsg(e)}`);
				}
			}
		}

		this.emitProgress("Planning");
		const plannerOptions = {
			conflictPolicy: settings.conflictPolicy,
			massChangeAbortPercent: settings.massChangeAbortPercent,
			ignoreMassChangeGuard: options.ignoreMassChangeGuard || !settings.massChangeGuard,
			localHashes,
			ignoredFolders: settings.ignoredFolders,
			configDir: this.vault.configDir,
			protectPath: (path: string) => this.protectConfigPath(path),
			skipRemoteFolderPrune: remoteFromCache,
			// v0.7.1 feature A: a one-time override wins for THIS run only —
			// `settings` is never written back.
			syncDirection: options.direction ?? settings.syncDirection,
		};
		let plan = planSync(local, remote, this.base, plannerOptions);
		let guardWouldAbort = false;
		if (options.dryRun && plan.aborted && (plan.abortReason ?? "").startsWith("mass-change guard")) {
			// Dry run: the guard must NOT abort — flag that it WOULD trip and
			// re-plan with the guard off so the preview lists the full op set.
			// (Only the mass-change guard is bypassed this way; the v0.7.0
			// empty-source hard guard aborts dry runs too — planSync is pure
			// and never touches the base map.)
			guardWouldAbort = true;
			this.log.warn(`dry run: ${plan.abortReason ?? "mass-change guard would abort this run"}`);
			plan = planSync(local, remote, this.base, { ...plannerOptions, ignoreMassChangeGuard: true });
		}
		this.progressTotal = plan.ops.length;
		this.emitProgress("Applying plan");

		if (plan.aborted) {
			const message = plan.abortReason ?? "mass-change guard aborted the run";
			this.log.warn(message);
			this.notify(message);
			return { status: "aborted", message, plan, skippedCount };
		}

		{
			const c = plan.counts;
			this.log.info(
				`plan: ${c.uploads}↑ ${c.downloads}↓ ${c.trashLocal + c.trashRemote} deletes, `
				+ `${c.mkdirLocal + c.mkdirRemote} folders, ${c.conflicts} conflicts`,
			);
		}

		// v0.6.0 feature A (dry run): stop after planning — NO ask-mode
		// resolution, NO execution, NO base/state persistence, NO per-op
		// notices. The caller previews the plan in the DryRunModal instead.
		if (options.dryRun) {
			const c = plan.counts;
			const total = c.uploads + c.downloads + c.trashLocal + c.trashRemote
				+ c.mkdirLocal + c.mkdirRemote + c.renames + c.prunes;
			const summary = total === 0
				? "everything up to date"
				: `would sync: ${c.uploads}↑ ${c.downloads}↓ ${c.trashLocal + c.trashRemote} deleted, `
					+ `${c.renames} renamed, ${c.mkdirLocal + c.mkdirRemote} folders, ${c.conflicts} conflicts`;
			this.log.info(`dry run: ${summary}`);
			return { status: "dry-run", message: summary, plan, guardWouldAbort, skippedCount };
		}

		if (plan.seedMode) {
			this.log.info(`seed mode: ${plan.seedMode}`);
		}
		// v0.8.0 feature 7: every conflict is still LOGGED individually (the log
		// keeps the per-path detail), but the user is NOTIFIED only once per run
		// — one aggregate notice instead of a notice storm. A single conflict
		// keeps its per-path message.
		const conflictNotices: string[] = [];
		for (const conflict of plan.conflicts) {
			// Forced keep-newer (config paths) is deterministic housekeeping —
			// the newest copy simply wins. Log it as info, not conflict-level:
			// only keep_both needs a conflict notification.
			if (conflict.policy === "keep_newer") {
				this.log.info(
					`planned to keep the newer copy: ${conflict.path} (winner: ${conflict.winner})`,
				);
				continue;
			}
			const message = `conflict: ${conflict.path} (${conflict.policy}, winner: ${conflict.winner})`;
			this.log.conflict(message);
			conflictNotices.push(message);
		}
		if (conflictNotices.length === 1) {
			this.notify(conflictNotices[0] as string);
		} else if (conflictNotices.length > 1) {
			this.notify(
				`${pluralize(conflictNotices.length, "conflict")} detected (see dashboard or sync log)`,
			);
		}

		// Execute.
		try {
			await this.executePlan(plan, local, remote);
		} catch (e) {
			const message = `sync aborted after ${MAX_CONSECUTIVE_FAILURES} consecutive failures: ${errMsg(e)}`;
			this.log.error(message);
			this.notify(message);
			this.persistState();
			this.log.persist();
			return { status: "error", message, plan, opFailures: this.opFailures, skippedCount };
		}

		// Cancel requested mid-run: stop cleanly, keep partial progress — the
		// next run resumes from the persisted incremental base.
		if (this.runCancelled()) {
			const message = "canceled by user — partial progress kept; next sync resumes";
			this.log.warn(`sync ${message}`);
			this.persistState();
			this.log.persist();
			this.progressDone = this.progressTotal;
			this.emitProgress("Canceled");
			return { status: "aborted", message, plan, opFailures: this.opFailures, skippedCount };
		}

		this.state.lastSuccessSyncMillis = Date.now();
		this.persistState();
		this.log.persist();

		const c = plan.counts;
		const total = c.uploads + c.downloads + c.trashLocal + c.trashRemote
			+ c.mkdirLocal + c.mkdirRemote + c.renames + c.prunes;
		const summary = this.opFailures > 0
			? `finished with ${pluralize(this.opFailures, "failed operation")} (see sync log)`
			: total === 0
				? "everything up to date"
				: `done: ${c.uploads}↑ ${c.downloads}↓ ${c.trashLocal + c.trashRemote} deleted, `
					+ `${c.renames} renamed, ${c.mkdirLocal + c.mkdirRemote} folders, ${c.conflicts} conflicts`;
		this.progressDone = this.progressTotal;
		this.emitProgress("Done");
		this.log.info(`sync ${summary}`);
		return {
			status: total === 0 ? "empty" : "ok",
			message: summary,
			plan,
			opFailures: this.opFailures,
			skippedCount,
			remoteTree: remote,
		};
	}

	/* ---------------- force sync current file (v0.8.0 feature 3) ---------------- */

	/**
	 * Explicit one-file upload ("Force sync current file" / file-menu "Force
	 * sync to Filen"). Explicit user intent beats the sync mode — this works
	 * under two-way, push AND pull. The merge view is NEVER opened here; the
	 * only prompt is the `confirmOverwrite` gate when the remote copy changed
	 * since the last sync (remote uuid ≠ base uuid — a re-upload mints a new
	 * uuid, so uuid inequality is exactly "remote changed").
	 */
	async forceUploadFile(
		path: string,
		confirmOverwrite: (path: string) => Promise<boolean>,
	): Promise<void> {
		const normalized = normalizeVaultPath(path);
		if (this.getSettings().syncPaused) {
			this.notify(SYNC_PAUSED_MESSAGE);
			return;
		}
		const credentials = this.getCredentials();
		if (!credentials) {
			this.notify("not connected — connect your Filen account in settings");
			return;
		}
		this.client.setCredentials(credentials);
		const file = this.vault.getFileByPath(normalized);
		if (!file) {
			const message = `force sync: file not found: ${normalized}`;
			this.log.error(message);
			this.notify(message);
			return;
		}
		try {
			this.state = loadState(this.app);
			this.base = baseRecordsAsMap(this.state);
			// Fresh remote scan — the confirm gate needs the CURRENT remote uuid.
			const scan = await scanRemote(this.client, credentials.syncRootUuid, loadDeviceId(this.app));
			this.remoteFolderCache = new Map(scan.tree.folders);
			const remoteFile = scan.tree.files.get(normalized);
			const record = this.base.get(normalized);
			if (record && remoteFile && remoteFile.uuid !== record.remoteUuid) {
				// The remote copy moved on since the last sync — overwriting it
				// is destructive enough to ask first (the old content survives
				// as a Filen version either way).
				if (!(await confirmOverwrite(normalized))) {
					this.log.info(`force sync of ${normalized} canceled — remote copy changed since the last sync`);
					return;
				}
			}
			// Same upload path as opUpload (mtime/size captured BEFORE reading),
			// minus chunk progress — irrelevant for a single explicit file.
			const mtimeBefore = file.stat.mtime;
			const sizeBefore = file.stat.size;
			const data = await this.vault.readBinary(file);
			const parentUuid = await this.ensureRemoteFolder(parentDir(normalized));
			const result = await this.client.uploadFile(parentUuid, file.name, data, mtimeBefore);
			this.base.set(normalized, {
				localMtime: mtimeBefore,
				localSize: sizeBefore,
				remoteUuid: result.uuid,
				remoteMtime: result.lastModified,
				remoteSize: result.size,
			});
			this.dropRemoteTreeCache();
			this.persistState();
			this.log.persist();
			this.log.info(`force-synced ${normalized} (${formatBytes(result.size)}) — uploaded to Filen`);
			this.notify(`Uploaded ${normalized}`);
		} catch (e) {
			const message = `force sync of ${normalized} failed: ${errMsg(e)}`;
			this.log.error(message);
			this.notify(message);
		}
	}

	/* ---------------- interactive conflict resolution (v0.4.0 E) ---------------- */

	/** Stage and, if needed, review one remote version before any related mutation. */
	private async executeConflict(
		group: ConflictGroup,
		local: LocalTree,
		remote: RemoteTree,
		reservedPaths: ReadonlySet<string>,
	): Promise<void> {
		const { path } = group;
		const localFile = local.files.get(path);
		const remoteFile = remote.files.get(path);
		let ops = group.ops;
		const autoDownload = ops.find(op => op.kind === "download");
		let localData: ArrayBuffer | null = null;
		if (group.prompt) {
			try {
				localData = await this.readLocalBinary(path);
			} catch (e) {
				this.log.warn(`conflict ${path}: could not load local copy (${errMsg(e)}) — auto policy applies`);
			}
		}
		if (this.runCancelled()) return;
		const localText = localData && localData.byteLength <= MERGE_MAX_BYTES ? tryDecodeUtf8(localData) : null;
		let staged: DownloadResult | undefined;
		if (autoDownload || localText !== null) {
			try {
				staged = await this.fetchDownload(autoDownload ?? { kind: "download", path, remote: remoteFile });
			} catch (e) {
				// A mismatch is never a reason to run the auto policy. Other
				// preview errors may fall back only if that policy needs no download.
				if (autoDownload || e instanceof DownloadIntegrityError) throw e;
				this.log.warn(`conflict ${path}: could not load remote copy (${errMsg(e)}) — auto policy applies`);
			}
		}
		if (this.runCancelled()) return;

		let acceptedUnverified = false;
		if (staged && localData && localText !== null && localFile && remoteFile && this.conflictResolver
			&& (staged.integrity === "verified" || this.activeOptions?.manual)) {
			const remoteText = staged.data.byteLength <= MERGE_MAX_BYTES ? tryDecodeUtf8(staged.data) : null;
			if (remoteText !== null) {
				const decision = await this.conflictResolver({
					path, localText, remoteText,
					localMtime: localFile.mtime, localSize: localFile.size,
					remoteMtime: remoteFile.lastModified, remoteSize: remoteFile.size,
					integrity: staged.integrity,
				});
				if (this.runCancelled()) return;
				this.log.info(`conflict ${path}: user chose ${decision}`);
				if (decision === "skip") {
					group.decisionOps = [];
					return;
				}
				acceptedUnverified = staged.integrity === "missing-hash";
				// Do not apply a decision based on a stale preview of the local copy.
				const current = await this.readLocalBinary(path);
				const currentBytes = current && new Uint8Array(current);
				if (!currentBytes || currentBytes.byteLength !== localData.byteLength
					|| !new Uint8Array(localData).every((byte, i) => byte === currentBytes[i])) {
					throw new Error("local file changed during conflict review");
				}
				if (this.runCancelled()) return;
				if (decision === "concat") {
					const merged = utf8ToBytes(`${localText}\n\n---\n\n${remoteText}`);
					const mtime = Date.now();
					const buffer = merged.buffer.slice(
						merged.byteOffset, merged.byteOffset + merged.byteLength,
					) as ArrayBuffer;
					if (!await this.atomicWrite(path, buffer, mtime)) return;
					localFile.mtime = mtime;
					localFile.size = buffer.byteLength;
				}
				ops = group.decisionOps = mergeDecisionOps(
					decision, path, localFile, remoteFile, this.getSettings().conflictPolicy,
				);
			}
		}

		const download = ops.find(op => op.kind === "download");
		const beforeDownload = ops.find(op => op.kind === "trashLocal" || op.kind === "renameLocal");
		const copyPath = beforeDownload?.toPath ?? (download && download.path !== path ? download.path : undefined);
		if (copyPath && reservedPaths.has(pathKey(copyPath))) {
			throw new Error(`conflict copy destination already exists: ${copyPath}`);
		}
		if (download) {
			if (!staged) throw new Error("missing staged conflict download");
			if (beforeDownload && staged.integrity === "missing-hash" && !acceptedUnverified) {
				if (!await this.approveUnverified(path)) return;
			}
			// Prepare the actual write before moving/trashing the original. The
			// create-only commit then checks that its destination is still free.
			const written = await this.writeDownload(download, staged, {
				newOnly: true,
				beforeCommit: beforeDownload && (() => {
					if (!localFile) throw new Error("missing local conflict source");
					return beforeDownload.kind === "renameLocal"
						? this.opRenameLocal(beforeDownload, localFile)
						: this.trashLocal(beforeDownload, localFile);
				}),
			});
			if (!written) return;
		}
		// Once the download/merge is committed, finish its dependent upload;
		// never run this upload when staging or the local write failed.
		for (const op of ops) {
			if (op.kind !== "upload") continue;
			if (this.runCancelled()) return;
			try {
				await this.opUpload(op);
			} catch (e) {
				throw new Error(`conflict upload ${op.path} failed: ${errMsg(e)}`);
			}
		}
	}

	/* ---------------- plan execution ---------------- */

	private async executePlan(plan: SyncPlan, local: LocalTree, remote: RemoteTree): Promise<void> {
		const groups = new Map<string, ConflictGroup>();
		const ask = this.getSettings().conflictResolution === "ask" && this.conflictResolver;
		for (const op of plan.ops) {
			const path = op.conflict?.path;
			if (!path) continue;
			const group = groups.get(path) ?? { path, ops: [], prompt: false };
			group.ops.push(op);
			groups.set(path, group);
		}
		for (const [path, group] of groups) {
			const localFile = local.files.get(path);
			const remoteFile = remote.files.get(path);
			group.prompt = Boolean(ask && !this.isConfig(path) && localFile && remoteFile
				&& localFile.size <= MERGE_MAX_BYTES && remoteFile.size <= MERGE_MAX_BYTES);
			if (!group.prompt && !group.ops.some(op => op.kind === "download")) groups.delete(path);
		}
		const grouped = (op: SyncOp): boolean => !!op.conflict && groups.has(op.conflict.path);
		const ordinary = plan.ops.filter(op => !grouped(op));
		// Do not reuse a conflict-copy name even if an earlier phase removed
		// it. Check live disk state too, for paths invisible to both scans.
		const reservedPaths = new Set([
			...local.files.keys(), ...local.folders, ...local.excluded,
			...remote.files.keys(), ...remote.folders.keys(), ...this.base.keys(),
		].map(pathKey));
		const phases: Array<{ phase: number; run: (ops: SyncOp[]) => Promise<void> }> = [
			// renameRemote FIRST, before all deletes (mirrors the official engine).
			{ phase: 0, run: ops => this.runSequential(ops, op => this.opRenameRemote(op)) },
			{ phase: 1, run: ops => this.runSequential(ops, op => this.opTrashLocal(op)) },
			{ phase: 2, run: ops => this.runSequential(ops, op => this.opTrashRemote(op)) },
			{ phase: 3, run: ops => this.runSequential(ops, op => this.opMkdirRemote(op)) },
			{ phase: 4, run: ops => this.runSequential(ops, op => this.opMkdirLocal(op)) },
			{ phase: 6, run: ops => this.runPool(ops, op => this.opUpload(op)) },
			{ phase: 7, run: async ops => {
				await this.runPool(ops, op => this.opDownload(op));
				// One staged conflict at a time; don't hold all preview/download buffers.
				for (const group of groups.values()) {
					if (this.runCancelled() || this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) break;
					await this.guarded({ kind: "download", path: group.path },
						() => this.executeConflict(group, local, remote, reservedPaths), group.ops.length);
				}
			} },
			{ phase: 8, run: ops => this.runSequential(ops, op => this.opTrashRemoteDir(op)) },
			{ phase: 9, run: ops => this.runSequential(ops, op => this.opTrashLocalDir(op)) },
			{ phase: 10, run: ops => this.runSequential(ops, op => this.opRefreshBase(op)) },
			{ phase: 11, run: ops => this.runSequential(ops, op => this.opDropBase(op)) },
		];
		try {
			for (const { phase, run } of phases) {
				if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
					throw new Error("circuit breaker open");
				}
				await run(ordinary.filter(op => phaseOfKind(op.kind) === phase));
			}
		} finally {
			if ([...groups.values()].some(group => group.decisionOps)) {
				plan.ops = plan.ops.filter(op => !op.conflict || !groups.get(op.conflict.path)?.decisionOps);
				for (const group of groups.values()) {
					if (group.decisionOps) plan.ops.push(...group.decisionOps);
				}
				plan.counts.uploads = plan.ops.filter(op => op.kind === "upload").length;
				plan.counts.downloads = plan.ops.filter(op => op.kind === "download").length;
				plan.counts.trashLocal = plan.ops.filter(op => op.kind === "trashLocal").length;
				plan.counts.trashRemote = plan.ops.filter(op => op.kind === "trashRemote").length;
			}
		}
	}

	private async runSequential(ops: SyncOp[], fn: (op: SyncOp) => Promise<void>): Promise<void> {
		for (const op of ops) {
			if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) return;
			if (this.runCancelled()) return;
			await this.guarded(op, fn);
		}
	}

	private async runPool(ops: SyncOp[], fn: (op: SyncOp) => Promise<void>): Promise<void> {
		const concurrency = Platform.isMobileApp ? 3 : 5;
		await mapPool(ops, concurrency, async op => {
			// Late-queue ops are skipped once the circuit breaker opens or the
			// run is cancelled (checked again by `guarded`'s callers).
			if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) return;
			if (this.runCancelled()) return;
			await this.guarded(op, fn);
		});
	}

	private async guarded(op: SyncOp, fn: (op: SyncOp) => Promise<void>, units = 1): Promise<void> {
		try {
			await fn(op);
			this.consecutiveFailures = 0;
			this.opsSincePersist++;
			if (this.opsSincePersist >= PERSIST_EVERY_OPS) this.persistState();
		} catch (e) {
			this.consecutiveFailures++;
			this.opFailures++;
			this.log.error(`${op.kind} ${op.path} failed: ${errMsg(e)}`);
		}
		this.progressDone += units;
		this.emitProgress(phaseLabel(op.kind), describeOp(op));
	}

	private dropRemoteTreeCache(): void {
		if (this.state) this.state.remoteTreeCache = null;
		this.memoryTreeCache = null;
	}

	private persistState(): void {
		if (!this.state) return;
		mapIntoState(this.state, this.base);
		// Memory-only credential mode: the remote-tree cache holds per-file
		// content keys — never persist it in that mode (review m4). The
		// in-memory copy still serves fast polling within the session.
		if (this.getSettings().memoryOnlyCredentials && this.state.remoteTreeCache) {
			saveState(this.app, { ...this.state, remoteTreeCache: null });
		} else {
			saveState(this.app, this.state);
		}
		this.opsSincePersist = 0;
	}

	/* ---------------- individual ops ---------------- */

	private async opTrashLocal(op: SyncOp): Promise<void> {
		if (await this.trashLocal(op)) this.base.delete(op.path);
	}

	private async trashLocal(op: SyncOp, expected?: LocalFile): Promise<boolean> {
		if (this.isConfig(op.path)) {
			// Config files are invisible to the Vault API: trash via adapter
			// (system trash first, vault .trash fallback) — never a hard delete.
			const stat = expected && await this.vault.adapter.stat(op.path);
			if (expected && (stat?.type !== "file" || !matchesLocalFile(stat, expected))) {
				throw new Error("local file changed before conflict replacement");
			}
			const exists = stat || await this.vault.adapter.exists(op.path);
			if (this.runCancelled()) return false;
			if (exists) {
				try {
					const trashed = await this.vault.adapter.trashSystem(op.path);
					if (!trashed) await this.vault.adapter.trashLocal(op.path);
				} catch {
					await this.vault.adapter.trashLocal(op.path);
				}
			}
		} else {
			const file = this.vault.getFileByPath(op.path);
			if (expected && (!file || !matchesLocalFile(file.stat, expected))) {
				throw new Error("local file changed before conflict replacement");
			}
			if (this.runCancelled()) return false;
			if (file) {
				if (expected) {
					// A replaced conflict copy must be recoverable regardless of
					// the user's deletion preference. Vault.trash falls back to
					// vault trash if system trash is unavailable.
					await this.vault.trash(file, true);
				} else {
					await this.app.fileManager.trashFile(file);
				}
			}
		}
		this.log.info(`Deleted ${op.path} on this device (moved to trash)`);
		return true;
	}

	private async opTrashRemote(op: SyncOp): Promise<void> {
		if (op.remote) await this.client.fileTrash(op.remote.uuid);
		this.base.delete(op.path);
		this.dropRemoteTreeCache();
		this.log.info(`Deleted ${op.path} on Filen (moved to trash)`);
	}

	private async opMkdirRemote(op: SyncOp): Promise<void> {
		await this.ensureRemoteFolder(op.path);
		this.dropRemoteTreeCache();
		this.log.info(`Created folder ${op.path} on Filen`);
	}

	private async opMkdirLocal(op: SyncOp): Promise<void> {
		await this.ensureLocalFolder(op.path);
		this.log.info(`Created folder ${op.path} on this device`);
	}

	private async opRenameLocal(op: SyncOp, expected: LocalFile): Promise<boolean> {
		if (!op.toPath) throw new Error(`missing rename destination for ${op.path}`);
		if (await this.localPathExists(op.toPath)) {
			throw new Error(`conflict copy destination already exists: ${op.toPath}`);
		}
		const file = this.vault.getFileByPath(op.path);
		if (!file || !matchesLocalFile(file.stat, expected)) {
			throw new Error("local file changed before conflict rename");
		}
		if (this.runCancelled()) return false;
		await this.vault.rename(file, op.toPath);
		// The download updates the original base only after its write; the
		// renamed copy is new until its upload succeeds.
		this.log.info(`Kept both copies of ${op.path} — the other version is ${op.toPath}`);
		return true;
	}

	/**
	 * Server-side rename/move of an unchanged remote file (feature D): update
	 * the file-key-encrypted name + master-key-encrypted metadata, then move
	 * to the new parent folder if the directory changed. The base record
	 * moves fromPath → toPath keeping the same remote uuid.
	 */
	private async opRenameRemote(op: SyncOp): Promise<void> {
		if (!op.toPath || !op.rename) throw new Error(`malformed renameRemote op for ${op.path}`);
		// Config files are invisible to the Vault API — stat them via adapter.
		let localMtime: number;
		let localSize: number;
		const file = this.vault.getFileByPath(op.toPath);
		if (file) {
			localMtime = file.stat.mtime;
			localSize = file.stat.size;
		} else if (this.isConfig(op.toPath)) {
			const st = await this.vault.adapter.stat(op.toPath);
			if (!st || st.type !== "file") {
				throw new Error(`renamed file vanished before remote rename: ${op.toPath}`);
			}
			localMtime = st.mtime;
			localSize = st.size;
		} else {
			throw new Error(`renamed file vanished before remote rename: ${op.toPath}`);
		}
		const newParentUuid = await this.ensureRemoteFolder(parentDir(op.toPath));
		await this.client.fileRename(
			op.rename.uuid, baseNameOf(op.toPath), op.rename.fileKey, op.rename.metadata,
		);
		if (parentDir(op.path) !== parentDir(op.toPath)) {
			await this.client.fileMove(op.rename.uuid, newParentUuid);
		}
		const record = this.base.get(op.path);
		this.base.delete(op.path);
		this.base.set(op.toPath, {
			localMtime,
			localSize,
			remoteUuid: op.rename.uuid,
			remoteMtime: record?.remoteMtime ?? op.rename.metadata.lastModified,
			remoteSize: record?.remoteSize ?? op.rename.metadata.size,
		});
		this.dropRemoteTreeCache();
		this.log.info(`Renamed ${op.path} to ${op.toPath} on Filen`);
	}

	private async opUpload(op: SyncOp): Promise<void> {
		let name: string;
		let data: ArrayBuffer;
		// Capture mtime/size BEFORE reading (guard 5): if the file changes
		// during upload, next cycle re-uploads.
		let mtimeBefore: number;
		let sizeBefore: number;
		if (this.isConfig(op.path)) {
			// Config files are invisible to the Vault API → adapter IO.
			const stat = await this.vault.adapter.stat(op.path);
			if (!stat) throw new Error(`file vanished before upload: ${op.path}`);
			mtimeBefore = stat.mtime;
			sizeBefore = stat.size;
			data = await this.vault.adapter.readBinary(op.path);
			name = baseNameOf(op.path);
		} else {
			const file = this.vault.getFileByPath(op.path);
			if (!file) throw new Error(`file vanished before upload: ${op.path}`);
			mtimeBefore = file.stat.mtime;
			sizeBefore = file.stat.size;
			data = await this.vault.readBinary(file);
			name = file.name;
		}
		const parentUuid = await this.ensureRemoteFolder(parentDir(op.path));
		const result = await this.client.uploadFile(
			parentUuid, name, data, mtimeBefore, undefined,
			this.emitChunkProgress(op, "Uploading"),
		);
		this.base.set(op.path, {
			localMtime: mtimeBefore,
			localSize: sizeBefore,
			remoteUuid: result.uuid,
			remoteMtime: result.lastModified,
			remoteSize: result.size,
		});
		this.dropRemoteTreeCache();
		this.log.info(`Uploaded ${op.path} (${formatBytes(result.size)}, ${pluralize(result.chunks, "chunk")})`);
		// keep_newer conflict: trash the remote loser only AFTER the winner landed.
		if (op.trashRemoteUuidAfter) {
			await this.client.fileTrash(op.trashRemoteUuidAfter);
			this.log.info(`Deleted the losing Filen copy of conflict ${op.path} (moved to trash)`);
		}
	}

	private async fetchDownload(op: SyncOp): Promise<DownloadResult> {
		const remote = op.remote;
		if (!remote) throw new Error(`missing remote info for ${op.path}`);
		const result = await this.client.downloadFile(
			{
				uuid: remote.uuid,
				bucket: remote.bucket,
				region: remote.region,
				chunks: remote.chunks,
			},
			remote.key,
			remote.hash,
			this.emitChunkProgress(op, "Downloading"),
		);
		if (result.integrity === "missing-hash") {
			this.log.warn(`Unverified download for ${op.path}: remote file has no SHA-512 hash`);
		}
		return result;
	}

	private async approveUnverified(path: string): Promise<boolean> {
		if (this.runCancelled()) return false;
		if (!this.activeOptions?.manual || !this.confirmUnverified || !await this.confirmUnverified(path)) {
			if (this.runCancelled()) return false;
			throw new Error("unverified download: missing SHA-512 hash; replacement requires manual approval");
		}
		return !this.runCancelled();
	}

	private async opDownload(op: SyncOp): Promise<void> {
		const staged = await this.fetchDownload(op);
		if (this.runCancelled()) return;
		let newOnly = staged.integrity === "missing-hash";
		if (newOnly && await this.localPathExists(op.path)) {
			const before = await this.vault.adapter.stat(op.path);
			if (before?.type !== "file") throw new Error("unverified download: destination is not a regular file");
			if (!await this.approveUnverified(op.path)) return;
			const after = await this.vault.adapter.stat(op.path);
			if (after?.type !== "file" || before.mtime !== after.mtime
				|| before.ctime !== after.ctime || before.size !== after.size) {
				throw new Error("destination changed during unverified download confirmation");
			}
			newOnly = false;
		}
		await this.writeDownload(op, staged, { newOnly });
	}

	private async writeDownload(op: SyncOp, { data }: DownloadResult, options: WriteOptions): Promise<boolean> {
		const remote = op.remote;
		if (!remote) throw new Error(`missing remote info for ${op.path}`);
		if (!await this.atomicWrite(op.path, data, remote.lastModified, options)) return false;
		// keep_both conflict loser copy (local won the original name): do NOT
		// record a base entry for the "name (conflict …).ext" download — the
		// next run must treat it as a NEW local file and upload it, not read
		// its absence remotely as a local deletion and trash it.
		const isConflictLoserCopy = op.conflict?.policy === "keep_both" && op.conflict.winner === "local";
		if (!isConflictLoserCopy) {
			this.base.set(op.path, {
				localMtime: remote.lastModified,
				localSize: data.byteLength,
				remoteUuid: remote.uuid,
				remoteMtime: remote.lastModified,
				remoteSize: remote.size,
			});
		}
		this.log.info(`Downloaded ${op.path} (${formatBytes(data.byteLength)})`);
		return true;
	}

	private async localPathExists(path: string): Promise<boolean> {
		return !!this.vault.getAbstractFileByPath(path) || await this.vault.adapter.exists(path);
	}

	/**
	 * New destinations (and conflict replacements) stage a temp file before
	 * commit. An unverified new download never takes an overwrite branch,
	 * including when the Vault index cannot see an occupied path.
	 */
	private async atomicWrite(
		path: string, data: ArrayBuffer, mtime: number, { newOnly, beforeCommit }: WriteOptions = {},
	): Promise<boolean> {
		if (this.runCancelled()) return false;
		const adapter = this.vault.adapter;
		const existing = !newOnly && !this.isConfig(path) && this.vault.getFileByPath(path);
		if (existing) {
			await this.vault.modifyBinary(existing, data, { mtime });
			return true;
		}
		const tmpPath = path + TMP_SUFFIX;
		await this.ensureLocalFolder(parentDir(path));
		const writeTimes = { mtime, ctime: mtime };
		if (!beforeCommit && await this.localPathExists(path)) {
			if (newOnly) throw new Error(`destination already exists; refusing to overwrite ${path}`);
			if (this.runCancelled()) return false;
			const indexed = this.vault.getFileByPath(path);
			if (indexed && !this.isConfig(path)) {
				await this.vault.modifyBinary(indexed, data, { mtime });
			} else {
				if (!this.isConfig(path)) this.log.warn(`overwriting existing untracked file ${path}`);
				await adapter.writeBinary(path, data, writeTimes);
			}
			return true;
		}
		if (await this.localPathExists(tmpPath)) throw new Error(`temporary destination already exists: ${tmpPath}`);
		if (this.runCancelled()) return false;
		let committed = false;
		try {
			await adapter.writeBinary(tmpPath, data, writeTimes);
			const tmpStat = await adapter.stat(tmpPath);
			if (tmpStat?.type !== "file" || tmpStat.size !== data.byteLength
				|| wholeSeconds(tmpStat.mtime) !== wholeSeconds(mtime)) {
				throw new Error(`tmp write verification failed for ${path}`);
			}
			if (this.runCancelled()) return false;
			if (beforeCommit && !await beforeCommit()) return false;
			if (await this.localPathExists(path)) {
				throw new Error(`destination already exists; refusing to overwrite ${path}`);
			}
			// After a conflict move/trash, finish the local commit even if the
			// user cancels in the middle; don't leave the original path empty.
			if (!beforeCommit && this.runCancelled()) return false;
			await adapter.rename(tmpPath, path);
			committed = true;
			return true;
		} finally {
			if (!committed) {
				await adapter.remove(tmpPath).catch(e => {
					this.log.warn(`could not clean staged download ${tmpPath}: ${errMsg(e)}`);
				});
			}
		}
	}

	private async opTrashRemoteDir(op: SyncOp): Promise<void> {
		const uuid = this.remoteFolderCache.get(op.path);
		if (uuid) {
			await this.client.dirTrash(uuid);
			this.remoteFolderCache.delete(op.path);
			this.dropRemoteTreeCache();
		}
		this.log.info(`Deleted folder ${op.path} on Filen (moved to trash)`);
	}

	private async opTrashLocalDir(op: SyncOp): Promise<void> {
		if (this.isConfig(op.path)) {
			if (await this.vault.adapter.exists(op.path)) {
				try {
					const trashed = await this.vault.adapter.trashSystem(op.path);
					if (!trashed) await this.vault.adapter.trashLocal(op.path);
				} catch {
					await this.vault.adapter.trashLocal(op.path);
				}
			}
			this.log.info(`Deleted folder ${op.path} on this device (moved to trash)`);
			return;
		}
		const folder = this.vault.getFolderByPath(op.path);
		if (folder) {
			await this.app.fileManager.trashFile(folder);
		}
		this.log.info(`Deleted folder ${op.path} on this device (moved to trash)`);
	}

	private async opRefreshBase(op: SyncOp): Promise<void> {
		const remote = op.remote;
		if (!remote) return;
		if (this.isConfig(op.path)) {
			const stat = await this.vault.adapter.stat(op.path);
			if (!stat) return;
			this.base.set(op.path, {
				localMtime: stat.mtime,
				localSize: stat.size,
				remoteUuid: remote.uuid,
				remoteMtime: remote.lastModified,
				remoteSize: remote.size,
			});
			return;
		}
		const file = this.vault.getFileByPath(op.path);
		if (!file) return;
		this.base.set(op.path, {
			localMtime: file.stat.mtime,
			localSize: file.stat.size,
			remoteUuid: remote.uuid,
			remoteMtime: remote.lastModified,
			remoteSize: remote.size,
		});
	}

	private async opDropBase(op: SyncOp): Promise<void> {
		this.base.delete(op.path);
	}

	/* ---------------- folder chains ---------------- */

	/** Resolve/create the remote folder chain, shallowest first. Cached per run. */
	private async ensureRemoteFolder(path: string): Promise<string> {
		if (path === "") {
			const credentials = this.getCredentials();
			if (!credentials) throw new Error("not connected");
			return credentials.syncRootUuid;
		}
		const cached = this.remoteFolderCache.get(path);
		if (cached) return cached;
		const parent = parentDir(path);
		const parentUuid = await this.ensureRemoteFolder(parent);
		const name = path.slice(parent.length === 0 ? 0 : parent.length + 1);
		const uuid = await this.client.dirCreate(name, parentUuid);
		this.remoteFolderCache.set(path, uuid);
		return uuid;
	}

	private async ensureLocalFolder(path: string): Promise<void> {
		if (path === "") return;
		if (this.isConfig(path)) {
			// Config subfolders (e.g. .obsidian/snippets) via adapter.mkdir.
			if (await this.vault.adapter.exists(path)) return;
			await this.ensureLocalFolder(parentDir(path));
			if (!(await this.vault.adapter.exists(path))) {
				try {
					await this.vault.adapter.mkdir(path);
				} catch (e) {
					if (await this.vault.adapter.exists(path)) return;
					throw e;
				}
			}
			return;
		}
		if (this.vault.getAbstractFileByPath(path)) return;
		await this.ensureLocalFolder(parentDir(path));
		if (!this.vault.getAbstractFileByPath(path)) {
			try {
				await this.vault.createFolder(path);
			} catch (e) {
				// Lost a race with another op — only ignore "already exists".
				if (this.vault.getAbstractFileByPath(path)) return;
				throw e;
			}
		}
	}

	/* ---------------- startup housekeeping ---------------- */

	/** Guard 7: remove stray *.filen-tmp files left by an interrupted run. */
	async cleanupStrayTmpFiles(): Promise<void> {
		for (const file of this.vault.getFiles()) {
			if (file.path.endsWith(TMP_SUFFIX)) {
				try {
					await this.vault.adapter.remove(file.path);
					this.log.info(`cleaned stray tmp file ${file.path}`);
				} catch (e) {
					this.log.warn(`could not clean stray tmp file ${file.path}: ${errMsg(e)}`);
				}
			}
		}
	}
}

function phaseOfKind(kind: SyncOp["kind"]): number {
	switch (kind) {
		case "renameRemote": return 0;
		case "trashLocal": return 1;
		case "trashRemote": return 2;
		case "mkdirRemote": return 3;
		case "mkdirLocal": return 4;
		case "renameLocal": return 5;
		case "upload": return 6;
		case "download": return 7;
		case "trashRemoteDir": return 8;
		case "trashLocalDir": return 9;
		case "refreshBase": return 10;
		case "dropBase": return 11;
	}
}

function parentDir(path: string): string {
	const idx = path.lastIndexOf("/");
	return idx === -1 ? "" : path.slice(0, idx);
}

function pathKey(path: string): string {
	return normalizeVaultPath(path).toLowerCase();
}

function matchesLocalFile(stat: { mtime: number; size: number }, expected: LocalFile): boolean {
	// Unlike cross-device sync comparisons, this checks the same local file
	// against this run's scan before a destructive step.
	return stat.mtime === expected.mtime && stat.size === expected.size;
}

/** Human phase label for the progress modal, derived from the op just run. */
function phaseLabel(kind: SyncOp["kind"]): string {
	switch (kind) {
		case "upload": return "Uploading";
		case "download": return "Downloading";
		case "trashLocal":
		case "trashRemote":
		case "trashLocalDir":
		case "trashRemoteDir": return "Deleting";
		case "renameRemote": return "Renaming";
		case "renameLocal": return "Resolving conflicts";
		case "mkdirLocal":
		case "mkdirRemote": return "Creating folders";
		default: return "Finishing";
	}
}

function describeOp(op: SyncOp): string {
	if (op.toPath) return `${op.path} → ${op.toPath}`;
	return op.path;
}

export function errMsg(e: unknown): string {
	if (e instanceof Error) return e.message;
	return String(e);
}
