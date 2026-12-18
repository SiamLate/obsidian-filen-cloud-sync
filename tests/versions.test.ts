import { describe, expect, it, vi } from "vitest";
import type { App, TFile } from "obsidian";
import { DownloadIntegrityError } from "../src/filen/client";
import type { DownloadResult, FilenClient } from "../src/filen/client";
import { SyncLog } from "../src/sync/log";
import { emptyState, loadState, saveState } from "../src/sync/state";
import { VersionHistoryModal } from "../src/ui/versions";

const openConfirmation = vi.hoisted(() => vi.fn());
vi.mock("../src/ui/confirm", () => ({
	ConfirmModal: class {
		constructor(_app: App, _title: string, private message: string, private button: string, private confirm: () => void) {}
		open() { openConfirmation(this.message, this.button, this.confirm); }
	},
}));

function setup(hash?: string) {
	openConfirmation.mockClear();
	const file = { path: "note.md", name: "note.md", stat: { mtime: 1000, size: 2 } } as TFile;
	const data = Uint8Array.of(1, 2).buffer;
	const modifyBinary = vi.fn();
	const storage = new Map<string, unknown>();
	const app = {
		vault: { getFileByPath: () => file, modifyBinary },
		loadLocalStorage: (key: string) => storage.get(key),
		saveLocalStorage: (key: string, value: unknown) => storage.set(key, value),
	} as unknown as App;
	const downloadFile = vi.fn<() => Promise<DownloadResult>>();
	const log = new SyncLog(app);
	const modal = new VersionHistoryModal(app, file, [], "current", { downloadFile } as unknown as FilenClient, log);
	const version = {
		entry: { uuid: "older", timestamp: 1000, bucket: "b", region: "r", chunks: 1, metadata: "encrypted", rm: "", version: 1 },
		metadata: { name: file.name, size: 2, mime: "text/plain", key: "k", lastModified: 1000, hash },
		isCurrent: false,
	};
	const state = emptyState();
	state.files[file.path] = {
		localMtime: 1000, localSize: 2, remoteUuid: "current", remoteMtime: 1000, remoteSize: 2,
	};
	saveState(app, state);
	return { file, data, app, modal, version, log, downloadFile, modifyBinary, state };
}

describe("version restore download integrity", () => {
	it("preserves the destination and sync base on mismatch even with consent", async () => {
		const h = setup("expected");
		h.downloadFile.mockRejectedValue(new DownloadIntegrityError());
		await h.modal["restore"](h.version, true);
		expect(h.modifyBinary).not.toHaveBeenCalled();
		expect(loadState(h.app)).toEqual(h.state);
		expect(h.log.getEntries().map(e => e.message)).toContain("version restore failed for note.md: SHA-512 mismatch");
	});

	it("blocks a missing hash without consent and explains it in the confirmation", async () => {
		const h = setup();
		h.downloadFile.mockResolvedValue({ data: h.data, integrity: "missing-hash" });
		await h.modal["restore"](h.version);
		expect(h.modifyBinary).not.toHaveBeenCalled();
		h.downloadFile.mockClear();
		h.modal["confirmRestore"](h.version);
		expect(openConfirmation).toHaveBeenCalledWith(
			expect.stringMatching(/no SHA-512 hash.*Unsynced changes/), "Restore unverified version", expect.any(Function),
		);
		expect(h.downloadFile).not.toHaveBeenCalled();
		const confirm = openConfirmation.mock.calls[0]?.[2] as () => void;
		confirm();
		await vi.waitFor(() => expect(h.modifyBinary).toHaveBeenCalledWith(h.file, h.data, { mtime: expect.any(Number) }));
		expect(h.log.getEntries().at(-1)?.message).toContain("restored unverified version");
		expect(loadState(h.app)).toEqual(h.state);
	});

	it("restores a verified version without unverified consent", async () => {
		const h = setup("expected");
		h.downloadFile.mockResolvedValue({ data: h.data, integrity: "verified" });
		await h.modal["restore"](h.version);
		expect(h.modifyBinary).toHaveBeenCalledWith(h.file, h.data, { mtime: expect.any(Number) });
		expect(loadState(h.app)).toEqual(h.state);
	});

	it("does not misreport a successful restore when the log could not be persisted", async () => {
		const h = setup();
		const close = vi.spyOn(h.modal, "close");
		vi.spyOn(h.log, "persist").mockImplementation(() => { throw new Error("storage unavailable"); });
		h.downloadFile.mockResolvedValue({ data: h.data, integrity: "missing-hash" });
		await h.modal["restore"](h.version, true);
		expect(h.modifyBinary).toHaveBeenCalledTimes(1);
		expect(close).toHaveBeenCalledTimes(1);
		expect(h.log.getEntries().map(e => e.level)).toEqual(["warn"]);
	});

	it("logs a stale file refusal without downloading or modifying the file", async () => {
		const h = setup("expected");
		h.file.stat.mtime += 1000;
		await h.modal["restore"](h.version);
		expect(h.downloadFile).not.toHaveBeenCalled();
		expect(h.modifyBinary).not.toHaveBeenCalled();
		expect(h.log.getEntries().at(-1)?.message).toContain("note.md: file changed");
	});

	it("preserves an edit made while a verified version is downloading", async () => {
		const h = setup("expected");
		h.downloadFile.mockImplementation(async () => {
			h.file.stat.mtime += 1000;
			return { data: h.data, integrity: "verified" };
		});
		await h.modal["restore"](h.version);
		expect(h.modifyBinary).not.toHaveBeenCalled();
		expect(h.log.getEntries().at(-1)?.message).toContain("destination changed");
	});
});
