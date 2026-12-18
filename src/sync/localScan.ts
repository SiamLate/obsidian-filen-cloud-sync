/**
 * Local vault scan → LocalTree (the design docs).
 * Excludes: configDir, dotfiles (setting), .trash, *.filen-tmp, ignore
 * patterns (+ .filenignore), reserved names, oversized files.
 * Detects case-insensitive collisions (first wins, rest skipped + warned).
 *
 * v0.4.0 feature A: with syncConfigDir on, the blanket configDir exclusion
 * yields to exactly the allowlisted paths (scanned via vault.adapter — they
 * are invisible to the Vault API). workspace.json/workspace* stay HARD
 * excluded even when allowlisted.
 */

import type { Vault } from "obsidian";
import {
	detectCaseCollisions,
	baseNameOf,
	isReservedName,
	isWorkspaceFileName,
	matchesIgnore,
	normalizeVaultPath,
	parseIgnorePatterns,
} from "../util";
import type { LocalFile, LocalTree } from "./types";

export interface LocalScanOptions {
	excludeDotFiles: boolean;
	ignorePatterns: string;
	skipLargeFiles: boolean;
	skipSizeLargerThanMB: number;
	/** Vault-relative ignored folder prefixes (NFC, no slashes) — feature A. */
	ignoredFolders: string[];
	/** v0.4.0 feature A: opt-in selective .obsidian config sync. */
	syncConfigDir?: boolean;
	/** Paths relative to configDir (files, or folders synced recursively). */
	configSyncAllowlist?: string[];
}

const TMP_SUFFIX = ".filen-tmp";

/** Plugin folders that must never sync, including ids this plugin used before. */
const OWN_PLUGIN_IDS = ["filen-vault-sync", "filen-cloud-sync", "filen-sync"];

/** True when `normalized` (under cfg) is covered by an allowlist entry. */
export function allowlistAllows(normalized: string, cfg: string, allowlist: string[] | undefined): boolean {
	const relative = normalized === cfg ? "" : normalized.slice(cfg.length + 1);
	for (const rawEntry of allowlist ?? []) {
		const entry = normalizeVaultPath(rawEntry);
		if (entry.length === 0) continue;
		if (relative === entry || relative.startsWith(entry + "/")) return true;
	}
	return false;
}

export type PathExclusion = (path: string, isDir: boolean) => string | null;

/** Compile both user sources once and share the rule with both inventories. */
export async function loadPathExclusions(vault: Vault, opts: LocalScanOptions): Promise<PathExclusion> {
	const extra = await vault.adapter.exists(".filenignore") ? await vault.adapter.read(".filenignore") : "";
	const rules = parseIgnorePatterns(`${opts.ignorePatterns}\n${extra}`);
	const folders = (opts.ignoredFolders ?? []).map(normalizeVaultPath).filter(Boolean);
	const cfg = normalizeVaultPath(vault.configDir);
	return (path, isDir) => {
		const normalized = normalizeVaultPath(path);
		if (folders.some(prefix => normalized === prefix || normalized.startsWith(prefix + "/"))) {
			return "ignored folder";
		}
		const underConfig = normalized === cfg || normalized.startsWith(cfg + "/");
		const segments = normalized.split("/");
		if (!underConfig && opts.excludeDotFiles && segments.some(segment => segment.startsWith("."))) {
			return "dotfile";
		}
		if (matchesIgnore(rules, normalized, isDir)) return "ignore pattern";
		// An exception cannot recreate a directory that is itself excluded.
		let parent = "";
		for (const segment of segments.slice(0, -1)) {
			parent = parent === "" ? segment : `${parent}/${segment}`;
			if (matchesIgnore(rules, parent, true)) return "ignore pattern";
		}
		return null;
	};
}

function shouldExcludePath(
	path: string,
	isDir: boolean,
	configDir: string,
	opts: LocalScanOptions,
	exclude: PathExclusion,
): string | null {
	const normalized = normalizeVaultPath(path);
	// v0.5.0+: internal sync files at the vault root (the shared-preferences
	// file current AND legacy names, *.filen-tmp strays) are managed ONLY via
	// explicit client calls — never synced as vault content, even when
	// excludeDotFiles is off (hard reserved exclusion).
	if (!normalized.includes("/") && normalized.startsWith(".filen-")) {
		return "internal sync file";
	}
	const cfg = normalizeVaultPath(configDir);
	const underConfig = normalized === cfg || normalized.startsWith(cfg + "/");
	if (underConfig) {
		// HARD guard: workspace.json/workspace* never sync, allowlist or not.
		if (isWorkspaceFileName(baseNameOf(normalized))) return "workspace files never sync";
		// HARD guard: our own plugin state (data.json holds per-device
		// bookkeeping) never syncs, even under the "plugins" preset — the
		// shared-settings feature is the channel for preferences. Covers
		// previous ids so a leftover install is still never uploaded.
		if (OWN_PLUGIN_IDS.some(id => normalized.startsWith(`${cfg}/plugins/${id}`))) {
			return "own plugin state never syncs";
		}
		if (!opts.syncConfigDir || !allowlistAllows(normalized, cfg, opts.configSyncAllowlist)) {
			return "config dir";
		}
	}
	const segments = normalized.split("/");
	if (segments.includes(".trash")) return "trash folder";
	if (!isDir && normalized.endsWith(TMP_SUFFIX)) return "stray tmp file";
	const base = segments[segments.length - 1] as string;
	if (isReservedName(base)) return "reserved name";
	return exclude(normalized, isDir);
}

