/**
 * Version history UI (feature B): list a file's Filen versions newest-first
 * and restore an older one. Restore downloads the version by ITS OWN uuid,
 * decrypts with the key from ITS metadata, sha512-verifies when a hash is
 * present, and writes with mtime = now so the restored content wins the
 * next sync and propagates as a new version everywhere (intentional).
 */

import { App, Modal, Notice, Setting, TFile } from "obsidian";
import type { FilenClient } from "../filen/client";
import type { FileMetadata, FileVersionsResponse } from "../filen/types";
import type { SyncLog } from "../sync/log";
import { errMsg } from "../sync/engine";
import { loadState } from "../sync/state";
import { normalizeVaultPath } from "../util";
import { ConfirmModal } from "./confirm";

type VersionEntry = FileVersionsResponse["versions"][number];

interface ResolvedVersion {
	entry: VersionEntry;
	metadata: FileMetadata | null; // null when metadata would not decrypt
	isCurrent: boolean;
}

/** Version timestamps are seconds in listing rows; tolerate ms too. */
function versionMillis(timestamp: number): number {
	return timestamp < 1e12 ? timestamp * 1000 : timestamp;
}

function formatSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export class VersionHistoryModal extends Modal {
	private resolved: ResolvedVersion[] = [];
	private readonly path: string;
	private readonly originalMtime: number;
	private readonly originalSize: number;

	constructor(
		app: App,
		private readonly file: TFile,
		private readonly versions: VersionEntry[],
		private readonly currentUuid: string,
		private readonly client: FilenClient,
		private readonly log: SyncLog,
		private readonly isSyncRunning: () => boolean = () => false,
	) {
		super(app);
		this.path = normalizeVaultPath(file.path);
		this.originalMtime = file.stat.mtime;
		this.originalSize = file.stat.size;
	}

	onOpen(): void {
		this.setTitle(`Filen version history — ${this.file.name}`);
		const list = this.contentEl.createDiv({ cls: "filen-cloud-sync-versions-list" });
		list.setText("Loading versions…");
		void this.loadVersions(list);
	}

	private async loadVersions(list: HTMLElement): Promise<void> {
		const resolved: ResolvedVersion[] = [];
		for (const entry of this.versions) {
			let metadata: FileMetadata | null = null;
			try {
				metadata = await this.client.decryptFileMetadata(entry.metadata);
			} catch (e) {
				this.log.warn(`version ${entry.uuid.slice(0, 8)}… metadata not decryptable: ${errMsg(e)}`);
			}
			resolved.push({ entry, metadata, isCurrent: entry.uuid === this.currentUuid });
		}
		// Newest first; the current version pinned to the top.
		resolved.sort((a, b) => versionMillis(b.entry.timestamp) - versionMillis(a.entry.timestamp));
		if (!resolved.some(v => v.isCurrent) && resolved.length > 0) {
			(resolved[0] as ResolvedVersion).isCurrent = true; // fall back to newest
		}
		resolved.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));
		this.resolved = resolved;
		this.renderList(list);
	}

	private renderList(list: HTMLElement): void {
		list.empty();
		if (this.resolved.length === 0) {
			list.setText("No versions found on Filen for this file.");
			return;
		}
		for (const version of this.resolved) {
			const row = list.createDiv({ cls: "filen-cloud-sync-version-row" });
			const info = row.createDiv({ cls: "filen-cloud-sync-version-info" });
			const when = new Date(versionMillis(version.entry.timestamp)).toLocaleString();
			const size = version.metadata ? formatSize(version.metadata.size) : "unknown size";
			info.createDiv({ cls: "filen-cloud-sync-version-title" })
				.setText(`${when} — ${size}`);
			if (version.isCurrent) {
				info.createDiv({ cls: "filen-cloud-sync-version-badge" }).setText("Current version");
			} else if (!version.metadata) {
				info.createDiv({ cls: "filen-cloud-sync-version-badge" }).setText("Metadata not decryptable");
			}
			if (!version.isCurrent && version.metadata) {
				new Setting(row).addButton(button => button
					.setButtonText("Restore")
					.onClick(() => this.confirmRestore(version)));
			}
		}
	}

	private confirmRestore(version: ResolvedVersion): void {
		if (!version.metadata) return;
		const missingHash = version.metadata.hash === undefined || version.metadata.hash === "";
		const when = new Date(versionMillis(version.entry.timestamp)).toLocaleString();
		new ConfirmModal(
			this.app,
			"Restore this version?",
			`Replace ${this.path} with the version from ${when}? `
			+ (missingHash ? "This version has no SHA-512 hash. Its chunks will be authenticated, but the complete file cannot be verified. " : "")
			+ "Unsynced changes to the local file will be lost. "
			+ "The restored file gets the current time so it can upload on the next sync.",
			missingHash ? "Restore unverified version" : "Restore",
			() => void this.restore(version, missingHash),
		).open();
	}

	private unchangedFile(): TFile | null {
		const fresh = this.app.vault.getFileByPath(this.path);
		return fresh === this.file && fresh.stat.mtime === this.originalMtime
			&& fresh.stat.size === this.originalSize ? fresh : null;
	}

	private persistLog(): void {
		try {
			this.log.persist();
		} catch {
			// The in-memory log remains available. A storage error must not
			// hide or misreport the result of the restore itself.
		}
	}

	private reportRestoreFailure(reason: string): void {
		const message = `version restore failed for ${this.path}: ${reason}`;
		this.log.error(message);
		this.persistLog();
		new Notice(`Filen Vault Sync: ${message}`);
	}

	private async restore(version: ResolvedVersion, acceptMissingHash = false): Promise<void> {
		const metadata = version.metadata;
		if (!metadata) return;
		if (this.isSyncRunning()) {
			this.reportRestoreFailure("sync is running — restore after it finishes");
			return;
		}
		if (!this.unchangedFile()) {
			this.reportRestoreFailure("file changed since the version list loaded — re-open version history");
			return;
		}
		const notice = new Notice("Filen Vault Sync: restoring version…", 0);
		try {
			const { data, integrity } = await this.client.downloadFile(
				{
					uuid: version.entry.uuid,
					bucket: version.entry.bucket,
					region: version.entry.region,
					chunks: version.entry.chunks,
				},
				metadata.key,
				metadata.hash,
			);
			if (integrity === "missing-hash" && !acceptMissingHash) {
				throw new Error("missing SHA-512 hash; unverified restore was not confirmed");
			}
			const fresh = this.unchangedFile();
			if (!fresh || this.isSyncRunning()) {
				throw new Error("destination changed or sync started during download — re-open version history");
			}
			// mtime = NOW so the restored content wins the next sync and
			// propagates everywhere as a new version (intentional). Same-second
			// hole guard: if the base record has the same whole-second mtime AND
			// the same size, stat-based change detection would see no change and
			// the restore would never propagate — bump by one second.
			let mtime = Date.now();
			const base = loadState(this.app).files[this.path];
			if (base && base.localSize === data.byteLength
				&& Math.floor(mtime / 1000) === Math.floor(base.localMtime / 1000)) {
				mtime = base.localMtime + 1000;
			}
			await this.app.vault.modifyBinary(fresh, data, { mtime });
			if (integrity === "missing-hash") {
				this.log.warn(`restored unverified version of ${this.path} with explicit confirmation (missing SHA-512 hash)`);
				this.persistLog();
			}
			this.log.info(`restored ${this.path} from version of ${new Date(versionMillis(version.entry.timestamp)).toLocaleString()}`);
			new Notice(`Restored ${this.path} — run "Sync now" to propagate it everywhere`);
			this.close();
		} catch (e) {
			this.reportRestoreFailure(errMsg(e));
		} finally {
			notice.hide();
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
