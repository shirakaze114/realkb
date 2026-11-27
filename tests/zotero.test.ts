import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import realkbExtension from "../extensions/realkb/index.ts";
import { handleZoteroCommand } from "../extensions/realkb/zotero-ui.ts";
import { loadConfig, saveConfig } from "../src/config.ts";
import { Embedder } from "../src/embedder.ts";
import { applyZoteroRefresh, getSourceInfo, importPdfsToKb, linkifyCitationsInMarkdown, readFromKb, searchConnectedKbs } from "../src/engine.ts";
import { cleanupUnreferencedObjects, createKb, listSourcesInKb, type KbMeta } from "../src/storage.ts";
import { loadZoteroConnection, previewZoteroRefresh, ZoteroClient, type ZoteroCollection } from "../src/zotero.ts";
import { buildTestPdf } from "./helpers/pdf-builder.ts";

const collectionKey = "ABCDEFGH";
const primary = "PDF00001";
const duplicate = "PDF00002";
const missing = "PDF00003";
const movedFile = "renamed (match).pdf";

class ZoteroFixture {
	server = "test-instance";
	version = 1;
	incomplete = false;
	collectionMissing = false;
	paths = new Map<string, string>();
	members: string[] = [];
	requests: string[] = [];
	request: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		assert.equal(url.origin, "http://localhost:23119");
		assert.equal(init?.method, "GET");
		assert.equal(init?.redirect, "error");
		assert.equal(init?.credentials, "omit");
		const headers = new Headers(init?.headers);
		assert.equal(headers.has("Zotero-API-Key"), false);
		const path = url.pathname.replace(/^\/api/, "");
		this.requests.push(path);
		if (path !== "/users/0/groups") assert.equal(headers.has("Zotero-Server-ID"), true);
		const responseHeaders = new Headers({ "Zotero-Server-ID": this.server, "Last-Modified-Version": String(this.version) });
		const json = (data: unknown) => {
			if (Array.isArray(data)) responseHeaders.set("Total-Results", String(data.length + Number(this.incomplete)));
			return Response.json(data, { headers: responseHeaders });
		};
		const collection = { data: { key: collectionKey, name: "Research papers", parentCollection: false } };
		if (path === "/users/0/groups") return json([{ id: 42, data: { name: "Research group" } }]);
		if (path === "/groups/42/collections" || path === "/users/0/collections") return json([collection]);
		if (path === `/groups/42/collections/${collectionKey}`) {
			return this.collectionMissing ? new Response(null, { status: 404, headers: responseHeaders }) : json(collection);
		}
		if (path === `/groups/42/collections/${collectionKey}/items`) return json([
			{ data: { itemType: "journalArticle", key: "PARENT01" } },
			{ data: { itemType: "attachment", key: "WEB00001", contentType: "application/pdf", linkMode: "linked_url" } },
			{ data: { itemType: "attachment", key: "DEL00001", contentType: "application/pdf", deleted: true } },
			...this.members.map((key) => ({ data: { key, title: `Paper ${key}`, parentItem: "PARENT01", itemType: "attachment", contentType: "application/pdf" } })),
		]);
		const match = /^\/groups\/42\/items\/([^/]+)\/file\/view\/url$/.exec(path);
		if (match) {
			const location = this.paths.get(match[1]);
			return location ? new Response(location, { headers: responseHeaders }) : new Response(null, { status: 404, headers: responseHeaders });
		}
		throw new Error(`Unexpected request: ${path}`);
	};
	client = new ZoteroClient(this.request);
}

