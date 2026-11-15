import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import realkbExtension from "../extensions/realkb/index.ts";
import { RealkbManageOverlay } from "../extensions/realkb/manage-ui.ts";
import { RealkbSearchOverlay } from "../extensions/realkb/search-ui.ts";
import { loadConfig, saveConfig } from "../src/config.ts";
import { importPdfsToKb, removeSourceFromKb, searchConnectedKbs } from "../src/engine.ts";
import { ImportJobManager } from "../src/import-jobs.ts";
import { SessionStateManager } from "../src/session-state.ts";
import {
	cleanupUnreferencedObjects,
	createKb,
	deleteKb,
	listKbs,
	listSourcesInKb,
	objectPdfPath,
	renameKb,
} from "../src/storage.ts";

function fakeVector(text: string, dim = 64): string {
	const out = new Float32Array(dim);
	const digest = createHash("sha256").update(text, "utf8").digest();
	let normSq = 0;
	for (let i = 0; i < dim; i++) {
		out[i] = ((digest[i % digest.length] ?? 0) / 255) - 0.5 || 0.1;
		normSq += out[i] * out[i];
	}
	const norm = Math.sqrt(normSq) || 1;
	const buf = Buffer.alloc(dim * 4);
	for (let i = 0; i < dim; i++) {
		buf.writeFloatLE(out[i] / norm, i * 4);
	}
	return buf.toString("base64");
}

function makeMockTheme() {
	return {
		fg: (_color: string, s: string) => s,
		bg: (_color: string, s: string) => s,
		bold: (s: string) => s,
	} as any;
}

function makeMockKb() {
	return {
		matches(data: string, id: string): boolean {
			if (id === "tui.select.up") return data === "\x1b[A";
			if (id === "tui.select.down") return data === "\x1b[B";
			if (id === "tui.select.confirm") return data === "\r" || data === "\n";
			if (id === "tui.select.cancel") return data === "\x1b";
			if (id === "tui.select.pageUp") return data === "\x1b[5~";
			if (id === "tui.select.pageDown") return data === "\x1b[6~";
			return false;
		},
	};
}

