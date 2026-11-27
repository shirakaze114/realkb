import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import realkbExtension from "../extensions/realkb/index.ts";
import { embeddingFingerprint, loadConfig, saveConfig, type SummaryConfig } from "../src/config.ts";
import { KbSearchIndex } from "../src/db.ts";
import { sha256Text } from "../src/embedder.ts";
import { backfillKbSummaries, getSourceInfo, importPdfsToKb, readFromKb, rebuildKbVectors, removeSourceFromKb, searchConnectedKbs } from "../src/engine.ts";
import { createKb, kbIndexDbPath, loadSourceMeta, loadSourcePages, objectPdfPath } from "../src/storage.ts";
import { sampleSummaryInput, summaryEmbeddingKey, type SummarizeDocument } from "../src/summary.ts";
import { buildTestPdf } from "./helpers/pdf-builder.ts";

const TEST_SUMMARY_MODEL = { mode: "model", provider: "example", model: "test-chat" } satisfies SummaryConfig;

function deterministicVector(text: string, dim: number): Float32Array {
	const out = new Float32Array(dim);
	const lower = text.toLowerCase();
	// Assign strong semantic axes for test concepts so vector search ranks related passages first
	if (lower.includes("raft") || lower.includes("consensus") || lower.includes("quorum") || lower.includes("leader")) {
		out[0] += 5;
	}
	if (lower.includes("compiler") || lower.includes("register") || lower.includes("ssa") || lower.includes("optimiz")) {
		out[1] += 5;
	}
	if (lower.includes("quantum") || lower.includes("qubit") || lower.includes("entangle")) {
		out[2] += 5;
	}
	const digest = createHash("sha256").update(lower, "utf8").digest();
	for (let i = 0; i < dim; i++) {
		out[i] += ((digest[i % digest.length] ?? 0) / 255 - 0.5) * 0.2;
	}
	let normSq = 0;
	for (let i = 0; i < dim; i++) normSq += out[i] * out[i];
	const norm = Math.sqrt(normSq) || 1;
	for (let i = 0; i < dim; i++) out[i] /= norm;
	return out;
}

function float32ToBase64(vec: Float32Array): string {
	const buf = Buffer.alloc(vec.length * 4);
	for (let i = 0; i < vec.length; i++) {
		buf.writeFloatLE(vec[i], i * 4);
	}
	return buf.toString("base64");
}

it("keeps the abstract contiguous within a bounded, document-wide sample", () => {
	const chunks = Array.from({ length: 90 }, (_, i) => ({ text: `section ${i}\n${"Body text. ".repeat(300)}` }));
	const abstract = `Abstract\n\n${"Background and method. ".repeat(130)}Final observation from the abstract.`;
	chunks[4] = { text: `${"Title page text. ".repeat(70)}\n\n${abstract}` };
	const excerpts = sampleSummaryInput(chunks, 16_000);
	assert.ok(excerpts.startsWith(abstract));
	assert.match(excerpts, /section 89/);
	assert.ok(excerpts.length <= 16_000);

	assert.equal(sampleSummaryInput([{ text: "First paragraph" }, { text: "Last paragraph" }], 100), "First paragraph\n\nLast paragraph");
	assert.equal(sampleSummaryInput([{ text: "First paragraph" }], 1), "F");
});