export async function scanLocalVault(vault: Vault, opts: LocalScanOptions, exclude?: PathExclusion): Promise<LocalTree> {
	const excludePath = exclude ?? await loadPathExclusions(vault, opts);

	const skipped: Array<{ path: string; reason: string }> = [];
	const excluded = new Set<string>();
	const sizeLimitBytes = opts.skipLargeFiles
		? opts.skipSizeLargerThanMB * 1024 * 1024
		: Number.POSITIVE_INFINITY;

	const files = new Map<string, LocalFile>();
	const allPaths: string[] = [];
	const addScannedFile = (path: string, mtime: number, size: number): void => {
		const reason = shouldExcludePath(path, false, vault.configDir, opts, excludePath);
		if (reason) {
			skipped.push({ path, reason });
			excluded.add(path); // exists in the vault — ignored ≠ deleted
			return;
		}
		if (size > sizeLimitBytes) {
			skipped.push({ path, reason: `larger than ${opts.skipSizeLargerThanMB} MB` });
			excluded.add(path);
			return;
		}
		allPaths.push(path);
		files.set(path, { path, mtime, size });
	};
	for (const file of vault.getFiles()) {
		addScannedFile(normalizeVaultPath(file.path), file.stat.mtime, file.stat.size);
	}

	// Folders (incl. empty ones) so empty dirs sync.
	const folders = new Set<string>();
	const addScannedFolder = (path: string): void => {
		if (path.length === 0) return;
		const reason = shouldExcludePath(path, true, vault.configDir, opts, excludePath);
		if (reason) {
			// A structural config ancestor is not itself transferable, but
			// an explicitly allowlisted descendant must still be able to sync.
			if (reason === "config dir" && opts.syncConfigDir) {
				const cfg = normalizeVaultPath(vault.configDir);
				if (opts.configSyncAllowlist?.some(entry => {
					const normalized = normalizeVaultPath(entry);
					return normalized !== "" && `${cfg}/${normalized}`.startsWith(path + "/");
				})) return;
			}
			excluded.add(path);
			skipped.push({ path, reason });
			return;
		}
		folders.add(path);
	};

	// v0.4.0 feature A: allowlisted config files/folders are invisible to the
	// Vault API → resolve them through vault.adapter (exists/stat/list).
	// A failed entry is skipped loudly, never treated as deleted.
	if (opts.syncConfigDir) {
		const cfg = normalizeVaultPath(vault.configDir);
		for (const rawEntry of opts.configSyncAllowlist ?? []) {
			const entry = normalizeVaultPath(rawEntry);
			if (entry.length === 0) continue;
			const entryPath = `${cfg}/${entry}`;
			try {
				const stat = await vault.adapter.stat(entryPath);
				if (!stat) continue; // entry not present on this device
				if (stat.type === "folder") {
					addScannedFolder(entryPath);
					// adapter.list is NON-recursive (obsidian.d.ts) — walk the
					// tree ourselves with a queue. (Test mocks must match the
					// non-recursive contract or this bug stays invisible.)
					const queue: string[] = [entryPath];
					while (queue.length > 0) {
						const dir = queue.shift() as string;
						const listing = await vault.adapter.list(dir);
						for (const folderPath of listing.folders) {
							const nested = normalizeVaultPath(folderPath);
							addScannedFolder(nested);
							queue.push(nested);
						}
						for (const filePath of listing.files) {
							const normalized = normalizeVaultPath(filePath);
							const fileStat = await vault.adapter.stat(normalized);
							if (!fileStat) continue;
							addScannedFile(normalized, fileStat.mtime, fileStat.size);
						}
					}
				} else {
					addScannedFile(entryPath, stat.mtime, stat.size);
				}
			} catch {
				skipped.push({ path: entryPath, reason: "config scan failed" });
				excluded.add(entryPath);
			}
		}
	}

	// Case-collision detection: first (lexicographic) wins; rest skipped.
	const collisions = detectCaseCollisions(allPaths);
	for (const group of collisions) {
		for (let i = 1; i < group.length; i++) {
			const loser = group[i] as string;
			files.delete(loser);
			skipped.push({ path: loser, reason: `case collision with ${group[0] as string}` });
			excluded.add(loser);
		}
	}

	for (const folder of vault.getAllFolders(false)) {
		addScannedFolder(normalizeVaultPath(folder.path));
	}

	return { files, folders, skipped, excluded, collisions };
}