describe("KB/source deletion, renaming, and TUI manage + config overlays", () => {
	let tempRoot: string;
	let workDir: string;
	let server: Server;
	let baseUrl: string;

	beforeEach(async () => {
		tempRoot = mkdtempSync(join(tmpdir(), "realkb-test-tui-"));
		workDir = mkdtempSync(join(tmpdir(), "realkb-test-tui-work-"));
		process.env.REALKB_DIR = tempRoot;

		server = createServer(async (req, res) => {
			if (req.method !== "POST" || req.url !== "/v1/embeddings") {
				res.writeHead(404);
				res.end();
				return;
			}
			const chunks: Buffer[] = [];
			for await (const ch of req) chunks.push(ch as Buffer);
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
				input: string[];
				dimensions?: number;
			};
			const dim = body.dimensions ?? 64;
			const data = body.input.map((t, index) => ({
				index,
				embedding: fakeVector(t, dim),
			}));
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data }));
		});

		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const port = (server.address() as AddressInfo).port;
		baseUrl = `http://127.0.0.1:${port}/v1`;

		const cfg = loadConfig(tempRoot);
		cfg.embedding.endpoint = baseUrl;
		cfg.embedding.model = "test-embed";
		cfg.embedding.dimensions = 64;
		cfg.embedding.apiKey = "test-key";
		saveConfig(cfg, tempRoot);
	});

	afterEach(async () => {
		delete process.env.REALKB_DIR;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(tempRoot, { recursive: true, force: true });
		rmSync(workDir, { recursive: true, force: true });
	});

	it("renames KBs, removes sources from index+storage, deletes KBs without reusing IDs or auto-deleting objects", async () => {
		const kb1 = await createKb("Alpha", tempRoot);
		const f1 = join(workDir, "alpha.md");
		const f2 = join(workDir, "beta.md");
		writeFileSync(f1, "# Alpha\n\nDistributed consensus protocols use quorum intersection.");
		writeFileSync(f2, "# Beta\n\nRegister allocation uses interference graphs.");

		const batch = await importPdfsToKb({
			kbIdOrName: kb1.id,
			paths: [f1, f2],
			cwd: workDir,
			rootDir: tempRoot,
		});
		assert.equal(batch.ready.length, 2);
		const alphaHash = batch.ready[0].fullHash!;
		const betaHash = batch.ready[1].fullHash!;

		// Rename KB 001
		const renamed = await renameKb(kb1.id, "Alpha Renamed", tempRoot);
		assert.equal(renamed.id, "001");
		assert.equal(renamed.name, "Alpha Renamed");
		await assert.rejects(() => renameKb(kb1.id, "   ", tempRoot));

		// Remove one source: chunks disappear from search, other source stays, objects/ stays intact
		const removed = await removeSourceFromKb(kb1.id, alphaHash, tempRoot);
		assert.equal(removed.source.originalFilename, "alpha.md");
		assert.ok(removed.deletedChunks >= 1);
		assert.equal(listSourcesInKb(tempRoot, kb1.id).length, 1);
		assert.ok(existsSync(objectPdfPath(tempRoot, alphaHash)));

		const searchAfterRemove = await searchConnectedKbs({
			query: "quorum intersection",
			connectedKbIds: [kb1.id],
			rootDir: tempRoot,
		});
		assert.ok(!searchAfterRemove.hits.some((h) => h.fullHash === alphaHash));

		// Delete KB 001: next KB gets ID 002, objects/ still retained until explicit cleanup
		await deleteKb(kb1.id, tempRoot);
		assert.equal(listKbs(tempRoot).length, 0);
		assert.ok(existsSync(objectPdfPath(tempRoot, betaHash)));

		const kb2 = await createKb("Second", tempRoot);
		assert.equal(kb2.id, "002");

		const cleaned = await cleanupUnreferencedObjects(tempRoot);
		assert.equal(cleaned.deletedCount, 2);
		assert.ok(!existsSync(objectPdfPath(tempRoot, alphaHash)));
		assert.ok(!existsSync(objectPdfPath(tempRoot, betaHash)));
	});

	it("navigates RealkbManageOverlay tabs, connections, create/rename/import/remove/delete, and job logs", async () => {
		const kb1 = await createKb("Systems", tempRoot);
		const notePath = join(workDir, "notes.md");
		writeFileSync(notePath, "# Notes\n\nRaft leader election uses randomized timeouts.");

		await importPdfsToKb({
			kbIdOrName: kb1.id,
			paths: [notePath],
			cwd: workDir,
			rootDir: tempRoot,
		});

		const sessionState = new SessionStateManager();
		const mockPi = {
			sendMessage: () => {},
		} as unknown as ExtensionAPI;
		const jobManager = new ImportJobManager(mockPi);
		let persisted = 0;
		let refreshed = 0;
		let closed = false;

		const overlay = new RealkbManageOverlay({
			ctx: { cwd: workDir, hasUI: true, mode: "tui" } as any,
			rootDir: tempRoot,
			sessionState,
			jobManager,
			persistSessionState: () => {
				persisted++;
			},
			onRefreshStatus: () => {
				refreshed++;
			},
			tui: {
				terminal: { rows: 32, cols: 110 },
				requestRender: () => {},
			} as any,
			theme: makeMockTheme(),
			kb: makeMockKb(),
			done: () => {
				closed = true;
			},
		});

		// Render at both wide and narrow widths without overflow
		for (const w of [110, 62]) {
			const lines = overlay.render(w);
			assert.ok(lines.length >= 10);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= w, `Line exceeded width ${w}: ${visibleWidth(line)}`);
			}
		}

		// Space toggles connection on KB 001
		overlay.handleInput(" ");
		assert.deepEqual(sessionState.getConnectedKbs(), ["001"]);
		assert.equal(persisted, 1);
		assert.equal(refreshed, 1);

		// Create new KB via 'n' + inline input
		overlay.handleInput("n");
		overlay.focused = true;
		for (const ch of "Compilers") overlay.handleInput(ch);
		overlay.handleInput("\r");
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(listKbs(tempRoot).length, 2);
		assert.ok(sessionState.isConnected("002"));

		// Rename KB 002 via 'e'
		overlay.handleInput("e");
		for (let i = 0; i < 12; i++) overlay.handleInput("\x7f"); // backspace "Compilers"
		for (const ch of "Compiler Lab") overlay.handleInput(ch);
		overlay.handleInput("\r");
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(listKbs(tempRoot).find((k) => k.id === "002")?.name, "Compiler Lab");

		// Import a file into KB 002 via 'i' -> starts background job
		const extraPath = join(workDir, "ssa.txt");
		writeFileSync(extraPath, "Static single assignment form gives every variable one definition.");
		overlay.handleInput("i");
		for (const ch of extraPath) overlay.handleInput(ch);
		overlay.handleInput("\r");

		// Wait for job imp-1 to finish
		for (let i = 0; i < 50 && jobManager.runningJobs().length > 0; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.equal(jobManager.list().length, 1);
		assert.equal(jobManager.list()[0].status, "completed");
		assert.ok(jobManager.list()[0].logs.length >= 2);
		assert.equal(listSourcesInKb(tempRoot, "002").length, 1);

		// Switch to [2] Jobs tab, render logs, and clear finished jobs with 'x'
		overlay.handleInput("\t");
		const jobLines = overlay.render(100);
		assert.ok(jobLines.some((l) => l.includes("imp-1")));
		overlay.handleInput("x");
		assert.equal(jobManager.list().length, 0);

		// Switch back to [1] KBs, drill into sources, remove source from 002 (auto-returns focus to kbs pane)
		overlay.handleInput("1");
		overlay.handleInput("\r"); // focus sources pane
		overlay.handleInput("d"); // remove source confirm
		overlay.handleInput("y");
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(listSourcesInKb(tempRoot, "002").length, 0);

		// Delete KB 002 from kbs pane
		overlay.handleInput("d");
		overlay.handleInput("y");
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(listKbs(tempRoot).map((k) => k.id).join(","), "001");

		// Verify Enter in sources pane opens SourceContentViewer, and Esc returns to sources
		overlay.handleInput("\r"); // enter sources pane of 001
		overlay.handleInput("\r"); // open SourceContentViewer for notes.md
		const viewerLines = overlay.render(96);
		assert.ok(viewerLines.some((l) => l.includes("Raft leader election uses randomized timeouts.")));
		for (const line of viewerLines) {
			assert.ok(visibleWidth(line) <= 96);
		}
		overlay.handleInput("\x1b"); // Esc closes viewer back to sources pane
		assert.equal(closed, false);

		// Verify manual search bar inside KB 001 via '/'
		overlay.handleInput("/");
		for (const ch of "randomized timeouts") overlay.handleInput(ch);
		overlay.handleInput("\r");
		for (let i = 0; i < 40; i++) {
			await new Promise((r) => setTimeout(r, 20));
			if (overlay.render(100).some((l) => l.includes("hit(s)"))) break;
		}
		const searchLines = overlay.render(100);
		assert.ok(searchLines.some((l) => l.includes("notes.md")));
		assert.ok(searchLines.some((l) => l.includes("hit(s)")));

		// Pressing Enter on a search hit opens SourceContentViewer
		overlay.handleInput("\r");
		const hitViewerLines = overlay.render(100);
		assert.ok(hitViewerLines.some((l) => l.includes("Raft leader election")));
		overlay.handleInput("\x1b"); // exit viewer
		overlay.handleInput("\x1b"); // clear search back to sources pane
		overlay.handleInput("\x1b"); // Esc returns to kbs pane
		assert.equal(closed, false);

		// Close overlay with Esc in kbs pane
		overlay.handleInput("\x1b");
		assert.equal(closed, true);
	});

	it("runs RealkbSearchOverlay query, scope switching, preview, and full source viewer", async () => {
		const kb1 = await createKb("Distributed", tempRoot);
		const kb2 = await createKb("Compilers", tempRoot);
		const p1 = join(workDir, "raft.md");
		const p2 = join(workDir, "ssa.md");
		writeFileSync(p1, "# Raft\n\nRaft consensus guarantees leader completeness across terms.");
		writeFileSync(p2, "# SSA\n\nDominance frontiers govern phi node placement in SSA form.");

		await importPdfsToKb({ kbIdOrName: kb1.id, paths: [p1], cwd: workDir, rootDir: tempRoot });
		await importPdfsToKb({ kbIdOrName: kb2.id, paths: [p2], cwd: workDir, rootDir: tempRoot });

		const sessionState = new SessionStateManager();
		sessionState.connect([kb1.id]); // Only KB 001 connected initially
		let closed = false;

		const overlay = new RealkbSearchOverlay({
			rootDir: tempRoot,
			sessionState,
			persistSessionState: () => {},
			onRefreshStatus: () => {},
			tui: { terminal: { rows: 32, cols: 110 }, requestRender: () => {} } as any,
			theme: makeMockTheme(),
			kb: makeMockKb(),
			done: () => {
				closed = true;
			},
			initialQuery: "leader completeness",
		});

		for (let i = 0; i < 40; i++) {
			await new Promise((r) => setTimeout(r, 20));
			if (overlay.render(100).some((l) => l.includes("1 hit(s)"))) break;
		}
		for (const w of [110, 64]) {
			const lines = overlay.render(w);
			assert.ok(lines.some((l) => l.includes("raft.md")));
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= w, `Search line exceeded width ${w}: ${visibleWidth(line)}`);
			}
		}

		// Enter opens SourceContentViewer at matched page
		overlay.handleInput("\r");
		const viewLines = overlay.render(100);
		assert.ok(viewLines.some((l) => l.includes("leader completeness across terms")));
		overlay.handleInput("\x1b"); // back to search results
		assert.equal(closed, false);

		// Cycle scope ('k') from Connected -> All KBs, then search for SSA in KB 002
		overlay.handleInput("k");
		overlay.handleInput("/");
		overlay.focused = true;
		for (let i = 0; i < 25; i++) overlay.handleInput("\x7f");
		for (const ch of "phi node placement") overlay.handleInput(ch);
		overlay.handleInput("\r");
		for (let i = 0; i < 40; i++) {
			await new Promise((r) => setTimeout(r, 20));
			if (overlay.render(100).some((l) => l.includes("ssa.md"))) break;
		}
		assert.ok(overlay.render(100).some((l) => l.includes("ssa.md")));

		// Pressing 'c' toggles session connection for the selected hit's KB (002)
		overlay.handleInput("c");
		assert.ok(sessionState.isConnected("002"));

		// Esc closes overlay
		overlay.handleInput("\x1b");
		assert.equal(closed, true);
	});

	it("wires /realkb manage, /realkb search, /realkb config, and /realkb settings commands cleanly", async () => {
		const commands = new Map<string, any>();
		const mockPi: any = {
			registerTool: () => {},
			registerCommand: (name: string, def: any) => commands.set(name, def),
			registerMarkdownTransformer: () => {},
			registerMessageRenderer: () => {},
			on: () => {},
			appendEntry: () => {},
			sendMessage: () => {},
		};
		realkbExtension(mockPi);

		const customCalls: Array<{ overlay?: boolean }> = [];
		const notifications: string[] = [];
		const mockCtx: any = {
			cwd: workDir,
			hasUI: true,
			mode: "tui",
			sessionManager: {
				getSessionId: () => "sess-tui-1",
				getBranch: () => [],
			},
			ui: {
				notify: (m: string) => notifications.push(m),
				setWidget: () => {},
				setStatus: () => {},
				custom: async (factory: any, opts?: any) => {
					customCalls.push({ overlay: opts?.overlay });
					let resolved = false;
					const comp = factory(
						{ terminal: { rows: 30, cols: 100 }, requestRender: () => {} },
						makeMockTheme(),
						makeMockKb(),
						() => {
							resolved = true;
						},
					);
					const rendered = comp.render(96);
					assert.ok(rendered.length > 0);
					// Close immediately via Esc
					comp.handleInput("\x1b");
					assert.equal(resolved, true);
					return undefined;
				},
			},
		};

		const cmd = commands.get("realkb");
		assert.ok(cmd);

		// Bare /realkb still runs list (not manage)
		await cmd.handler("", mockCtx);
		assert.equal(customCalls.length, 0);
		assert.match(notifications[0], /no knowledge bases exist yet/);

		// /realkb manage opens the manage overlay
		await cmd.handler("manage", mockCtx);
		assert.equal(customCalls.length, 1);
		assert.equal(customCalls[0].overlay, true);

		// /realkb config and /realkb settings open the SettingsList overlay
		await cmd.handler("config", mockCtx);
		assert.equal(customCalls.length, 2);
		assert.equal(customCalls[1].overlay, true);

		await cmd.handler("settings", mockCtx);
		assert.equal(customCalls.length, 3);
		assert.equal(customCalls[2].overlay, true);

		// /realkb search opens the search overlay
		await cmd.handler("search", mockCtx);
		assert.equal(customCalls.length, 4);
		assert.equal(customCalls[3].overlay, true);

		// CLI config shortcuts still work
		await cmd.handler("config batch-size 8", mockCtx);
		await cmd.handler("config timeout-ms 12000", mockCtx);
		const cfg = loadConfig(tempRoot);
		assert.equal(cfg.embedding.batchSize, 8);
		assert.equal(cfg.embedding.timeoutMs, 12000);
	});
});