describe("import pipeline, hybrid search, read, source_info, and Pi extension", () => {
	let tempRoot: string;
	let pdfDir: string;
	let server: Server;
	let baseUrl: string;
	let serverFailMode: "none" | "http500" | "inputTooLongAbove250Chars" = "none";
	let embedCallCount = 0;
	let embeddingRequests: string[];
	let disableOldEndpoint: boolean;
	let failAtCall: number;
	const DIMS = 64;

	beforeEach(async () => {
		tempRoot = mkdtempSync(join(tmpdir(), "realkb-test-engine-"));
		pdfDir = mkdtempSync(join(tmpdir(), "realkb-test-pdfs-"));
		process.env.REALKB_DIR = tempRoot;
		serverFailMode = "none";
		embedCallCount = 0;
		embeddingRequests = [];
		disableOldEndpoint = false;
		failAtCall = Infinity;

		server = createServer(async (req, res) => {
			if (req.method !== "POST" || (req.url !== "/v1/embeddings" && req.url !== "/replacement/v1/embeddings")) {
				res.writeHead(404);
				res.end("Not found");
				return;
			}
			const chunks: Buffer[] = [];
			for await (const ch of req) chunks.push(ch as Buffer);
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
				input: string[];
				dimensions?: number;
				encoding_format?: string;
			};

			embedCallCount++;
			embeddingRequests.push(req.url);

			if (serverFailMode === "http500" || embedCallCount >= failAtCall || (disableOldEndpoint && req.url === "/v1/embeddings")) {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "Simulated upstream failure" } }));
				return;
			}

			if (
				serverFailMode === "inputTooLongAbove250Chars" &&
				body.input.some((t) => t.length > 250)
			) {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						error: { message: "maximum context length exceeded: input is too long" },
					}),
				);
				return;
			}

			const dim = body.dimensions ?? DIMS;
			const data = body.input.map((text, index) => {
				const vec = deterministicVector(text, dim);
				return {
					index,
					embedding: body.encoding_format === "base64" ? float32ToBase64(vec) : Array.from(vec),
				};
			});

			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data, usage: { prompt_tokens: 10, total_tokens: 10 } }));
		});

		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const port = (server.address() as AddressInfo).port;
		baseUrl = `http://127.0.0.1:${port}/v1`;

		const cfg = loadConfig(tempRoot);
		cfg.embedding.endpoint = baseUrl;
		cfg.embedding.model = "test-embedding-model";
		cfg.embedding.dimensions = DIMS;
		cfg.embedding.apiKey = "test-key";
		saveConfig(cfg, tempRoot);
	});

	afterEach(async () => {
		delete process.env.REALKB_DIR;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(tempRoot, { recursive: true, force: true });
		rmSync(pdfDir, { recursive: true, force: true });
	});

	it("imports PDFs, deduplicates identical imports, retries failed imports reusing extraction, and runs hybrid search + read", async () => {
		const kb = await createKb("Systems Library", tempRoot);

		const raftPdfPath = join(pdfDir, "raft-paper.pdf");
		writeFileSync(
			raftPdfPath,
			buildTestPdf([
				[
					"1 Raft Consensus Overview",
					"Raft is a consensus algorithm for managing a replicated log across cluster servers.",
					"Leader election ensures a single leader coordinates log replication.",
				],
				[
					"2 Safety and Quorum Rules",
					"A leader commits a log entry only after a majority quorum of followers has replicated it.",
					"Figure 1: Quorum intersection guarantees safety across terms.",
				],
			]),
		);

		const scannedEmptyPdfPath = join(pdfDir, "scanned-empty.pdf");
		writeFileSync(scannedEmptyPdfPath, buildTestPdf([[], []]));

		// 1. Test failure during embedding preserves extracted pages.json and marks status='failed'
		serverFailMode = "http500";
		const failedBatch = await importPdfsToKb({
			kbIdOrName: kb.id,
			paths: [raftPdfPath],
			cwd: pdfDir,
			rootDir: tempRoot,
		});
		assert.equal(failedBatch.ready.length, 0);
		assert.equal(failedBatch.failed.length, 1);
		assert.equal(failedBatch.failed[0].failingStep, "embed");
		const failedHash = failedBatch.failed[0].fullHash!;
		assert.equal(loadSourceMeta(tempRoot, kb.id, failedHash)?.status, "failed");
		assert.ok(loadSourcePages(tempRoot, kb.id, failedHash), "Expected pages.json to be preserved on embed failure");

		// 2. Restore embedding server (with input-length split fallback active) and retry batch with both raft + scanned-empty
		serverFailMode = "inputTooLongAbove250Chars";
		const retryBatch = await importPdfsToKb({
			kbIdOrName: kb.id,
			paths: [raftPdfPath, scannedEmptyPdfPath],
			cwd: pdfDir,
			rootDir: tempRoot,
		});
		assert.equal(retryBatch.ready.length, 1);
		assert.equal(retryBatch.ready[0].reusedExtraction, true);
		assert.equal(retryBatch.ready[0].figureCount, 1);
		assert.equal(retryBatch.failed.length, 1);
		assert.equal(retryBatch.failed[0].filename, "scanned-empty.pdf");
		assert.equal(retryBatch.failed[0].failingStep, "extract");

		// 3. Re-importing already ready PDF skips duplicate
		serverFailMode = "none";
		const callsBeforeDup = embedCallCount;
		const dupBatch = await importPdfsToKb({
			kbIdOrName: kb.id,
			paths: [raftPdfPath],
			cwd: pdfDir,
			rootDir: tempRoot,
		});
		assert.equal(dupBatch.alreadyImported.length, 1);
		assert.equal(dupBatch.ready.length, 0);
		assert.equal(embedCallCount, callsBeforeDup);

		// 4. Searching without connected KBs throws access boundary error
		await assert.rejects(
			() =>
				searchConnectedKbs({
					query: "majority quorum replication",
					connectedKbIds: [],
					rootDir: tempRoot,
				}),
			/No knowledge bases are connected/,
		);

		// 5. Hybrid vector + FTS5 search on connected KB returns passage and exact page citation
		const searchRes = await searchConnectedKbs({
			query: "majority quorum log entry",
			connectedKbIds: [kb.id],
			rootDir: tempRoot,
		});
		assert.equal(searchRes.degradedToKeywordOnly, false);
		assert.ok(searchRes.hits.length >= 1);
		const topHit = searchRes.hits[0];
		assert.equal(topHit.kbId, "001");
		assert.match(topHit.text, /majority quorum/);
		assert.ok(topHit.citations.some((c) => c.endsWith("p2]")));

		// 6. Degrade gracefully to keyword-only search when embedding API fails or fingerprint changes
		serverFailMode = "http500";
		const degradedSearch = await searchConnectedKbs({
			query: "majority quorum",
			connectedKbIds: [kb.id],
			rootDir: tempRoot,
		});
		assert.equal(degradedSearch.degradedToKeywordOnly, true);
		assert.ok(degradedSearch.warnings.length > 0);
		assert.ok(degradedSearch.hits.length >= 1);

		// 7. Read chunks and pages via realkb_read engine function
		const chunkRead = readFromKb({
			ref: topHit.documentCitation,
			connectedKbIds: [kb.id],
			chunk: 0,
			neighbors: 1,
			rootDir: tempRoot,
		});
		assert.equal(chunkRead.mode, "chunks");
		assert.ok(chunkRead.passages.length >= 1);

		const pageRead = readFromKb({
			ref: `${kb.id}_${topHit.shortHash}p2`,
			connectedKbIds: [kb.id],
			rootDir: tempRoot,
		});
		assert.equal(pageRead.mode, "pages");
		assert.equal(pageRead.passages[0].pageStart, 2);
		assert.match(pageRead.passages[0].text, /\[FIG p2-1\] Figure 1:/);

		// 8. Resolve source info even when KB is disconnected
		const info = getSourceInfo(`001:${topHit.shortHash}p2`, tempRoot);
		assert.equal(info.kb.id, "001");
		assert.equal(info.requestedPage, 2);
		assert.equal(info.source.originalFilename, "raft-paper.pdf");
	});

	it("routes via keyword and vector summaries but still returns original text for details omitted from summaries", async () => {
		const kb = await createKb("Summaries", tempRoot);
		const featured = join(pdfDir, "featured.txt");
		const detail = join(pdfDir, "detail.txt");
		writeFileSync(featured, "Raft elections select a leader, and a catalyst accelerates the related testing procedure. Technical appendix: the case is named obsidian.\n");
		writeFileSync(detail, "The protocol defines the physical testing equipment and documents sample preparation. Use a catalyst named moonstone when the container is cold.\n");
		const config = loadConfig(tempRoot);
		config.summary = TEST_SUMMARY_MODEL;
		const batch = await importPdfsToKb({
			kbIdOrName: kb.id, paths: [featured, detail], cwd: pdfDir, rootDir: tempRoot, config,
			summarize: async ({ filename }) => filename === "featured.txt"
				? "Raft elections select a leader, and a catalyst accelerates the related testing procedure."
				: "This protocol describes physical testing equipment and sample preparation.",
		});
		assert.equal(batch.ready.length, 2);
		const featuredHash = batch.ready.find((item) => item.filename === "featured.txt")!.fullHash!;
		const idx = new KbSearchIndex(kbIndexDbPath(tempRoot, kb.id));
		try {
			const summaries = idx.listIndexedDocuments();
			assert.equal(summaries.length, 2);
			assert.match(summaries.find((s) => s.fullHash === featuredHash)!.text, /Raft elections/);
			assert.deepEqual(idx.searchSummaries({ queryText: "catalyst", limit: 8 }).map((hit) => hit.fullHash), [featuredHash]);
			assert.deepEqual(idx.searchSummaries({ queryText: "consensus", limit: 8 }), []);
			assert.equal(idx.searchSummaries({
				queryText: "consensus", queryVec: deterministicVector("consensus", DIMS),
				fingerprint: embeddingFingerprint(loadConfig(tempRoot)), limit: 8,
			})[0]?.fullHash, featuredHash);
		} finally {
			idx.close();
		}
		const offline = structuredClone(config);
		offline.embedding.endpoint = "";
		const search = (query: string) => searchConnectedKbs({ query, connectedKbIds: [kb.id], config: offline, rootDir: tempRoot });
		const broad = await search("catalyst");
		assert.equal(broad.hits[0]?.filename, "featured.txt");
		assert.ok(broad.hits.some((hit) => hit.filename === "detail.txt"));
		const specific = await search("moonstone");
		assert.equal(specific.hits[0]?.filename, "detail.txt");
		assert.match(specific.hits[0].text, /moonstone/);
		assert.ok(specific.hits[0].citations.some((c) => c.endsWith("p1]")));
		offline.summary = { mode: "off" };
		const direct = await search("catalyst");
		assert.equal(direct.hits.length, broad.hits.length);
		assert.ok(direct.hits.find((hit) => hit.filename === "featured.txt")!.score < broad.hits[0].score);
	});

	it("skips summarization when unconfigured or off and keeps passages if the summary model fails", async () => {
		const kb = await createKb("Optional summaries", tempRoot);
		const config = loadConfig(tempRoot);
		assert.deepEqual(config.summary, { mode: "unconfigured" });
		const modes = [config.summary, { mode: "off" } as const, TEST_SUMMARY_MODEL];
		let summaryCalls = 0;
		const summarize: SummarizeDocument = async () => { summaryCalls++; throw new Error("test model failure"); };
		for (const [i, summary] of modes.entries()) {
			const input = join(pdfDir, `doc-${i}.txt`);
			writeFileSync(input, `A searchable passage in test document ${i}.`);
			const batch = await importPdfsToKb({ kbIdOrName: kb.id, paths: [input], cwd: pdfDir, rootDir: tempRoot,
				config: { ...config, summary }, summarize });
			assert.equal(batch.ready.length, 1);
			if (summary.mode === "model") assert.match(batch.ready[0].summaryWarning!, /test model failure/);
			else assert.equal(batch.ready[0].summaryWarning, undefined);
		}
		assert.equal(summaryCalls, 1);
		assert.equal((await rebuildKbVectors({ kbIdOrName: kb.id, rootDir: tempRoot,
			config: { ...config, summary: TEST_SUMMARY_MODEL } })).summaryCount, 0);
		const idx = new KbSearchIndex(kbIndexDbPath(tempRoot, kb.id));
		try {
			assert.equal(idx.chunkCount(), 3);
			assert.ok(idx.listIndexedDocuments().every((doc) => !doc.text));
		} finally {
			idx.close();
		}
	});

	it("upgrades v1 indexes and backfills model summaries without touching passage data", async () => {
		const kb = await createKb("Legacy", tempRoot);
		const input = join(pdfDir, "legacy.txt");
		writeFileSync(input, "The archival catalogue documents the original indexes and their migration strategy. It also describes the recovery process.\n");
		const batch = await importPdfsToKb({ kbIdOrName: kb.id, paths: [input], cwd: pdfDir, rootDir: tempRoot });
		const fullHash = batch.ready[0].fullHash!;
		const dbPath = kbIndexDbPath(tempRoot, kb.id);
		let idx = new KbSearchIndex(dbPath);
		const before = idx.getChunksForSource(fullHash);
		// Simulate a v1 DB that already has chunks, vectors and FTS but never had summaries.
		idx.db.prepare("DELETE FROM embeddings WHERE text_hash IN (SELECT text_hash FROM document_summaries)").run();
		idx.db.exec("DROP TABLE document_summaries; DROP TABLE summaries_fts; PRAGMA user_version = 1");
		idx.close();
		const callsBefore = embedCallCount;
		const backfill = { kbIdOrName: kb.id, rootDir: tempRoot, summarize: async () => "The archival catalogue describes index recovery." };
		assert.equal((await backfillKbSummaries(backfill)).summaryCount, 1);
		assert.equal((await backfillKbSummaries(backfill)).summaryCount, 0);
		assert.equal(embedCallCount, callsBefore);
		idx = new KbSearchIndex(dbPath);
		try {
			assert.deepEqual(idx.getChunksForSource(fullHash), before);
			assert.equal(idx.searchSummaries({ queryText: "catalogue", limit: 8 })[0]?.fullHash, fullHash);
		} finally {
			idx.close();
		}
		await removeSourceFromKb(kb.id, fullHash, tempRoot);
		idx = new KbSearchIndex(dbPath);
		try {
			assert.deepEqual(idx.searchSummaries({ queryText: "catalogue", limit: 8 }), []);
		} finally {
			idx.close();
		}
	});

	it("rebuilds all vectors with a replacement endpoint, without original files or partial publication", async () => {
		const kb = await createKb("Provider switch", tempRoot);
		const input = join(pdfDir, "raft.pdf");
		const secondInput = join(pdfDir, "compiler.pdf");
		writeFileSync(input, buildTestPdf([["Raft uses a leader to coordinate replication across the distributed cluster."]]));
		writeFileSync(secondInput, buildTestPdf([["A compiler uses register allocation to assign locations to live SSA values."]]));
		const oldConfig = loadConfig(tempRoot);
		oldConfig.summary = TEST_SUMMARY_MODEL;
		const batch = await importPdfsToKb({ kbIdOrName: kb.id, paths: [input, secondInput], cwd: pdfDir, rootDir: tempRoot,
			config: oldConfig, summarize: async ({ filename }) => filename === "raft.pdf" ? "Raft consensus and leader replication." : "Compiler register allocation." });
		assert.equal(batch.ready.length, 2);
		const [first, second] = batch.ready;
		const hashes = [first.fullHash!, second.fullHash!];
		const readIndex = <T>(fn: (idx: KbSearchIndex) => T): T => {
			const idx = new KbSearchIndex(kbIndexDbPath(tempRoot, kb.id));
			try { return fn(idx); } finally { idx.close(); }
		};
		const before = readIndex((idx) => hashes.map((hash) => idx.getChunksForSource(hash)));
		const oldFingerprint = embeddingFingerprint(oldConfig);
		const pages = loadSourcePages(tempRoot, kb.id, hashes[0]);
		const oldVector = readIndex((idx) => idx.getCachedEmbedding(before[0][0].textHash, oldFingerprint));
		const newConfig = structuredClone(oldConfig);
		newConfig.embedding.endpoint = baseUrl.replace(/\/v1$/, "/replacement/v1");
		newConfig.embedding.model = "replacement-model";
		newConfig.embedding.dimensions = 32;
		newConfig.embedding.batchSize = 1;
		const newFingerprint = embeddingFingerprint(newConfig);
		const rebuild = { kbIdOrName: kb.name, rootDir: tempRoot, config: newConfig };
		disableOldEndpoint = true;
		const mismatch = await searchConnectedKbs({ query: "distributed cluster", connectedKbIds: [kb.id], rootDir: tempRoot, config: newConfig });
		assert.match(mismatch.warnings.join("\n"), /rebuild-vectors/);
		assert.equal(mismatch.hits[0]?.fullHash, hashes[0]);
		const preRebuildDuplicate = await importPdfsToKb({ kbIdOrName: kb.id, paths: [input], cwd: pdfDir, rootDir: tempRoot, config: newConfig });
		assert.equal(preRebuildDuplicate.alreadyImported.length, 1);
		assert.equal(loadSourceMeta(tempRoot, kb.id, hashes[0])?.status, "ready");
		const callsBefore = embeddingRequests.length;

		// Fail after one successful batch and verify neither fingerprint nor any staged vector was published.
		failAtCall = embedCallCount + 2;
		await assert.rejects(rebuildKbVectors(rebuild), /Simulated upstream failure/);
		failAtCall = Infinity;
		readIndex((idx) => {
			assert.equal(idx.indexedFingerprint(), oldFingerprint);
			assert.deepEqual(hashes.map((hash) => idx.getChunksForSource(hash)), before);
			assert.deepEqual(idx.getCachedEmbedding(before[0][0].textHash, oldFingerprint), oldVector);
			assert.equal(idx.getCachedEmbedding(before[0][0].textHash, newFingerprint), undefined);
		});
		const controller = new AbortController();
		await assert.rejects(rebuildKbVectors({
			...rebuild, signal: controller.signal,
			onProgress(completed) { if (completed === 1) controller.abort(); },
		}), /aborted/i);
		assert.equal(readIndex((idx) => idx.indexedFingerprint()), oldFingerprint);

		const shared = objectPdfPath(tempRoot, hashes[0]);
		for (const path of [input, secondInput, shared]) renameSync(path, `${path}.away`);
		const result = await rebuildKbVectors(rebuild);
		for (const path of [input, secondInput, shared]) renameSync(`${path}.away`, path);
		assert.deepEqual(embeddingRequests.slice(callsBefore), Array(embeddingRequests.length - callsBefore).fill("/replacement/v1/embeddings"));
		assert.equal(result.chunkCount, before.flat().length);
		assert.equal(result.summaryCount, 2);
		readIndex((idx) => {
			assert.equal(idx.indexedFingerprint(), newFingerprint);
			assert.deepEqual(hashes.map((hash) => idx.getChunksForSource(hash)),
				before.map((chunks) => chunks.map((chunk) => ({ ...chunk, vecFingerprint: newFingerprint }))));
			assert.equal(idx.vecSearch(deterministicVector("consensus", 32), newFingerprint, 8)[0]?.rid, before[0][0].rid);
			assert.equal(idx.vecSearch(deterministicVector("consensus", DIMS), oldFingerprint, 8).length, 0);
			for (const summary of idx.listIndexedDocuments()) {
				assert.equal(idx.getCachedEmbedding(summaryEmbeddingKey(summary.text), newFingerprint)?.length, 32);
			}
		});
		assert.deepEqual(loadSourcePages(tempRoot, kb.id, hashes[0]), pages);
		const after = await searchConnectedKbs({ query: "consensus", connectedKbIds: [kb.id], rootDir: tempRoot, config: newConfig });
		assert.equal(after.warnings.length, 0);
		assert.equal(after.hits[0]?.fullHash, hashes[0]);
		assert.ok(after.hits[0].citations.some((c) => c.endsWith("p1]")));
		const duplicate = await importPdfsToKb({ kbIdOrName: kb.id, paths: [input], cwd: pdfDir, rootDir: tempRoot, config: newConfig });
		assert.equal(duplicate.alreadyImported.length, 1);

		// Re-run with the same model to repair a missing cache entry and invalidate old query vectors.
		const queryKey = sha256Text(`query:${newConfig.embedding.queryInstruction}:consensus`);
		readIndex((idx) => {
			assert.ok(idx.getCachedEmbedding(queryKey, newFingerprint));
			idx.db.prepare("DELETE FROM embeddings WHERE text_hash = ? AND fingerprint = ?").run(before[0][0].textHash, newFingerprint);
		});
		await rebuildKbVectors(rebuild);
		readIndex((idx) => {
			assert.ok(idx.getCachedEmbedding(before[0][0].textHash, newFingerprint));
			assert.equal(idx.getCachedEmbedding(queryKey, newFingerprint), undefined);
		});
	});

	it("registers extension tools/commands and enforces approval modes and session overrides", async () => {
		const tools = new Map<string, ToolDefinition<any>>();
		const commands = new Map<string, any>();
		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		const branchEntries: Array<{ type: string; customType?: string; data?: unknown }> = [];
		const sentMessages: Array<{ msg: any; opts: any }> = [];
		let markdownTransformer: ((md: string) => string) | undefined;

		const mockPi = {
			on(event: string, handler: (...args: any[]) => any) {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
				return () => {};
			},
			registerTool(def: ToolDefinition<any>) {
				tools.set(def.name, def);
			},
			registerCommand(name: string, def: any) {
				commands.set(name, def);
			},
			registerMarkdownTransformer(fn: (md: string) => string) {
				markdownTransformer = fn;
			},
			registerMessageRenderer() {},
			sendMessage(msg: any, opts: any) {
				sentMessages.push({ msg, opts });
			},
			appendEntry(customType: string, data?: unknown) {
				branchEntries.push({ type: "custom", customType, data });
			},
		} as unknown as ExtensionAPI;

		realkbExtension(mockPi);

		assert.ok(tools.has("realkb_list"));
		assert.ok(tools.has("realkb_create"));
		assert.ok(tools.has("realkb_connect"));
		assert.ok(tools.has("realkb_import"));
		assert.ok(tools.has("realkb_search"));
		assert.ok(tools.has("realkb_read"));
		assert.ok(tools.has("realkb_source_info"));
		assert.ok(tools.has("realkb_zotero"));
		assert.ok(commands.has("realkb"));
		assert.ok(markdownTransformer);

		let nextSelectIndex = 0;
		let lastPrompt = "";
		const summaryRequests: Array<{ model: string; content: string; systemPrompt: string; maxTokens: number }> = [];
		const fixedModel = { provider: TEST_SUMMARY_MODEL.provider, id: TEST_SUMMARY_MODEL.model, maxTokens: 2048, contextWindow: 16384 };
		const activeModel = { ...fixedModel, id: "active-chat" };
		const availableModels = [fixedModel, activeModel];
		const statusUpdates = new Map<string, string | undefined>();
		const notifications: string[] = [];
		const mockCtx: any = {
			cwd: pdfDir,
			hasUI: true,
			mode: "tui",
			model: activeModel,
			modelRegistry: {
				getAvailable: () => availableModels,
				find: (provider: string, id: string) => availableModels.find((model) => model.provider === provider && model.id === id),
				hasConfiguredAuth: () => true,
				streamSimple: (model: typeof fixedModel, ctx: { systemPrompt: string; messages: Array<{ content: string }> }, opts: { maxTokens: number }) => {
					summaryRequests.push({ model: model.id, content: ctx.messages[0].content, systemPrompt: ctx.systemPrompt, maxTokens: opts.maxTokens });
					return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "A model-generated research summary." }] }) };
				},
			},
			sessionManager: {
				getSessionId: () => "session-ext-1",
				getBranch: () => branchEntries,
			},
			ui: {
				theme: { fg: (color: string, text: string) => color === "error" ? `[red]${text}` : text, bold: (text: string) => text },
				select: async (title: string, options: string[]) => {
					lastPrompt = title;
					return options[nextSelectIndex];
				},
				input: async () => "Not needed right now",
				notify: (msg: string) => {
					notifications.push(msg);
				},
				setWidget: () => {},
				setStatus: (key: string, val: string | undefined) => {
					statusUpdates.set(key, val);
				},
			},
		};

		// Trigger session_start
		for (const h of handlers.get("session_start") ?? []) {
			await h({ type: "session_start", reason: "startup" }, mockCtx);
		}
		assert.equal(statusUpdates.get("realkb"), undefined);
		assert.equal(statusUpdates.get("realkb-summary"), "[red]·📚 NEED SUMMARIZER — /realkb config");
		const command = commands.get("realkb")!;
		await command.handler("config summary off", mockCtx);
		assert.deepEqual(loadConfig(tempRoot).summary, { mode: "off" });
		assert.equal(statusUpdates.get("realkb-summary"), undefined);
		await command.handler("config summary unset", mockCtx);
		assert.match(statusUpdates.get("realkb-summary")!, /NEED SUMMARIZER/);

		// 1. User declines realkb_create when choice index = 1 ("No")
		nextSelectIndex = 1;
		const declinedCreate = await tools
			.get("realkb_create")!
			.execute("call-1", { name: "Declined KB" }, undefined, undefined, mockCtx);
		assert.equal((declinedCreate.details as any).declined, true);
		assert.equal((declinedCreate.details as any).reason, "Not needed right now");

		// 2. User selects "Yes, and don't ask again for connections this session" (index 2)
		nextSelectIndex = 2;
		const createdRes = await tools
			.get("realkb_create")!
			.execute("call-2", { name: "Compiler Papers" }, undefined, undefined, mockCtx);
		assert.equal((createdRes.details as any).kb.id, "001");
		assert.equal(statusUpdates.get("realkb"), "·📚 1");

		// 3. Subsequent connect/create in same session does not prompt even if nextSelectIndex = 1 ("No")
		nextSelectIndex = 1;
		const secondCreate = await tools
			.get("realkb_create")!
			.execute("call-3", { name: "Second KB" }, undefined, undefined, mockCtx);
		assert.equal((secondCreate.details as any).kb.id, "002");
		assert.equal(statusUpdates.get("realkb"), "·📚 2");

		// Disconnect 002 and verify /realkb status only shows connected KBs (001)
		await commands.get("realkb")!.handler("disconnect 002", mockCtx);
		assert.equal(statusUpdates.get("realkb"), "·📚 1");
		notifications.length = 0;
		await commands.get("realkb")!.handler("status", mockCtx);
		assert.equal(notifications.length, 1);
		assert.match(notifications[0], /realkb connected knowledge bases \(1\):/);
		assert.match(notifications[0], /001 "Compiler Papers" \[connected\]/);
		assert.doesNotMatch(notifications[0], /002 "Second KB"/);

		// 4. Import still prompts because import approval override is separate from connect override
		const samplePdf = join(pdfDir, "compiler.pdf");
		writeFileSync(
			samplePdf,
			buildTestPdf([
				[
					"1 Static Single Assignment",
					"SSA form simplifies register allocation and constant propagation in optimizing compilers.",
				],
			]),
		);

		nextSelectIndex = 0; // "Yes, import ..."
		const progressUpdates: any[] = [];
		const importRes = await tools
			.get("realkb_import")!
			.execute(
				"call-4",
				{ kb: "001", paths: [samplePdf] },
				undefined,
				(u) => progressUpdates.push(u),
				mockCtx,
			);
		assert.equal((importRes.details as any).ready.length, 1);
		assert.ok(progressUpdates.length >= 1, "Expected foreground 1-PDF import to stream progress updates");
		assert.equal(summaryRequests.length, 0);
		await command.handler("summaries 001", mockCtx);
		assert.match(notifications.at(-1)!, /Choose an available summary model/);

		// Navigate the real settings component, filter the Pi catalog, and choose a fixed model.
		mockCtx.ui.custom = async (factory: any) => {
			const pane = factory({ terminal: { rows: 30 }, requestRender() {} }, mockCtx.ui.theme, {}, () => {});
			pane.handleInput("\x1b[B");
			pane.handleInput("\r");
			assert.match(pane.render(110).join("\n"), /example\/active-chat/);
			assert.match(pane.render(110).join("\n"), /Off/);
			for (const char of "test-chat") pane.handleInput(char);
			pane.handleInput("\r");
			pane.handleInput("\x1b");
		};
		const embeddingBefore = loadConfig(tempRoot).embedding;
		await command.handler("config", mockCtx);
		assert.deepEqual(loadConfig(tempRoot).summary, TEST_SUMMARY_MODEL);
		assert.deepEqual(loadConfig(tempRoot).embedding, embeddingBefore);
		assert.equal(statusUpdates.get("realkb-summary"), undefined);

		// 5. Importing >= 2 PDFs defaults to run_in_background = true and sends <realkb-notification> when finished
		const samplePdf2 = join(pdfDir, "quantum.pdf");
		writeFileSync(
			samplePdf2,
			buildTestPdf([
				[
					"1 Quantum Error Correction",
					"Surface codes protect logical qubits against decoherence using stabilizer measurements.",
				],
			]),
		);

		nextSelectIndex = 2; // "Yes, and don't ask again for imports this session"
		const bgRes = await tools
			.get("realkb_import")!
			.execute("call-5", { kb: "001", paths: [samplePdf, samplePdf2] }, undefined, undefined, mockCtx);
		assert.equal((bgRes.details as any).background, true);
		assert.equal((bgRes.details as any).status, "running");
		assert.equal((bgRes.details as any).totalFiles, 2);
		assert.match(lastPrompt, /Document excerpts will also be sent to example\/test-chat/);

		// Wait for background job completion notification
		for (let i = 0; i < 40 && sentMessages.length === 0; i++) {
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.equal(sentMessages.length, 1);
		assert.equal(sentMessages[0].msg.customType, "realkb-notification");
		assert.match(sentMessages[0].msg.content, /<realkb-notification id="imp-2" kb="001" status="completed"/);

		// 6. Single specific .md and .txt files can be imported without allow_ext and searched
		const notesMd = join(pdfDir, "compiler-notes.md");
		writeFileSync(
			notesMd,
			"# Register Allocation\n\nGraph coloring register allocation assigns SSA virtual registers to physical machine registers.",
		);
		const singleMdRes = await tools
			.get("realkb_import")!
			.execute("call-6", { kb: "001", paths: [notesMd] }, undefined, undefined, mockCtx);
		assert.equal((singleMdRes.details as any).ready.length, 1);
		assert.equal((singleMdRes.details as any).ready[0].filename, "compiler-notes.md");

		const mdSearch = await tools
			.get("realkb_search")!
			.execute("call-7", { query: "Graph coloring register allocation", kbs: ["001"] }, undefined, undefined, mockCtx);
		assert.ok((mdSearch.details as any).hits.some((h: any) => h.filename === "compiler-notes.md"));

		// Maintenance commands select an explicit KB and never upload stored text after a declined confirmation.
		assert.equal(command.getArgumentCompletions("rebuild-vectors compiler")[0].value, "rebuild-vectors 001");
		assert.equal(summaryRequests.length, 2);
		assert.ok(summaryRequests.every((request) => request.model === fixedModel.id));
		assert.match(summaryRequests[0].content, /Surface codes protect logical qubits/);
		assert.match(summaryRequests[0].systemPrompt, /Overview:.*200–350 words.*Key terms:.*Key details:/s);
		assert.match(summaryRequests[0].systemPrompt, /author's abstract is included, use it as the primary source/);
		assert.equal(summaryRequests[0].maxTokens, 1200);
		mockCtx.ui.confirm = async (_title: string, message: string) => {
			assert.match(message, /Excerpts from stored text will be sent to example\/test-chat/);
			return false;
		};
		await command.handler("summaries 001", mockCtx);
		assert.equal(summaryRequests.length, 2);
		await command.handler("summaries 001", { ...mockCtx, hasUI: false });
		assert.match(notifications.at(-1)!, /indexed 1 missing summaries/);
		assert.equal(summaryRequests.length, 3);
		assert.equal(summaryRequests[2].model, fixedModel.id);
		const callsBefore = embedCallCount;
		mockCtx.ui.confirm = async (_title: string, message: string) => {
			assert.match(message, /Stored text chunks and existing summaries will be sent/);
			return false;
		};
		await command.handler("rebuild-vectors 001", mockCtx);
		assert.equal(embedCallCount, callsBefore);
		await command.handler("rebuild-vectors 001", { ...mockCtx, hasUI: false });
		assert.match(notifications.at(-1)!, /rebuilt vectors for \d+ chunks and 3 summaries/);
		assert.equal(summaryRequests.length, 3, "Vector rebuild should not call the summary model");
		assert.ok(embedCallCount > callsBefore);

		// Disconnecting all KBs clears the status bar indicator even when KBs exist on disk.
		await command.handler("disconnect 001", mockCtx);
		assert.equal(statusUpdates.get("realkb"), undefined);
	});

	it("keeps sections.realkb static across KB connections and activates realkb_* tools when docs/agent.md is read", async () => {
		const tools = new Map<string, ToolDefinition<any>>();
		const commands = new Map<string, any>();
		const handlers = new Map<string, Array<(...args: any[]) => any>>();
		let activeTools = ["read", "bash", "edit", "write"];

		const mockPi = {
			on(event: string, handler: (...args: any[]) => any) {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
				return () => {};
			},
			registerTool(def: ToolDefinition<any>) {
				tools.set(def.name, def);
			},
			registerCommand(name: string, def: any) {
				commands.set(name, def);
			},
			registerMarkdownTransformer() {},
			registerMessageRenderer() {},
			sendMessage() {},
			appendEntry() {},
			getActiveTools: () => [...activeTools],
			setActiveTools: (names: string[]) => {
				activeTools = [...names];
			},
		} as unknown as ExtensionAPI;

		realkbExtension(mockPi);

		// Every realkb_* tool starts inactive and omits promptSnippet/promptGuidelines so activation does not patch system sections
		for (const [name, def] of tools.entries()) {
			assert.equal((def as any).defaultActive, false, `${name} should set defaultActive: false`);
			assert.equal((def as any).promptSnippet, undefined, `${name} should omit promptSnippet`);
			assert.equal((def as any).promptGuidelines, undefined, `${name} should omit promptGuidelines`);
		}

		const repoRoot = resolve(dirname(new URL(import.meta.url).pathname), "..");
		const agentDocPath = join(repoRoot, "docs", "agent.md");
		const mockCtx: any = {
			cwd: repoRoot,
			hasUI: true,
			mode: "tui",
			sessionManager: {
				getSessionId: () => "session-lazy-1",
				getBranch: () => [],
			},
			ui: {
				select: async (_title: string, options: string[]) => options[0],
				input: async () => "",
				notify: () => {},
				setWidget: () => {},
				theme: { fg: (_color: string, text: string) => text },
				setStatus: () => {},
			},
		};

		for (const h of handlers.get("session_start") ?? []) {
			await h({ type: "session_start", reason: "startup" }, mockCtx);
		}
		assert.deepEqual(activeTools, ["read", "bash", "edit", "write"]);

		const getSection = async (): Promise<string> => {
			const sysOpts: any = { sections: {} };
			for (const h of handlers.get("before_agent_start") ?? []) {
				await h({ type: "before_agent_start", systemPromptOptions: sysOpts }, mockCtx);
			}
			return sysOpts.sections.realkb;
		};

		const sectionBefore = await getSection();
		assert.match(sectionBefore, /docs\/agent\.md/);

		// Unrelated or failed reads do not activate realkb_* tools
		for (const h of handlers.get("tool_result") ?? []) {
			await h({ type: "tool_result", toolName: "read", input: { path: "README.md" }, isError: false }, mockCtx);
			await h({ type: "tool_result", toolName: "read", input: { path: agentDocPath }, isError: true }, mockCtx);
		}
		assert.deepEqual(activeTools, ["read", "bash", "edit", "write"]);

		// Successful read of docs/agent.md activates all realkb_* tools without modifying existing active tools order
		for (const h of handlers.get("tool_result") ?? []) {
			await h({ type: "tool_result", toolName: "read", input: { path: "docs/agent.md" }, isError: false }, mockCtx);
		}
		assert.deepEqual(activeTools, [
			"read",
			"bash",
			"edit",
			"write",
			"realkb_list",
			"realkb_create",
			"realkb_connect",
			"realkb_import",
			"realkb_search",
			"realkb_read",
			"realkb_source_info",
			"realkb_zotero",
		]);

		// Creating & disconnecting a KB does NOT alter sections.realkb (preserving prompt cache)
		await commands.get("realkb")!.handler("create CacheTest", mockCtx);
		const sectionAfterConnect = await getSection();
		assert.equal(sectionAfterConnect, sectionBefore);

		await commands.get("realkb")!.handler("disconnect 001", mockCtx);
		const sectionAfterDisconnect = await getSection();
		assert.equal(sectionAfterDisconnect, sectionBefore);

		// Fallback: if 'read' is not active at session_start, realkb_* tools activate automatically
		activeTools = ["bash"];
		for (const h of handlers.get("session_start") ?? []) {
			await h({ type: "session_start", reason: "startup" }, mockCtx);
		}
		assert.ok(activeTools.includes("realkb_search"));
	});
});
