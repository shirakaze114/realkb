import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { loadConfig, normalizeEndpoint, summaryModelLabel } from "../../src/config.ts";
import { applyZoteroRefresh } from "../../src/engine.ts";
import { listKbs, resolveKb } from "../../src/storage.ts";
import {
	loadZoteroConnection, previewZoteroRefresh, ZoteroClient,
	type ZoteroChange, type ZoteroCollection, type ZoteroRefreshPlan,
} from "../../src/zotero.ts";
import { createPiSummarizer } from "./summarizer.ts";

const USAGE = "/realkb zotero connect [kb]  ·  /realkb zotero refresh [kb]";
const STATUS = "realkb-zotero";

type RunMaintenance = <T>(ctx: ExtensionCommandContext, title: string, run: (signal?: AbortSignal) => Promise<T>) => Promise<T | undefined>;

function oneLine(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

function collectionLabel(collection: ZoteroCollection, collections: Map<string, ZoteroCollection>): string {
	const names = [collection.name];
	const visited = new Set([collection.key]);
	let parent = collection.parentKey;
	while (parent && !visited.has(parent)) {
		const entry = collections.get(parent);
		if (!entry) break;
		names.unshift(entry.name);
		visited.add(parent);
		parent = entry.parentKey;
	}
	return `${oneLine(names.join(" / "))} [${collection.key}]`;
}

function changeLabel(change: ZoteroChange): string {
	const verbs = { add: "Add", replace: "Reindex", retry: "Retry", move: "Update reference", remove: "Remove from realkb", unavailable: "Skip (unavailable)", unchanged: "Unchanged" };
	return `${verbs[change.action]}: ${oneLine(change.attachment.title)} [${change.attachment.key}]${change.action === "unavailable" ? ` — ${oneLine(change.reason)}` : ""}`;
}

async function reviewChanges(ctx: ExtensionCommandContext, plan: ZoteroRefreshPlan, firstConnection: boolean): Promise<boolean> {
	const changes = plan.changes.filter((c) => c.action !== "unchanged");
	const count = (action: ZoteroChange["action"]) => changes.filter((c) => c.action === action).length;
	const canApply = firstConnection || changes.length > count("unavailable");
	if (!canApply && !changes.length) {
		ctx.ui.notify(`Zotero: KB ${plan.kb.id} is up to date.`, "info");
		return false;
	}
	const size = 8;
	let page = 0;
	const pages = Math.max(1, Math.ceil(changes.length / size));
	const apply = firstConnection ? "Continue to connect…" : "Continue to apply refresh…";
	const close = canApply ? "Cancel without applying" : "Close preview";
	while (true) {
		const choices = [close, ...(canApply ? [apply] : []),
			...(page < pages - 1 ? ["Next page ›"] : []), ...(page > 0 ? ["‹ Previous page"] : []),
			...changes.slice(page * size, (page + 1) * size).map(changeLabel)];
		const title = `Zotero "${oneLine(plan.collection.name)}" → KB ${plan.kb.id} (${page + 1}/${pages})\n` +
			`${count("add")} add · ${count("replace")} reindex · ${count("retry")} retry · ${count("move")} path/metadata update · ${count("remove")} remove · ${count("unavailable")} unavailable`;
		const picked = await ctx.ui.select(title, choices, { signal: ctx.signal });
		if (!picked || picked === close) return false;
		if (picked === apply) return true;
		if (picked === "Next page ›") page++;
		if (picked === "‹ Previous page") page--;
	}
}

export async function handleZoteroCommand(
	args: string, ctx: ExtensionCommandContext, rootDir: string, run: RunMaintenance, client = new ZoteroClient(),
): Promise<void> {
	const [action, ...words] = args.trim().split(/\s+/);
	if (action !== "connect" && action !== "refresh") {
		ctx.ui.notify(`Usage: ${USAGE}`, "info");
		return;
	}
	if (!ctx.hasUI) {
		ctx.ui.notify("Zotero Connect needs an interactive session to review and confirm changes.", "warning");
		return;
	}
	try {
		const input = words.join(" ");
		let kb = input ? resolveKb(rootDir, input) : undefined;
		if (input && !kb) throw new Error(`Knowledge base "${oneLine(input)}" was not found.`);
		if (!kb) {
			const options = new Map(listKbs(rootDir).filter((entry) => (action === "refresh") === Boolean(loadZoteroConnection(rootDir, entry.id)))
				.map((entry) => [`${entry.id} · ${oneLine(entry.name)}`, entry]));
			if (!options.size) throw new Error(action === "connect" ? "Create an unlinked KB with /realkb create <name> first." : "No KB has a Zotero connection yet.");
			const selected = await ctx.ui.select("Select a realkb library", [...options.keys()], { signal: ctx.signal });
			if (!selected) return;
			kb = options.get(selected);
			if (!kb) return;
		}
		const saved = loadZoteroConnection(rootDir, kb.id);
		if (action === "connect" && saved) throw new Error(`KB ${kb.id} is already linked to "${oneLine(saved.collection.name)}". Run /realkb zotero refresh ${kb.id}.`);
		if (action === "refresh" && !saved) throw new Error(`KB ${kb.id} is not linked. Run /realkb zotero connect ${kb.id}.`);
		let collection = saved?.collection;
		if (!collection) {
			const discovery = await run(ctx, "Finding local Zotero libraries…", (signal) => client.libraries(signal));
			if (!discovery) return;
			const labels = new Map(discovery.libraries.map((lib) => [`${oneLine(lib.name)} (${lib.id})`, lib]));
			const picked = labels.size === 1 ? labels.keys().next().value :
				await ctx.ui.select("Select a Zotero library", [...labels.keys()], { signal: ctx.signal });
			if (!picked) return;
			const library = labels.get(picked);
			if (!library) return;
			const collections = await run(ctx, "Finding Zotero collections…", (signal) => client.collections(library.id, discovery.serverId, signal));
			if (!collections) return;
			if (!collections.length) throw new Error("This Zotero library has no collections.");
			const byKey = new Map(collections.map((c) => [c.key, c]));
			const options = new Map(collections.map((c) => [collectionLabel(c, byKey), c] as const).sort(([a], [b]) => a.localeCompare(b)));
			const selected = await ctx.ui.select("Select a Zotero collection (not its subcollections)", [...options.keys()], { signal: ctx.signal });
			if (!selected) return;
			collection = options.get(selected);
			if (!collection) return;
		}
		const plan = await run(ctx, "Checking Zotero PDF attachments on disk…", (signal) =>
			previewZoteroRefresh({ rootDir, kb, client, collection, signal }));
		if (!plan || !await reviewChanges(ctx, plan, !saved)) return;
		const config = loadConfig(rootDir);
		const endpoint = normalizeEndpoint(config.embedding.endpoint);
		const callsModels = plan.changes.some((c) => c.action === "add" || c.action === "replace" || c.action === "retry");
		if (callsModels && (!endpoint || !config.embedding.model.trim())) throw new Error("Configure embeddings in /realkb config before indexing Zotero PDFs.");
		const modelNotice = callsModels
			? ` New or changed document text may be sent to ${endpoint} for embeddings${config.summary.mode === "model" ? ` and to ${summaryModelLabel(config.summary)} for summaries` : ""}.`
			: "";
		if (!await ctx.ui.confirm(`Apply Zotero changes to KB ${kb.id}?`,
			`Only realkb is updated. Zotero files and metadata are never copied, changed, or deleted.${modelNotice}`,
			{ signal: ctx.signal })) return;
		const result = await run(ctx, `Updating KB ${kb.id} from Zotero…`, (signal) => applyZoteroRefresh({
			rootDir, client, plan, config, signal, summarize: createPiSummarizer(config.summary, ctx.modelRegistry),
			onProgress: (event) => { if (!signal?.aborted) ctx.ui.setStatus(STATUS, oneLine(event.message)); },
		}));
		if (!result) {
			ctx.ui.notify("Zotero refresh cancelled. Completed items are kept; run refresh again to resume.", "info");
			return;
		}
		const message = `Zotero → KB ${kb.id}: ${result.linked} indexed/linked, ${result.moved} reference updates, ${result.removed} attachment references removed, ${result.failed.length} failed.`;
		const warnings = [...result.failed, ...result.summaryWarnings].slice(0, 6).map((f) => `${oneLine(f.title)}: ${oneLine(f.reason)}`);
		if (result.removalWarning) warnings.push(result.removalWarning);
		ctx.ui.notify([message, ...warnings].join("\n"), warnings.length ? "warning" : "info");
	} catch (err) {
		if (!ctx.signal?.aborted) ctx.ui.notify(`realkb zotero: ${err instanceof Error ? err.message : String(err)}`, "error");
	} finally {
		ctx.ui.setStatus(STATUS, undefined);
	}
}