describe("Zotero Connect", () => {
	let sandbox: string;
	let rootDir: string;
	let pdfDir: string;
	let kb: KbMeta;
	let fixture: ZoteroFixture;
	let collection: ZoteroCollection;
	let config: ReturnType<typeof loadConfig>;
	let embedder: Embedder;
	let embeddingCalls: number;
	let failEmbedding: boolean;
	let original: string;
	let originalBytes: Buffer;

	beforeEach(async () => {
		sandbox = mkdtempSync(join(tmpdir(), "realkb-zotero-test-"));
		rootDir = join(sandbox, "realkb");
		pdfDir = join(sandbox, "zotero");
		mkdirSync(pdfDir);
		kb = await createKb("Zotero test", rootDir);
		fixture = new ZoteroFixture();
		const { serverId, libraries } = await fixture.client.libraries();
		assert.deepEqual(libraries.map((lib) => lib.id), ["users/0", "groups/42"]);
		[collection] = await fixture.client.collections("groups/42", serverId);
		original = join(pdfDir, "original (match).pdf");
		originalBytes = buildTestPdf([["An orbiter observed particulate matter around a gas giant."]]);
		writeFileSync(original, originalBytes);
		fixture.paths.set(primary, pathToFileURL(original).href);
		fixture.members = [primary];
		config = loadConfig(rootDir);
		config.embedding = { ...config.embedding, model: "mock", endpoint: "https://embedding.invalid/v1", apiKey: "mock", dimensions: 4 };
		embedder = new Embedder(config);
		embeddingCalls = 0;
		failEmbedding = false;
		embedder.embedTexts = async (texts, _kind, signal, onBatch) => {
			signal?.throwIfAborted();
			embeddingCalls++;
			if (failEmbedding) throw new Error("Simulated embedding outage");
			const result = texts.map(() => new Float32Array([1, 0, 0, 0]));
			onBatch?.(result, 0, result.length, result.length);
			return result;
		};
	});

	afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

	const preview = () => previewZoteroRefresh({ rootDir, kb, collection, client: fixture.client });
	const apply = (plan: Awaited<ReturnType<typeof preview>>) => applyZoteroRefresh({ rootDir, plan, client: fixture.client, config, embedder });
	const refs = () => loadZoteroConnection(rootDir, kb.id)?.attachments ?? [];
	const read = (ref: string) => readFromKb({ ref, connectedKbIds: [kb.id], rootDir });

	it("previews without writing, indexes one original by reference, and skips unavailable downloads", async () => {
		fixture.members.push(duplicate, missing);
		fixture.paths.set(duplicate, pathToFileURL(original).href);
		fixture.paths.set(missing, pathToFileURL(join(pdfDir, "not-downloaded.pdf")).href);
		const plan = await preview();
		assert.deepEqual(plan.changes.map((c) => c.action), ["add", "add", "unavailable"]);
		assert.equal(loadZoteroConnection(rootDir, kb.id), undefined);
		assert.equal(embeddingCalls, 0);
		assert.equal((await apply(plan)).linked, 2);
		assert.equal(embeddingCalls, 1);
		assert.equal(listSourcesInKb(rootDir, kb.id).length, 1);
		assert.deepEqual(readdirSync(join(rootDir, "objects")), []);
		assert.deepEqual(readdirSync(pdfDir), ["original (match).pdf"]);
		assert.deepEqual(readFileSync(original), originalBytes);
		const search = await searchConnectedKbs({ query: "orbiter", connectedKbIds: [kb.id], rootDir, config, embedder });
		const hit = search.hits[0];
		assert.match(hit.text, /orbiter/);
		assert.equal(hit.pdfPath, original);
		assert.ok(hit.pdfUrl?.endsWith("original%20%28match%29.pdf#page=1"));
		assert.ok(linkifyCitationsInMarkdown(hit.citations[0], rootDir).includes(hit.pdfUrl!));
		assert.equal(read(hit.citations[0]).pdfPath, original);
		assert.equal(getSourceInfo(hit.citations[0], rootDir).pdfPath, original);
		assert.deepEqual(await cleanupUnreferencedObjects(rootDir), { deletedCount: 0, deletedBytes: 0, retainedCount: 0, deletedHashes: [] });
	});

	it("updates moved paths, never links changed bytes, and preserves the old index if replacement fails", async () => {
		await apply(await preview());
		const firstHash = refs()[0].fullHash;
		const firstSource = listSourcesInKb(rootDir, kb.id)[0];
		const citation = `[rkb:${kb.id}_${firstSource.shortHash}p1]`;
		const moved = join(pdfDir, movedFile);
		renameSync(original, moved);
		fixture.paths.set(primary, pathToFileURL(moved).href);
		assert.equal(getSourceInfo(citation, rootDir).pdfUrl, undefined);
		const movedPlan = await preview();
		assert.equal(movedPlan.changes[0].action, "move");
		assert.equal((await apply(movedPlan)).moved, 1);
		assert.equal(embeddingCalls, 1);
		assert.equal(refs()[0].fullHash, firstHash);
		assert.equal(getSourceInfo(citation, rootDir).pdfPath, moved);

		const replacement = buildTestPdf([["A zebrafish embryo served as a developmental model."]]);
		writeFileSync(moved, replacement);
		assert.equal(linkifyCitationsInMarkdown(citation, rootDir), citation);
		assert.equal(read(citation).pdfPath, undefined);
		assert.match(read(citation).passages[0].text, /orbiter/);
		assert.match(getSourceInfo(citation, rootDir).originalUnavailableReason ?? "", /refresh/);
		const changed = await preview();
		assert.equal(changed.changes[0].action, "replace");
		failEmbedding = true;
		assert.match((await apply(changed)).failed[0].reason, /outage/);
		assert.equal(refs()[0].fullHash, firstHash);
		assert.equal(listSourcesInKb(rootDir, kb.id).length, 1);
		assert.match(read(citation).passages[0].text, /orbiter/);
		failEmbedding = false;
		assert.equal((await apply(await preview())).linked, 1);
		assert.notEqual(refs()[0].fullHash, firstHash);
		assert.throws(() => getSourceInfo(citation, rootDir), /not found/);
		assert.deepEqual(readFileSync(moved), replacement);
	});

	it("retains duplicate and manual imports, and rejects stale or partial snapshots before removing anything", async () => {
		fixture.members.push(duplicate);
		fixture.paths.set(duplicate, pathToFileURL(original).href);
		await apply(await preview());
		fixture.members = [duplicate];
		fixture.version++;
		const removal = await preview();
		assert.deepEqual(removal.changes.map((c) => c.action), ["unchanged", "remove"]);
		fixture.version++;
		await assert.rejects(apply(removal), /changed since preview/);
		assert.equal(refs().length, 2);
		fixture.incomplete = true;
		await assert.rejects(preview(), /incomplete list/);
		fixture.incomplete = false;
		fixture.collectionMissing = true;
		await assert.rejects(preview(), /HTTP 404/);
		fixture.collectionMissing = false;
		fixture.server = "other-instance";
		await assert.rejects(preview(), /different database/);
		fixture.server = "test-instance";
		await apply(await preview());
		assert.deepEqual(refs().map((a) => a.key), [duplicate]);
		assert.equal(listSourcesInKb(rootDir, kb.id).length, 1);

		const secondPath = join(pdfDir, "remove-only.pdf");
		writeFileSync(secondPath, buildTestPdf([["Another document describes a spiraling spectral feature."]]));
		fixture.paths.set(primary, pathToFileURL(secondPath).href);
		fixture.members = [primary, duplicate];
		fixture.version++;
		await apply(await preview());
		const manual = await importPdfsToKb({ kbIdOrName: kb.id, paths: [original], cwd: pdfDir, rootDir, config, embedder });
		assert.equal(manual.alreadyImported.length, 1);
		assert.equal(readdirSync(join(rootDir, "objects")).length, 1);
		fixture.members = [];
		fixture.version++;
		assert.equal((await apply(await preview())).removed, 2);
		assert.equal(refs().length, 0);
		assert.equal(listSourcesInKb(rootDir, kb.id).length, 1);
		assert.equal(await searchConnectedKbs({ query: "spiraling", connectedKbIds: [kb.id], rootDir, config, embedder }).then((r) =>
			r.hits.some((h) => h.text.includes("spiraling"))), false);
		assert.equal(existsSync(secondPath), true);
		assert.deepEqual(readFileSync(original), originalBytes);
	});

	it("keeps unavailable indexed attachments and skips removals if Zotero changes during indexing", async () => {
		await apply(await preview());
		fixture.paths.delete(primary);
		const unavailable = await preview();
		assert.deepEqual(unavailable.changes.map((c) => c.action), ["unavailable"]);
		await apply(unavailable);
		assert.deepEqual(refs().map((a) => a.key), [primary]);

		const newPdf = join(pdfDir, "newly-added.pdf");
		writeFileSync(newPdf, buildTestPdf([["A glacier forms moving layers of compressed snow."]]));
		fixture.paths.set(duplicate, pathToFileURL(newPdf).href);
		fixture.members = [duplicate];
		fixture.version++;
		const embed = embedder.embedTexts;
		embedder.embedTexts = async (...args) => {
			fixture.members.push(primary);
			fixture.version++;
			return embed(...args);
		};
		const applied = await apply(await preview());
		assert.equal(applied.linked, 1);
		assert.equal(applied.removed, 0);
		assert.match(applied.removalWarning ?? "", /Skipped removals/);
		assert.deepEqual(refs().map((a) => a.key), [primary, duplicate]);
	});

	it("requires interactive review and a final confirmation before saving a connection", async () => {
		fixture.members = [missing];
		const prompts: string[] = [];
		const notices: string[] = [];
		let confirm = false;
		const ctx = {
			hasUI: true,
			ui: {
				select: async (title: string, options: string[]) => {
					prompts.push(title, ...options);
					return options.find((o) => o.startsWith("Continue") || o.startsWith("Research group (") || o.startsWith("Research papers ["));
				},
				confirm: async (title: string, detail: string) => { prompts.push(title, detail); return confirm; },
				notify: (message: string) => notices.push(message),
				setStatus() {},
			},
		} as unknown as ExtensionCommandContext;
		const run = async <T>(_ctx: ExtensionCommandContext, _title: string, work: () => Promise<T>) => work();
		await handleZoteroCommand(`connect ${kb.id}`, ctx, rootDir, run, fixture.client);
		assert.equal(loadZoteroConnection(rootDir, kb.id), undefined);
		assert.ok(prompts.some((line) => line.includes("Skip (unavailable)")));
		assert.ok(prompts.some((line) => line.includes("Only realkb is updated")));
		confirm = true;
		await handleZoteroCommand(`connect ${kb.id}`, ctx, rootDir, run, fixture.client);
		assert.equal(loadZoteroConnection(rootDir, kb.id)?.collection.key, collectionKey);
		assert.ok(notices.some((line) => line.includes("0 failed")));
	});

	it("lets the agent connect and refresh with the same preview and confirmation, even in yolo mode", async () => {
		const oldRoot = process.env.REALKB_DIR;
		const oldFetch = globalThis.fetch;
		const tools = new Map<string, ToolDefinition<any>>();
		realkbExtension({
			on() {}, registerCommand() {}, registerMarkdownTransformer() {}, registerMessageRenderer() {},
			registerTool(tool: ToolDefinition<any>) { tools.set(tool.name, tool); },
		} as unknown as ExtensionAPI);

		const prompts: string[] = [];
		const warnings: string[] = [];
		let confirm = false;
		let abortOnConfirm: AbortController | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				select: async (title: string, options: string[]) => {
					prompts.push(title, ...options);
					return options.find((o) => o.startsWith("Continue") || o.startsWith("Research group (") || o.startsWith("Research papers ["));
				},
				confirm: async (title: string, detail: string) => {
					prompts.push(title, detail);
					abortOnConfirm?.abort();
					return confirm;
				},
				notify: (message: string) => warnings.push(message), setStatus() {},
			},
		} as unknown as ExtensionToolContext;
		const tool = tools.get("realkb_zotero")!;
		const invoke = (action: "connect" | "refresh", context = ctx, signal?: AbortSignal) =>
			tool.execute("zotero-call", { action, kb: kb.id }, signal, undefined, context);
		try {
			process.env.REALKB_DIR = rootDir;
			config.approvalMode = "yolo";
			config.summary = { mode: "off" };
			config.embedding.dimensions = 32;
			saveConfig(config, rootDir);
			globalThis.fetch = async (input, init) => {
				const url = new URL(String(input));
				if (url.hostname === "localhost") return fixture.request(input, init);
				assert.equal(url.origin, "https://embedding.invalid");
				assert.equal(init?.method, "POST");
				embeddingCalls++;
				const body = JSON.parse(String(init?.body)) as { input: string[]; dimensions: number };
				assert.equal(body.dimensions, 32);
				const embedding = Array.from({ length: body.dimensions }, (_, i) => Number(i === 0));
				return Response.json({ data: body.input.map((_, index) => ({ index, embedding })) });
			};

			const requestCount = fixture.requests.length;
			const noUi = await invoke("connect", { ...ctx, hasUI: false });
			assert.deepEqual(noUi.details, { action: "connect", status: "ui-required" });
			assert.equal(fixture.requests.length, requestCount);
			assert.deepEqual((await invoke("connect")).details, { action: "connect", status: "declined" });
			assert.ok(prompts.some((line) => line.includes(`Add: Paper ${primary}`)));
			assert.ok(prompts.some((line) => line.includes("https://embedding.invalid")));
			assert.equal(loadZoteroConnection(rootDir, kb.id), undefined);
			assert.equal(embeddingCalls, 0);

			confirm = true;
			abortOnConfirm = new AbortController();
			assert.deepEqual((await invoke("connect", ctx, abortOnConfirm.signal)).details, { action: "connect", status: "cancelled" });
			assert.equal(loadZoteroConnection(rootDir, kb.id), undefined);
			assert.equal(embeddingCalls, 0);
			abortOnConfirm = undefined;
			const linked = await invoke("connect");
			assert.deepEqual(linked.details, { action: "connect", status: "applied" });
			assert.match(JSON.stringify(linked.content), /1 indexed\/linked/, warnings.join("\n"));
			assert.doesNotMatch(JSON.stringify(linked), /Paper PDF00001|original \(match\)/);
			assert.deepEqual(refs().map((a) => a.key), [primary]);
			assert.ok(embeddingCalls > 0);
			const listed = await tools.get("realkb_list")!.execute("list-call", {}, undefined, undefined, ctx);
			assert.match(JSON.stringify(listed.content), /\[disconnected\]/);
			assert.deepEqual((await invoke("refresh")).details, { action: "refresh", status: "unchanged" });

			fixture.members = [];
			fixture.version++;
			confirm = false;
			assert.deepEqual((await invoke("refresh")).details, { action: "refresh", status: "declined" });
			assert.ok(prompts.some((line) => line.includes(`Remove from realkb: Paper ${primary}`)));
			assert.equal(refs().length, 1);
			confirm = true;
			assert.deepEqual((await invoke("refresh")).details, { action: "refresh", status: "applied" });
			assert.equal(refs().length, 0);
			assert.deepEqual(readFileSync(original), originalBytes);
		} finally {
			globalThis.fetch = oldFetch;
			if (oldRoot === undefined) delete process.env.REALKB_DIR;
			else process.env.REALKB_DIR = oldRoot;
		}
	});
});
