import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteJson, hashFileSha256, kbDir, loadSourceMeta, type KbMeta } from "./storage.ts";

const LOCAL_API = "http://localhost:23119/api";
const KEY = /^[A-Z0-9]{8}$/;
const HASH = /^[a-f0-9]{64}$/;
const LIBRARY = /^(?:users\/0|groups\/[1-9]\d*)$/;

export interface ZoteroLibrary {
	id: string;
	name: string;
}

export interface ZoteroCollection {
	library: string;
	key: string;
	name: string;
	parentKey?: string;
	serverId: string;
}

interface ZoteroAttachment {
	key: string;
	title: string;
}

export interface ZoteroAttachmentRef {
	key: string;
	title: string;
	path: string;
	fullHash: string;
}

export interface ZoteroConnection {
	revision: string;
	collection: ZoteroCollection;
	attachments: ZoteroAttachmentRef[];
}

export type ZoteroChange =
	| { action: "add" | "replace" | "move" | "retry"; attachment: ZoteroAttachmentRef }
	| { action: "unchanged"; attachment: ZoteroAttachmentRef }
	| { action: "remove"; attachment: ZoteroAttachmentRef }
	| { action: "unavailable"; attachment: ZoteroAttachment; reason: string };

export interface ZoteroRefreshPlan {
	kb: KbMeta;
	collection: ZoteroCollection;
	revision?: string;
	libraryVersion: string;
	changes: ZoteroChange[];
}

function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Unexpected Zotero data.");
	return value as Record<string, unknown>;
}

function keyOf(value: unknown): string {
	if (typeof value !== "string" || !KEY.test(value)) throw new Error("Invalid Zotero object key.");
	return value;
}

function collectionPath(library: string, key?: string): string {
	if (!LIBRARY.test(library)) throw new Error("Invalid Zotero library.");
	return `/${library}/collections${key === undefined ? "" : `/${keyOf(key)}`}`;
}

function parseCollection(value: unknown, library: string, serverId: string): ZoteroCollection {
	const data = record(record(value).data);
	if (typeof data.name !== "string" || data.deleted) throw new Error("The Zotero collection is not available.");
	return { library, key: keyOf(data.key), name: data.name, serverId,
		parentKey: data.parentCollection ? keyOf(data.parentCollection) : undefined };
}

/** GET-only client. Never follows HTTP redirects or uses Zotero credentials. */
export class ZoteroClient {
	private readonly request: typeof fetch;

	constructor(request: typeof fetch = fetch) {
		this.request = request;
	}

	private async get(path: string, expectedServerId?: string, signal?: AbortSignal, allowMissing = false) {
		const requestSignal = AbortSignal.timeout(25_000);
		let response: Response;
		try {
			response = await this.request(`${LOCAL_API}${path}`, {
				method: "GET",
				redirect: "error",
				credentials: "omit",
				headers: { "Zotero-API-Version": "3", ...(expectedServerId ? { "Zotero-Server-ID": expectedServerId } : {}) },
				signal: signal ? AbortSignal.any([signal, requestSignal]) : requestSignal,
			});
		} catch (err) {
			signal?.throwIfAborted();
			throw new Error("Could not reach Zotero. Open Zotero Desktop and enable local application communication in Settings → Advanced.", { cause: err });
		}
		if (response.status === 403) throw new Error("Enable local application communication in Zotero Settings → Advanced.");
		const serverId = response.headers.get("Zotero-Server-ID");
		if (expectedServerId && serverId !== expectedServerId) throw new Error("Zotero is using a different database. This connection belongs to the original Zotero instance; use a separate realkb library for a new connection.");
		if (!serverId) throw new Error("Zotero Connect requires the Zotero 10+ Local API (no server ID returned).");
		if (!response.ok && !(allowMissing && response.status === 404)) {
			throw new Error(`Zotero Local API returned HTTP ${response.status}. No collection changes were inferred.`);
		}
		return { response, serverId };
	}

