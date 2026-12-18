import { describe, expect, it, vi } from "vitest";
import { emptyState, loadState, remoteTreeToCache, saveState } from "../src/sync/state";
import { scanRemote } from "../src/sync/remoteScan";
import type { SyncRunResult } from "../src/sync/engine";
import { makeEngine, ROOT, T0 } from "./harness";

const directions = ["twoWay", "push", "pull"] as const;
const targetFile = "old/deep/note.md";
const folderOps = (result: SyncRunResult) => (result.plan?.ops ?? [])
	.filter(op => op.kind === "trashLocalDir" || op.kind === "trashRemoteDir")
	.map(op => op.path);

function anchor(h: ReturnType<typeof makeEngine>) {
	h.vault.addFile("keep.md", "keep", T0);
	h.seedRemote("keep.md", "keep", T0);
}

function makeRecord(remoteUuid = "old-uuid", size = 4) {
	return { localMtime: T0, localSize: size, remoteUuid, remoteMtime: T0, remoteSize: size };
}

async function folderFixture(side: "local" | "remote") {
	const h = makeEngine();
	anchor(h);
	const state = emptyState(ROOT);
	if (side === "local") {
		await h.vault.adapter.mkdir("old");
		await h.vault.adapter.mkdir("old/deep");
		h.vault.addFile(targetFile, "note", T0);
	} else {
		h.seedRemote(targetFile, "note", T0);
	}
	state.files[targetFile] = makeRecord(h.remoteFiles.get(targetFile)?.uuid);
	saveState(h.app, state);
	return h;
}

const targetDirections = [["local", "pull"], ["remote", "push"]] as const;

describe("symmetric path exclusions", () => {
	it.each(directions)("protects local-only, remote-only and base-only paths in %s", async direction => {
		const h = makeEngine();
		anchor(h);
		h.settings.ignorePatterns = "*.skip";
		h.settings.ignoredFolders = ["ignored"];
		h.vault.addFile(".filenignore", "from-file/*", T0);
		const paths = (side: string) => [
			`${side}.skip`, `ignored/${side}.md`, `from-file/${side}.md`, `.hidden/${side}.md`,
		];
		for (const path of paths("local")) h.vault.addFile(path, "data", T0);
		await h.vault.adapter.mkdir("ignored/local");
		await h.vault.adapter.mkdir("local.skipped-folder.skip");
		for (const path of paths("remote")) h.seedRemote(path, "data", T0);
		h.seedRemoteFolder("ignored/remote");
		h.seedRemoteFolder("remote.skipped-folder.skip");
		const state = emptyState(ROOT);
		for (const path of [...paths("local"), ...paths("remote"), ...paths("absent")]) {
			state.files[path] = makeRecord(h.remoteFiles.get(path)?.uuid);
		}
		saveState(h.app, state);
		await h.engine.run({ direction });
		expect(h.mutations).toEqual([]);
		for (const path of paths("local")) expect(h.vault.textOf(path)).toBe("data");
		for (const path of paths("remote")) expect(h.remoteFiles.has(path)).toBe(true);
		for (const [path, record] of Object.entries(state.files)) {
			expect(loadState(h.app).files[path]).toEqual(record);
		}
	});

	it.each(directions)("reconciles an excluded update using the retained base after unignoring in %s", async direction => {
		const h = makeEngine();
		anchor(h);
		const path = "note.skip";
		h.vault.addFile(path, "base", T0);
		h.seedRemote(path, "base", T0);
		const state = emptyState(ROOT);
		const base = makeRecord(h.remoteFiles.get(path)?.uuid);
		state.files[path] = base;
		saveState(h.app, state);
		const push = direction === "push";
		if (push) h.vault.addFile(path, "edited", T0 + 5000);
		else h.seedRemote(path, "edited", T0 + 5000);
		h.settings.ignorePatterns = "*.skip";
		await h.engine.run({ direction });
		expect(loadState(h.app).files[path]).toEqual(base);
		h.settings.ignorePatterns = "";
		const result = await h.engine.run({ direction });
		expect(result.plan?.conflicts).toEqual([]);
		expect(result.plan?.ops.some(op => op.path === path && op.kind === (push ? "upload" : "download"))).toBe(true);
		expect(h.vault.textOf(path)).toBe("edited");
		expect(new TextDecoder().decode(h.remoteFiles.get(path)?.data)).toBe("edited");
	});

	it("keeps explicitly allowlisted config content in scope under a structural folder", async () => {
		const h = makeEngine();
		anchor(h);
		h.settings.syncConfigDir = true;
		h.settings.configSyncAllowlist = ["nested/note.json"];
		await h.vault.adapter.mkdir(".obsidian");
		await h.vault.adapter.mkdir(".obsidian/nested");
		h.vault.addFile(".obsidian/nested/note.json", "{}", T0);
		const result = await h.engine.run({ direction: "push" });
		expect(result.opFailures).toBe(0);
		expect(h.remoteFiles.has(".obsidian/nested/note.json")).toBe(true);
	});

	it("stops safely when .filenignore cannot be read", async () => {
		const h = makeEngine();
		anchor(h);
		h.vault.addFile(".filenignore", "keep.md", T0);
		vi.spyOn(h.vault.adapter, "read").mockRejectedValue(new Error("unreadable"));
		const result = await h.engine.run({ manual: true, direction: "pull" });
		expect(result.status).toBe("error");
		expect(result.message).toMatch(/\.filenignore.*unreadable/);
		expect(h.mutations).toEqual([]);
	});
});

