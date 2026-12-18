/**
 * Conflict merge modal (v0.4.0 feature E, "ask" mode): side-by-side LOCAL vs
 * REMOTE view of a text conflict with line-diff highlighting (self-contained
 * Myers LCS from util.ts — purely visual; with no base content there is NO
 * auto-merge). Closing via the close button/Esc uses the existing policy for
 * verified downloads and skips unverified conflicts without consent.
 */

import { App, Modal, Setting } from "obsidian";
import type { ConflictPromptRequest, ConflictResolution } from "../sync/engine";
import { diffLines, formatBytes, formatLogTime } from "../util";

/** Rendering cap for pathological files (diff itself has a fallback too). */
const MAX_RENDERED_ROWS = 2000;

export class ConflictMergeModal extends Modal {
	private resolved = false;

	constructor(
		app: App,
		private readonly request: ConflictPromptRequest,
		private readonly resolve: (decision: ConflictResolution) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle("Resolve conflict");
		const body = this.contentEl.createDiv({ cls: "filen-cloud-sync-merge" });
		const unverified = this.request.integrity === "missing-hash";
		if (unverified) {
			body.createEl("p").setText(
				"The Filen copy has no SHA-512 hash and is unverified. Keeping the remote copy, "
				+ "applying your conflict policy, or concatenating may replace the local file using this copy. "
				+ "Close this dialog to leave both sides unchanged.",
			);
		}

		const header = body.createDiv({ cls: "filen-cloud-sync-merge-header" });
		header.createDiv({ cls: "filen-cloud-sync-merge-path" }).setText(this.request.path);
		const meta = header.createDiv({ cls: "filen-cloud-sync-merge-meta" });
		meta.setText(
			`Local: ${formatLogTime(this.request.localMtime)} · ${formatBytes(this.request.localSize)}`
			+ ` — Remote: ${formatLogTime(this.request.remoteMtime)} · ${formatBytes(this.request.remoteSize)}`,
		);

		const diff = diffLines(this.request.localText, this.request.remoteText);
		const columns = body.createDiv({ cls: "filen-cloud-sync-merge-columns" });
		const localCol = columns.createDiv({ cls: "filen-cloud-sync-merge-col" });
		const remoteCol = columns.createDiv({ cls: "filen-cloud-sync-merge-col" });
		localCol.createDiv({ cls: "filen-cloud-sync-merge-col-head" }).setText("Local");
		remoteCol.createDiv({ cls: "filen-cloud-sync-merge-col-head" }).setText("Remote");
		const localLines = localCol.createDiv({ cls: "filen-cloud-sync-merge-lines" });
		const remoteLines = remoteCol.createDiv({ cls: "filen-cloud-sync-merge-lines" });

		let rendered = 0;
		let truncated = 0;
		for (const op of diff) {
			if (rendered >= MAX_RENDERED_ROWS) {
				truncated++;
				continue;
			}
			rendered++;
			const localLine = localLines.createDiv({ cls: "filen-cloud-sync-merge-line" });
			const remoteLine = remoteLines.createDiv({ cls: "filen-cloud-sync-merge-line" });
			if (op.type === "same") {
				localLine.setText(op.line.length > 0 ? op.line : " ");
				remoteLine.setText(op.line.length > 0 ? op.line : " ");
			} else if (op.type === "remove") {
				localLine.addClass("filen-cloud-sync-merge-removed");
				localLine.setText(op.line);
				remoteLine.addClass("filen-cloud-sync-merge-blank");
				remoteLine.setText(" ");
			} else {
				remoteLine.addClass("filen-cloud-sync-merge-added");
				remoteLine.setText(op.line);
				localLine.addClass("filen-cloud-sync-merge-blank");
				localLine.setText(" ");
			}
		}
		if (truncated > 0) {
			body.createDiv({ cls: "filen-cloud-sync-merge-truncated" })
				.setText(`… ${truncated} further changed lines not shown`);
		}

		new Setting(body)
			.setDesc(
				"Concatenate writes local + remote into the local file (current time as "
				+ "mtime) and syncs it as a new version. The remote file is never trashed — "
				+ "its superseded content stays in Filen's version history.",
			)
			.addButton(button => button
				.setButtonText("Keep local")
				.onClick(() => this.choose("keep_local")))
			.addButton(button => button
				.setButtonText(unverified ? "Keep unverified remote" : "Keep remote")
				.onClick(() => this.choose("keep_remote")))
			.addButton(button => button
				.setButtonText(unverified ? "Apply conflict policy" : "Keep both")
				.onClick(() => this.choose("keep_both")))
			.addButton(button => button
				.setButtonText(unverified ? "Concatenate with unverified copy" : "Concatenate")
				.onClick(() => this.choose("concat")));
	}

	private choose(decision: ConflictResolution): void {
		if (this.resolved) return;
		this.resolved = true;
		this.resolve(decision);
		this.close();
	}

	onClose(): void {
		if (!this.resolved) {
			this.resolved = true;
			this.resolve(this.request.integrity === "missing-hash" ? "skip" : "keep_both");
		}
		this.contentEl.empty();
	}
}

/** Manual replacement outside the text merge view (normal, binary, config, etc.). */
export class UnverifiedDownloadModal extends Modal {
	private accepted = false;

	constructor(app: App, private readonly path: string, private readonly resolve: (accepted: boolean) => void) {
		super(app);
	}

	onOpen(): void {
		this.setTitle("Replace with an unverified download?");
		this.contentEl.createEl("p").setText(
			`Filen did not provide a SHA-512 hash for ${this.path}. Its bytes could not be verified against a file hash. `
			+ "Replace the local copy anyway?",
		);
		new Setting(this.contentEl)
			.addButton(button => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton(button => button.setButtonText("Replace with unverified copy").setDestructive().onClick(() => {
				this.accepted = true;
				this.close();
			}));
	}

	onClose(): void {
		this.resolve(this.accepted);
		this.contentEl.empty();
	}
}