	async libraries(signal?: AbortSignal): Promise<{ serverId: string; libraries: ZoteroLibrary[] }> {
		const { response, serverId } = await this.get("/users/0/groups", undefined, signal);
		const groups = await this.list(response);
		const libraries = [{ id: "users/0", name: "My Library" }];
		for (const group of groups) {
			const item = record(group);
			const data = record(item.data);
			const id = `groups/${item.id ?? data.id}`;
			if (!LIBRARY.test(id) || typeof data.name !== "string") throw new Error("Unexpected Zotero group data.");
			libraries.push({ id, name: data.name });
		}
		return { serverId, libraries };
	}

	private async list(response: Response): Promise<unknown[]> {
		const items: unknown = await response.json();
		const total = response.headers.get("Total-Results");
		if (!Array.isArray(items) || (total !== null && Number(total) !== items.length) || /rel="next"/i.test(response.headers.get("Link") ?? "")) {
			throw new Error("Zotero returned an incomplete list; refusing to infer deletions from it.");
		}
		return items;
	}

	async collections(library: string, serverId: string, signal?: AbortSignal): Promise<ZoteroCollection[]> {
		const { response } = await this.get(collectionPath(library), serverId, signal);
		return (await this.list(response)).map((item) => parseCollection(item, library, serverId));
	}

	async snapshot(selected: ZoteroCollection, signal?: AbortSignal) {
		const path = collectionPath(selected.library, selected.key);
		const { response: collectionResponse } = await this.get(path, selected.serverId, signal);
		const collection = parseCollection(await collectionResponse.json(), selected.library, selected.serverId);
		if (collection.key !== selected.key) throw new Error("Zotero returned the wrong collection.");
		// The Local API includes children in /items, but not in /items/top.
		// No limit/start: the Local API returns the entire collection by default.
		const { response } = await this.get(`${path}/items`, selected.serverId, signal);
		const libraryVersion = response.headers.get("Last-Modified-Version");
		if (!libraryVersion || !/^\d+$/.test(libraryVersion)) throw new Error("Zotero did not report a library version.");
		const attachments = new Map<string, ZoteroAttachment>();
		for (const item of await this.list(response)) {
			const data = record(record(item).data);
			if (typeof data.itemType !== "string") throw new Error("Incomplete Zotero item data.");
			if (data.itemType !== "attachment" || data.deleted || data.linkMode === "linked_url") continue;
			if (data.contentType !== "application/pdf" && !(typeof data.filename === "string" && /\.pdf$/i.test(data.filename))) continue;
			const key = keyOf(data.key);
			attachments.set(key, { key, title: String(data.title || data.filename || key) });
		}
		return { collection, libraryVersion, attachments: [...attachments.values()] };
	}

	async attachmentPath(collection: ZoteroCollection, key: string, signal?: AbortSignal): Promise<string | undefined> {
		collectionPath(collection.library); // validate the library path segment
		const { response } = await this.get(`/${collection.library}/items/${keyOf(key)}/file/view/url`, collection.serverId, signal, true);
		if (response.status === 404) return undefined;
		const href = (await response.text()).trim();
		if (!href || href === "false") return undefined;
		try {
			const url = new URL(href);
			if (url.protocol !== "file:" || url.hostname || url.search || url.hash) throw new Error();
			return fileURLToPath(url);
		} catch {
			throw new Error(`Zotero returned a non-local or invalid file URL for ${key}.`);
		}
	}
}

function connectionPath(rootDir: string, kbId: string): string {
	return join(kbDir(rootDir, kbId), "zotero.json");
}

export function loadZoteroConnection(rootDir: string, kbId: string): ZoteroConnection | undefined {
	try {
		const raw = JSON.parse(readFileSync(connectionPath(rootDir, kbId), "utf8")) as ZoteroConnection;
		if (typeof raw.revision !== "string" || !LIBRARY.test(raw.collection.library) || !KEY.test(raw.collection.key) ||
			!raw.collection.serverId || typeof raw.collection.name !== "string" || !Array.isArray(raw.attachments) ||
			raw.attachments.some((a) => !KEY.test(a.key) || !HASH.test(a.fullHash) || !isAbsolute(a.path) || typeof a.title !== "string") ||
			new Set(raw.attachments.map((a) => a.key)).size !== raw.attachments.length) throw new Error("invalid data");
		return raw;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`Cannot read the Zotero connection for KB ${kbId}. Refusing to change it.`, { cause: err });
	}
}