describe("conservative folder pruning", () => {
	it.each(targetDirections)("includes eligible %s folders in a preview, with one file counted once", async (side, direction) => {
		const h = await folderFixture(side);
		h.settings.massChangeAbortPercent = 50;
		const dry = await h.engine.run({ dryRun: true, direction });
		expect(dry.status).toBe("dry-run");
		expect(folderOps(dry)).toEqual(["old/deep", "old"]);
		expect(dry.guardWouldAbort).toBe(false); // one of two files at a 50% threshold
		expect(h.mutations).toEqual([]);
		h.settings.massChangeAbortPercent = 49;
		const guarded = await h.engine.run({ dryRun: true, direction });
		expect(guarded.guardWouldAbort).toBe(true);
		expect(folderOps(guarded)).toEqual(["old/deep", "old"]);
		h.settings.massChangeAbortPercent = 50;
		const real = await h.engine.run({ direction });
		expect(real.opFailures).toBe(0);
		if (side === "remote") {
			expect(h.mutations.filter(operation => operation === "dirTrash")).toHaveLength(2);
		} else {
			expect(await h.vault.adapter.stat("old")).toBeNull();
		}
	});

	it.each(targetDirections)("protects a %s parent with an excluded nested folder and file", async (side, direction) => {
		const h = await folderFixture(side);
		h.settings.ignoredFolders = ["old/deep/hidden"];
		if (side === "remote") h.seedRemote("old/deep/hidden/save.md", "save", T0);
		else {
			await h.vault.adapter.mkdir("old/deep/hidden");
			h.vault.addFile("old/deep/hidden/save.md", "save", T0);
		}
		const run = await h.engine.run({ direction });
		expect(folderOps(run)).toEqual([]);
		if (side === "remote") expect(h.remoteFiles.has("old/deep/hidden/save.md")).toBe(true);
		else expect(h.vault.textOf("old/deep/hidden/save.md")).toBe("save");
	});

	it.each(targetDirections)("rechecks %s children and skips folder trash if child trash failed", async (side, direction) => {
		const h = await folderFixture(side);
		const trashDir = vi.spyOn(h.client, "dirTrash");
		const trashLocal = vi.spyOn(h.vault.adapter, "trashLocal");
		if (side === "remote") vi.spyOn(h.client, "fileTrash").mockRejectedValue(new Error("child removal failed"));
		else vi.spyOn(h.app.fileManager, "trashFile").mockRejectedValue(new Error("child removal failed"));
		const run = await h.engine.run({ direction });
		expect(run.opFailures).toBeGreaterThan(0);
		expect(folderOps(run)).toEqual(["old/deep", "old"]);
		expect(trashDir).not.toHaveBeenCalled();
		expect(trashLocal).not.toHaveBeenCalled();
		if (side === "remote") expect(h.remoteFiles.has(targetFile)).toBe(true);
		else expect(h.vault.textOf(targetFile)).toBe("note");
	});

	it.each(targetDirections)("preserves a %s folder if a new protected file appears before trash", async (side, direction) => {
		const h = await folderFixture(side);
		h.settings.ignorePatterns = "*.keep";
		const protectedPath = "old/deep/late.keep";
		if (side === "remote") {
			const trash = h.client.fileTrash.bind(h.client);
			vi.spyOn(h.client, "fileTrash").mockImplementation(async uuid => {
				await trash(uuid);
				h.seedRemote(protectedPath, "save", T0);
			});
		} else {
			const trash = h.app.fileManager.trashFile.bind(h.app.fileManager);
			vi.spyOn(h.app.fileManager, "trashFile").mockImplementation(async file => {
				await trash(file);
				h.vault.addFile(protectedPath, "save", T0);
			});
		}
		const run = await h.engine.run({ direction });
		expect(run.opFailures).toBeGreaterThan(0);
		if (side === "remote") expect(h.remoteFiles.has(protectedPath)).toBe(true);
		else expect(h.vault.textOf(protectedPath)).toBe("save");
	});

	it("does not preview local pruning while using a cached remote inventory", async () => {
		const h = await folderFixture("local");
		h.settings.fastRemotePolling = true;
		const state = loadState(h.app);
		const { tree } = await scanRemote(h.client, ROOT, "test-device");
		state.remoteTreeCache = remoteTreeToCache(tree, Date.now(), 0);
		saveState(h.app, state);
		const fetch = vi.spyOn(h.client, "dirTree");
		const result = await h.engine.run({ dryRun: true, direction: "pull" });
		expect(result.status).toBe("dry-run");
		expect(fetch).not.toHaveBeenCalled();
		expect(folderOps(result)).toEqual([]);
		expect(result.plan?.ops.some(op => op.kind === "trashLocal" && op.path === targetFile)).toBe(true);
	});

	it("does not preview local ancestor pruning if a child listing is unavailable", async () => {
		const h = await folderFixture("local");
		const list = h.vault.adapter.list;
		vi.spyOn(h.vault.adapter, "list").mockImplementation(async path => {
			if (path === "old/deep") throw new Error("listing unavailable");
			return list(path);
		});
		const run = await h.engine.run({ direction: "pull", dryRun: true });
		expect(run.status).toBe("dry-run");
		expect(folderOps(run)).toEqual([]);
	});

	it("keeps local files, folders and base when a remote entry has an unknown parent", async () => {
		const h = await folderFixture("local");
		const dirTree = h.client.dirTree.bind(h.client);
		vi.spyOn(h.client, "dirTree").mockImplementation(async (root, deviceId) => {
			const tree = await dirTree(root, deviceId);
			tree.files.push(["orphan", "b", "r", 1, "unresolved-parent", "metadata", 2, 0]);
			return tree;
		});
		const decrypt = h.client.decryptFileMetadata.bind(h.client);
		vi.spyOn(h.client, "decryptFileMetadata").mockImplementation(async enc => enc === "metadata"
			? { name: "orphan.md", key: "k", mime: "text/plain", size: 4, lastModified: T0 }
			: decrypt(enc));
		const dry = await h.engine.run({ dryRun: true, direction: "pull" });
		expect(dry.status).toBe("dry-run");
		expect(folderOps(dry)).toEqual([]);
		expect(dry.plan?.ops.some(op => op.kind === "trashLocal" && op.path === targetFile)).toBe(false);
		const before = loadState(h.app).files[targetFile];
		await h.engine.run({ direction: "pull" });
		expect(h.vault.textOf(targetFile)).toBe("note");
		expect(loadState(h.app).files[targetFile]).toEqual(before);
	});

	it("does not preview pruning when the local adapter finds an unindexed child", async () => {
		const h = await folderFixture("local");
		const unknown = "old/deep/unindexed.md";
		h.vault.addFile(unknown, "save", T0);
		const files = h.vault.getFiles.bind(h.vault);
		vi.spyOn(h.vault, "getFiles").mockImplementation(() => files().filter(file => file.path !== unknown));
		const dry = await h.engine.run({ direction: "pull", dryRun: true });
		expect(folderOps(dry)).toEqual([]);
		expect(dry.plan?.ops.some(op => op.kind === "trashLocal" && op.path === targetFile)).toBe(true);
		await h.engine.run({ direction: "pull" });
		expect(h.vault.textOf(unknown)).toBe("save");
	});

	it("does not trash a remote folder when a fresh check cannot confirm its root", async () => {
		const h = await folderFixture("remote");
		const dirTree = h.client.dirTree.bind(h.client);
		vi.spyOn(h.client, "dirTree").mockImplementation(async (root, deviceId) =>
			root === ROOT ? dirTree(root, deviceId) : { files: [], folders: [] });
		const trash = vi.spyOn(h.client, "dirTrash");
		const run = await h.engine.run({ direction: "push" });
		expect(run.opFailures).toBeGreaterThan(0);
		expect(trash).not.toHaveBeenCalled();
	});
});