export function saveZoteroConnection(rootDir: string, kbId: string, collection: ZoteroCollection, attachments: Iterable<ZoteroAttachmentRef>): void {
	atomicWriteJson(connectionPath(rootDir, kbId), { revision: randomUUID(), collection, attachments: [...attachments] } satisfies ZoteroConnection);
}

export function sameZoteroCollection(a: ZoteroCollection, b: ZoteroCollection): boolean {
	return a.library === b.library && a.key === b.key && a.serverId === b.serverId;
}

/** Read the exact bytes used for the hash. Neither this nor extraction writes to Zotero. */
export function readZoteroPdf(path: string) {
	if (!statSync(path).isFile()) throw new Error("Attachment is not a regular file.");
	const file = hashFileSha256(path);
	if (file.bytes.subarray(0, 1024).indexOf("%PDF-") < 0) throw new Error("Attachment is not a readable PDF.");
	return file;
}

export async function previewZoteroRefresh(params: {
	rootDir: string;
	kb: KbMeta;
	client: ZoteroClient;
	collection: ZoteroCollection;
	signal?: AbortSignal;
}): Promise<ZoteroRefreshPlan> {
	const { rootDir, kb, client, signal } = params;
	const previous = loadZoteroConnection(rootDir, kb.id);
	if (previous && !sameZoteroCollection(previous.collection, params.collection)) {
		throw new Error(`KB ${kb.id} is already linked to Zotero collection "${previous.collection.name}".`);
	}
	const { collection, libraryVersion, attachments } = await client.snapshot(params.collection, signal);
	const remaining = new Map(previous?.attachments.map((item) => [item.key, item]));
	const changes: ZoteroChange[] = [];
	for (const item of attachments) {
		signal?.throwIfAborted();
		const old = remaining.get(item.key);
		remaining.delete(item.key);
		const path = await client.attachmentPath(collection, item.key, signal);
		try {
			if (!path) throw new Error("No local file. Download or locate the attachment in Zotero first.");
			const { fullHash } = readZoteroPdf(path);
			const attachment = { key: item.key, title: item.title || basename(path), path, fullHash };
			const source = loadSourceMeta(rootDir, kb.id, fullHash);
			const action = !old ? "add" : old.fullHash !== fullHash ? "replace" : source?.status !== "ready" ? "retry" :
				old.path !== path || old.title !== item.title ? "move" : "unchanged";
			changes.push({ action, attachment });
		} catch (err) {
			const reason = (err as NodeJS.ErrnoException).code === "ENOENT" ? "Not on disk; download or locate the attachment in Zotero." :
				err instanceof Error ? err.message : String(err);
			changes.push({ action: "unavailable", attachment: item, reason });
		}
	}
	for (const attachment of remaining.values()) changes.push({ action: "remove", attachment });
	return { kb, collection, revision: previous?.revision, libraryVersion, changes };
}

// Pi may render the same citation repeatedly. Reuse a digest only while the
// file identity, length and high-resolution change/modify timestamps agree.
const checkedPaths = new Map<string, { stamp: string; hash: string }>();
function fileStamp(path: string): string {
	const stat = statSync(path, { bigint: true });
	if (!stat.isFile()) throw new Error("Attachment is not a regular file.");
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function checkedPdfHash(path: string): string | undefined {
	const stamp = fileStamp(path);
	const cached = checkedPaths.get(path);
	if (cached?.stamp === stamp) return cached.hash;
	const { fullHash } = readZoteroPdf(path);
	if (fileStamp(path) !== stamp) return undefined;
	if (checkedPaths.size >= 128) checkedPaths.delete(checkedPaths.keys().next().value!);
	checkedPaths.set(path, { stamp, hash: fullHash });
	return fullHash;
}

/** Only link to an attachment whose current bytes match the indexed version. */
export function matchingZoteroPath(rootDir: string, kbId: string, fullHash: string): string | undefined {
	try {
		for (const ref of loadZoteroConnection(rootDir, kbId)?.attachments ?? []) {
			if (ref.fullHash !== fullHash) continue;
			try {
				if (checkedPdfHash(ref.path) === fullHash) return ref.path;
			} catch { /* another attachment may contain the same bytes */ }
		}
	} catch { /* corrupted metadata must not make indexed text unreadable */ }
	return undefined;
}
