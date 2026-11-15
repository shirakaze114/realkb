import {
	copyToClipboard,
	type ExtensionCommandContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Input,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
	type Keybinding,
	type KeyId,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { searchConnectedKbs, type SearchExecutionResult, type SearchResultPassage } from "../../src/engine.ts";
import { spinnerFrame } from "../../src/import-jobs.ts";
import type { SessionStateManager } from "../../src/session-state.ts";
import {
	type KbMeta,
	listKbs,
	loadSourceMeta,
} from "../../src/storage.ts";
import { SourceContentViewer } from "./source-viewer.ts";

export interface SearchOverlayKeys {
	matches(data: string, keybinding: Keybinding): boolean;
}

type SearchFocus = "input" | "results";
type ScopeEntry =
	| { kind: "connected" }
	| { kind: "all" }
	| { kind: "kb"; kb: KbMeta };

const OVERLAY_HEIGHT = 0.9;
/** top border + title + search bar + search separator + footer + bottom border */
const SEARCH_FRAME_ROWS = 7;
/** top border + title + header separator + footer + bottom border */
const VIEWER_FRAME_ROWS = 5;
const PREVIEW_HEADER_ROWS = 4;

const SCROLL_KEYS: Array<{
	ids: Keybinding[];
	keys: KeyId[];
	char?: string;
	lines: (room: number) => number;
}> = [
	{ ids: ["tui.altScreen.lineUp"], keys: ["shift+up"], lines: () => -1 },
	{ ids: ["tui.altScreen.lineDown"], keys: ["shift+down"], lines: () => 1 },
	{ ids: ["tui.select.pageUp", "tui.altScreen.pageUp"], keys: [], lines: (room) => -Math.max(1, room - 1) },
	{ ids: ["tui.select.pageDown", "tui.altScreen.pageDown"], keys: [], lines: (room) => Math.max(1, room - 1) },
	{ ids: ["tui.altScreen.halfPageUp"], keys: ["ctrl+u"], lines: (room) => -Math.max(1, room >> 1) },
	{ ids: ["tui.altScreen.halfPageDown"], keys: ["ctrl+d"], lines: (room) => Math.max(1, room >> 1) },
	{ ids: ["tui.altScreen.top"], keys: ["home"], char: "g", lines: () => -Infinity },
	{ ids: ["tui.altScreen.bottom"], keys: ["end"], char: "G", lines: () => Infinity },
];

function setInputToEnd(input: Input, value: string): void {
	input.setValue(value);
	input.handleInput("\x05");
}

function oneLineSnippet(text: string, maxLen = 120): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

export class RealkbSearchOverlay implements Component, Focusable {
	readonly capturesViewportInput = true;

	private readonly rootDir: string;
	private readonly sessionState: SessionStateManager;
	private readonly persistSessionState: () => void;
	private readonly onRefreshStatus: () => void;
	private readonly tui: TUI;
	private readonly th: Theme;
	private readonly kb: SearchOverlayKeys;
	private readonly done: () => void;

	private readonly searchInput: Input;
	private focus: SearchFocus = "input";
	private kbs: KbMeta[] = [];
	private scopes: ScopeEntry[] = [];
	private scopeIdx = 0;

	private searching = false;
	private activeQuery = "";
	private searchError: string | undefined;
	private result: SearchExecutionResult | undefined;
	private selectedIdx = 0;
	private listTop = 0;
	private previewScrollTop = 0;
	private previewLayoutCache: { hitKey: string; width: number; lines: string[] } | undefined;
	private activeAbort: AbortController | undefined;

	private viewer: SourceContentViewer | undefined;

	private leftW = 0;
	private lastInnerW = 80;
	private scopeHitStart = 0;
	private scopeHitEnd = 0;

	private flash = "";
	private flashIsError = false;
	private _focused = false;
	private readonly ticker: ReturnType<typeof setInterval>;

	constructor(opts: {
		rootDir: string;
		sessionState: SessionStateManager;
		persistSessionState: () => void;
		onRefreshStatus: () => void;
		tui: TUI;
		theme: Theme;
		kb: SearchOverlayKeys;
		done: () => void;
		initialQuery?: string;
	}) {
		this.rootDir = opts.rootDir;
		this.sessionState = opts.sessionState;
		this.persistSessionState = opts.persistSessionState;
		this.onRefreshStatus = opts.onRefreshStatus;
		this.tui = opts.tui;
		this.th = opts.theme;
		this.kb = opts.kb;
		this.done = opts.done;

		this.searchInput = new Input({
			placeholder: "Type search query and press Enter…",
			placeholderStyle: (s) => this.th.fg("dim", s),
		});
		this.searchInput.onSubmit = (raw) => {
			void this.executeSearch(raw);
		};
		this.searchInput.onEscape = () => {
			if (this.searching) {
				this.activeAbort?.abort();
				this.searching = false;
				this.setFlash("Search cancelled");
				this.tui.requestRender();
				return;
			}
			this.close();
		};

		this.refreshScopes();
		const initial = opts.initialQuery?.trim() ?? "";
		if (initial) {
			setInputToEnd(this.searchInput, initial);
			void this.executeSearch(initial);
		} else {
			this.focus = "input";
		}

		this.ticker = setInterval(() => {
			if (this.searching) {
				this.tui.requestRender();
			}
		}, 150);
		this.ticker.unref();
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value && this.focus === "input" && !this.viewer;
	}

	private setFlash(msg: string, isError = false): void {
		this.flash = msg;
		this.flashIsError = isError;
	}

	private refreshScopes(): void {
		this.kbs = listKbs(this.rootDir);
		const connectedIds = this.connectedKbIds();
		const scopes: ScopeEntry[] = [];
		if (connectedIds.length > 0) {
			scopes.push({ kind: "connected" });
		}
		scopes.push({ kind: "all" });
		for (const k of this.kbs) {
			scopes.push({ kind: "kb", kb: k });
		}
		this.scopes = scopes;
		this.scopeIdx = Math.max(0, Math.min(this.scopes.length - 1, this.scopeIdx));
	}

	private connectedKbIds(): string[] {
		const existing = new Set(this.kbs.map((k) => k.id));
		return this.sessionState.getConnectedKbs().filter((id) => existing.has(id));
	}

	private currentScope(): ScopeEntry {
		return this.scopes[this.scopeIdx] ?? { kind: "all" };
	}

	private scopeLabel(): string {
		const sc = this.currentScope();
		if (sc.kind === "connected") {
			return `Connected (${this.connectedKbIds().length})`;
		}
		if (sc.kind === "all") {
			return `All KBs (${this.kbs.length})`;
		}
		return `KB ${sc.kb.id} "${sc.kb.name}"`;
	}

	private scopeTargetIds(): string[] {
		const sc = this.currentScope();
		if (sc.kind === "connected") return this.connectedKbIds();
		if (sc.kind === "all") return this.kbs.map((k) => k.id);
		return [sc.kb.id];
	}

	private cycleScope(): void {
		if (this.scopes.length <= 1) return;
		this.scopeIdx = (this.scopeIdx + 1) % this.scopes.length;
		const q = this.searchInput.getValue().trim();
		if (q) {
			void this.executeSearch(q);
		} else {
			this.setFlash(`Scope: ${this.scopeLabel()}`);
		}
	}

	private currentHit(): SearchResultPassage | undefined {
		const hits = this.result?.hits ?? [];
		if (hits.length === 0) return undefined;
		this.selectedIdx = Math.max(0, Math.min(hits.length - 1, this.selectedIdx));
		return hits[this.selectedIdx];
	}

	private selectHit(index: number): void {
		const hits = this.result?.hits ?? [];
		if (hits.length === 0) {
			this.selectedIdx = 0;
			return;
		}
		const next = Math.max(0, Math.min(hits.length - 1, index));
		if (next !== this.selectedIdx) {
			this.selectedIdx = next;
			this.previewScrollTop = 0;
			this.previewLayoutCache = undefined;
		}
	}

	private totalSearchBodyRows(): number {
		return Math.max(8, Math.min(30, Math.floor(this.tui.terminal.rows * OVERLAY_HEIGHT) - SEARCH_FRAME_ROWS));
	}

	private totalViewerBodyRows(): number {
		return Math.max(8, Math.min(30, Math.floor(this.tui.terminal.rows * OVERLAY_HEIGHT) - VIEWER_FRAME_ROWS));
	}

	private viewerViewportRows(): number {
		return Math.max(1, this.totalViewerBodyRows() - 3);
	}

	private viewerContentWidth(): number {
		return Math.max(20, this.lastInnerW - 2);
	}

	private previewRoom(): number {
		return Math.max(1, this.totalSearchBodyRows() - PREVIEW_HEADER_ROWS);
	}

	private buildPreviewLines(hit: SearchResultPassage, rightW: number): string[] {
		const contentW = Math.max(16, rightW - 2);
		const hitKey = `${hit.kbId}:${hit.fullHash}:${hit.chunkIndices.join(",")}:${hit.pageStart}`;
		if (
			this.previewLayoutCache &&
			this.previewLayoutCache.hitKey === hitKey &&
			this.previewLayoutCache.width === contentW
		) {
			return this.previewLayoutCache.lines;
		}
		const lines: string[] = [];
		for (const raw of hit.text.replace(/\r\n?/g, "\n").split("\n")) {
			if (raw.trim() === "") {
				lines.push("");
				continue;
			}
			const wrapped = wrapTextWithAnsi(raw, contentW);
			if (wrapped.length === 0) lines.push("");
			else lines.push(...wrapped);
		}
		this.previewLayoutCache = { hitKey, width: contentW, lines };
		return lines;
	}

	private scrollPreview(delta: number, rightW = Math.max(20, this.lastInnerW - this.leftW - 1)): void {
		const hit = this.currentHit();
		if (!hit) return;
		const lines = this.buildPreviewLines(hit, rightW);
		const maxTop = Math.max(0, lines.length - this.previewRoom());
		if (delta === -Infinity) this.previewScrollTop = 0;
		else if (delta === Infinity) this.previewScrollTop = maxTop;
		else this.previewScrollTop = Math.max(0, Math.min(maxTop, this.previewScrollTop + delta));
	}

	private scrollDelta(data: string, room: number): number | undefined {
		const hit = SCROLL_KEYS.find(
			(k) =>
				k.ids.some((id) => this.kb.matches(data, id)) ||
				k.keys.some((key) => matchesKey(data, key)) ||
				data === k.char,
		);
		return hit?.lines(room);
	}

	private setFocus(next: SearchFocus): void {
		this.focus = next;
		this.searchInput.focused = this._focused && next === "input" && !this.viewer;
	}

	async executeSearch(rawQuery: string): Promise<void> {
		const query = rawQuery.trim();
		if (!query) {
			this.setFlash("Enter a search query first.", true);
			this.tui.requestRender();
			return;
		}
		this.refreshScopes();
		const targetKbIds = this.scopeTargetIds();
		if (targetKbIds.length === 0) {
			this.setFlash("No knowledge bases exist in scope. Create or import a KB first.", true);
			this.tui.requestRender();
			return;
		}

		this.activeAbort?.abort();
		const ac = new AbortController();
		this.activeAbort = ac;
		this.activeQuery = query;
		this.searching = true;
		this.searchError = undefined;
		this.tui.requestRender();

		try {
			const res = await searchConnectedKbs({
				query,
				connectedKbIds: targetKbIds,
				filterKbIds: targetKbIds,
				limit: 20,
				rootDir: this.rootDir,
				signal: ac.signal,
			});
			if (this.activeAbort !== ac || ac.signal.aborted) return;
			this.searching = false;
			this.result = res;
			this.selectedIdx = 0;
			this.listTop = 0;
			this.previewScrollTop = 0;
			this.previewLayoutCache = undefined;
			if (res.hits.length > 0) {
				this.setFocus("results");
			} else {
				this.setFocus("input");
			}
		} catch (err) {
			if (this.activeAbort !== ac || ac.signal.aborted) return;
			this.searching = false;
			this.searchError = err instanceof Error ? err.message : String(err);
			this.setFocus("input");
		}
		this.tui.requestRender();
	}

	private openViewerForHit(hit: SearchResultPassage): void {
		const kb = this.kbs.find((k) => k.id === hit.kbId) ?? {
			id: hit.kbId,
			numericId: Number.parseInt(hit.kbId, 10) || 1,
			name: hit.kbName,
			createdAt: "",
			updatedAt: "",
		};
		const source = loadSourceMeta(this.rootDir, hit.kbId, hit.fullHash);
		if (!source) {
			this.setFlash(`Source ${hit.shortHash} is no longer on disk.`, true);
			return;
		}
		this.viewer = new SourceContentViewer({
			rootDir: this.rootDir,
			kb,
			source,
			initialPage: hit.evidencePages[0] ?? hit.pageStart,
		});
		this.searchInput.focused = false;
	}

	private handleViewerInput(data: string, is: (id: Keybinding) => boolean): void {
		const viewer = this.viewer;
		if (!viewer) return;
		const vpRows = this.viewerViewportRows();
		const width = this.viewerContentWidth();

		if (is("tui.select.cancel") || matchesKey(data, "backspace") || data === "q") {
			this.viewer = undefined;
			this.setFocus("results");
			return;
		}
		const delta = this.scrollDelta(data, vpRows);
		if (delta !== undefined) {
			viewer.scrollBy(delta, vpRows, width, this.th);
			return;
		}
		if (is("tui.select.up") || data === "k") {
			viewer.scrollBy(-1, vpRows, width, this.th);
			return;
		}
		if (is("tui.select.down") || data === "j") {
			viewer.scrollBy(1, vpRows, width, this.th);
			return;
		}
		if (matchesKey(data, "left") || data === "[") {
			const nextPage = viewer.jumpPageDelta(-1, vpRows, width, this.th);
			if (nextPage !== undefined) this.setFlash(`Page ${nextPage}`);
			return;
		}
		if (matchesKey(data, "right") || data === "]") {
			const nextPage = viewer.jumpPageDelta(1, vpRows, width, this.th);
			if (nextPage !== undefined) this.setFlash(`Page ${nextPage}`);
			return;
		}
		if (data === "p") {
			const cit = viewer.currentCitation(width, vpRows, this.th);
			void copyToClipboard(cit).then(
				() => {
					this.setFlash(`Copied ${cit}`);
					this.tui.requestRender();
				},
				() => {
					this.setFlash(cit);
					this.tui.requestRender();
				},
			);
		}
	}

	handleInput(data: string): void {
		const is = (id: Keybinding) => this.kb.matches(data, id);
		this.setFlash("");

		if (this.viewer) {
			this.handleViewerInput(data, is);
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "ctrl+k")) {
			this.cycleScope();
			this.tui.requestRender();
			return;
		}

		if (this.focus === "input") {
			const hits = this.result?.hits ?? [];
			if ((is("tui.select.down") || data === "\t") && hits.length > 0) {
				this.setFocus("results");
				this.tui.requestRender();
				return;
			}
			this.searchInput.handleInput(data);
			this.tui.requestRender();
			return;
		}

		// focus === "results"
		if (is("tui.select.cancel") || data === "q") {
			this.close();
			return;
		}
		if (data === "/" || data === "i" || data === "\t") {
			this.setFocus("input");
			setInputToEnd(this.searchInput, this.searchInput.getValue());
			this.tui.requestRender();
			return;
		}
		if (data === "k") {
			this.cycleScope();
			this.tui.requestRender();
			return;
		}

		const delta = this.scrollDelta(data, this.previewRoom());
		if (delta !== undefined) {
			this.scrollPreview(delta);
			this.tui.requestRender();
			return;
		}
		if (is("tui.select.up")) {
			this.selectHit(this.selectedIdx - 1);
			this.tui.requestRender();
			return;
		}
		if (is("tui.select.down")) {
			this.selectHit(this.selectedIdx + 1);
			this.tui.requestRender();
			return;
		}

		const hit = this.currentHit();
		if (is("tui.select.confirm") && hit) {
			this.openViewerForHit(hit);
			this.tui.requestRender();
			return;
		}
		if (data === "p" && hit) {
			const cit = hit.citations[0] ?? hit.documentCitation;
			void copyToClipboard(cit).then(
				() => {
					this.setFlash(`Copied ${cit}`);
					this.tui.requestRender();
				},
				() => {
					this.setFlash(cit);
					this.tui.requestRender();
				},
			);
			return;
		}
		if (data === "c" && hit) {
			if (this.sessionState.isConnected(hit.kbId)) {
				this.sessionState.disconnect([hit.kbId]);
				this.setFlash(`Disconnected KB ${hit.kbId} ("${hit.kbName}")`);
			} else {
				this.sessionState.connect([hit.kbId]);
				this.setFlash(`Connected KB ${hit.kbId} ("${hit.kbName}")`);
			}
			this.persistSessionState();
			this.onRefreshStatus();
			this.tui.requestRender();
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.viewer) {
			if (event.type === "wheel") {
				const delta = event.wheelDelta ?? 0;
				if (delta !== 0) {
					this.viewer.scrollBy(delta, this.viewerViewportRows(), this.viewerContentWidth(), this.th);
					this.tui.requestRender();
				}
				return { handled: true };
			}
			return undefined;
		}

		const overLeft = event.x <= this.leftW;
		if (event.type === "wheel") {
			const delta = Math.sign(event.wheelDelta ?? 0);
			if (delta === 0) return { handled: true };
			if (overLeft) {
				this.selectHit(this.selectedIdx + delta);
			} else {
				this.scrollPreview(event.wheelDelta ?? delta);
			}
			this.tui.requestRender();
			return { handled: true };
		}

		if (event.type !== "click" || event.button !== "left") return undefined;

		// Title row y = 1 (scope pill)
		if (event.y === 1 && event.x >= this.scopeHitStart && event.x <= this.scopeHitEnd) {
			this.cycleScope();
			this.tui.requestRender();
			return { handled: true };
		}

		// Search input bar row y = 3
		if (event.y === 3) {
			this.setFocus("input");
			this.tui.requestRender();
			return { handled: true };
		}

		// Results body starts at row y = 5
		const row = event.y - 5;
		const bodyRows = this.totalSearchBodyRows();
		if (row < 0 || row >= bodyRows) return undefined;

		if (overLeft && this.result?.hits.length) {
			const idx = this.listTop + Math.floor(row / 2);
			if (idx >= 0 && idx < this.result.hits.length) {
				this.setFocus("results");
				this.selectHit(idx);
				this.tui.requestRender();
				return { handled: true };
			}
		}
		return undefined;
	}

	private close(): void {
		this.dispose();
		this.done();
	}

	dispose(): void {
		this.activeAbort?.abort();
		clearInterval(this.ticker);
	}

	invalidate(): void {}

	render(width: number): string[] {
		const th = this.th;
		const w = Math.max(52, width);
		const inner = w - 2;
		this.lastInnerW = inner;

		const pad = (s: string, n: number) => {
			const c = truncateToWidth(s, n);
			return c + " ".repeat(Math.max(0, n - visibleWidth(c)));
		};
		const border = (s: string) => th.fg("border", s);

		const scopeTag = `[Scope: ${this.scopeLabel()}]`;
		const titlePrefix = ` ${th.bold("realkb search")} · `;
		this.scopeHitStart = 1 + visibleWidth(titlePrefix);
		this.scopeHitEnd = this.scopeHitStart + visibleWidth(scopeTag);
		const titleLeft = `${titlePrefix}${th.fg("accent", scopeTag)}`;

		const out: string[] = [];
		out.push(border(`╭${"─".repeat(inner)}╮`));

		if (this.viewer) {
			const bodyRows = this.totalViewerBodyRows();
			const view = this.viewer.renderView(inner, bodyRows, th);
			const gap = inner - visibleWidth(titleLeft) - visibleWidth(view.titleRight);
			out.push(
				border("│") +
					(gap > 0 ? `${titleLeft}${" ".repeat(gap)}${view.titleRight}` : pad(titleLeft, inner)) +
					border("│"),
			);
			out.push(border(`├${"─".repeat(inner)}┤`));
			for (let i = 0; i < bodyRows; i++) {
				out.push(border("│") + pad(view.rows[i] ?? "", inner) + border("│"));
			}
			out.push(border(`├${"─".repeat(inner)}┤`));
			const footerText = this.flash
				? th.fg(this.flashIsError ? "error" : "accent", ` ${this.flash}`)
				: th.fg(
						"dim",
						visibleWidth(" ↑↓/pg scroll · ←/→ prev/next page · g/G top/bottom · p copy ref · esc/q back") <= inner
							? " ↑↓/pg scroll · ←/→ prev/next page · g/G top/bottom · p copy ref · esc/q back"
							: " ↑↓/pg scroll · ←/→ page · p ref · esc back",
					);
			out.push(border("│") + pad(footerText, inner) + border("│"));
			out.push(border(`╰${"─".repeat(inner)}╯`));
			return out;
		}

		let titleRight = "";
		if (this.searching) {
			titleRight = th.fg("accent", `${spinnerFrame()} searching… `);
		} else if (this.result) {
			const mode = this.result.degradedToKeywordOnly ? "keyword-only" : "hybrid";
			titleRight = th.fg("dim", `${this.result.hits.length} hit(s) · ${mode} `);
		} else {
			titleRight = th.fg("dim", `${this.kbs.length} KB(s) `);
		}

		const gap = inner - visibleWidth(titleLeft) - visibleWidth(titleRight);
		out.push(
			border("│") +
				(gap > 0 ? `${titleLeft}${" ".repeat(gap)}${titleRight}` : pad(titleLeft, inner)) +
				border("│"),
		);

		// Search bar row
		out.push(border(`├${"─".repeat(inner)}┤`));
		const icon = this.focus === "input" ? th.fg("accent", " 🔍 ") : th.fg("dim", " 🔍 ");
		const inputW = Math.max(12, inner - 5);
		const inputLine = this.searchInput.render(inputW)[0] ?? "";
		out.push(border("│") + pad(`${icon}${inputLine}`, inner) + border("│"));

		const leftW = Math.min(44, Math.max(22, Math.floor(inner * 0.4)));
		const rightW = inner - leftW - 1;
		this.leftW = leftW;
		const bodyRows = this.totalSearchBodyRows();

		out.push(
			border("├") +
				border("─".repeat(leftW)) +
				border("┬") +
				border("─".repeat(rightW)) +
				border("┤"),
		);

		const { left, right } = this.renderResultsBody(leftW, rightW, bodyRows);
		for (let i = 0; i < bodyRows; i++) {
			out.push(
				border("│") +
					pad(left[i] ?? "", leftW) +
					border("│") +
					pad(right[i] ?? "", rightW) +
					border("│"),
			);
		}

		out.push(
			border("├") +
				border("─".repeat(leftW)) +
				border("┴") +
				border("─".repeat(rightW)) +
				border("┤"),
		);

		let footerText: string;
		if (this.flash) {
			footerText = th.fg(this.flashIsError ? "error" : "accent", ` ${this.flash}`);
		} else if (this.focus === "input") {
			const full = " Enter search · ctrl+k scope · ↓/tab results · esc close";
			const short = " ⏎ search · ^k scope · ↓ results · esc close";
			footerText = th.fg("dim", visibleWidth(full) <= inner ? full : short);
		} else {
			const full =
				" ↑↓ hit · ⏎ view source · pgup/dn scroll preview · / edit query · k scope · p copy ref · c connect · esc close";
			const short = " ↑↓ hit · ⏎ view · / query · k scope · p ref · c conn · esc";
			footerText = th.fg("dim", visibleWidth(full) <= inner ? full : short);
		}
		out.push(border("│") + pad(footerText, inner) + border("│"));
		out.push(border(`╰${"─".repeat(inner)}╯`));
		return out;
	}

	private renderResultsBody(
		leftW: number,
		rightW: number,
		rows: number,
	): { left: string[]; right: string[] } {
		const th = this.th;
		const left: string[] = [];
		const right: string[] = [];

		if (this.searching) {
			left.push(th.fg("accent", ` ${spinnerFrame()} Searching…`));
			right.push(th.fg("dim", ` Searching "${this.activeQuery}" across ${this.scopeLabel()}…`));
			return { left, right };
		}

		if (this.searchError) {
			left.push(th.fg("error", " Search failed"));
			right.push(th.fg("error", ` ${this.searchError}`));
			return { left, right };
		}

		if (!this.result) {
			left.push(th.fg("dim", " Enter a query above."));
			left.push(th.fg("dim", ` Scope: ${this.scopeLabel()}`));
			right.push(th.bold(" Hybrid KB Search"));
			right.push(th.fg("dim", " Combines vector similarity (sqlite-vec) + BM25 keyword search."));
			right.push(th.fg("dim", " Press ctrl+k (or click Scope) to switch between Connected, All, or one KB."));
			return { left, right };
		}

		const hits = this.result.hits;
		if (hits.length === 0) {
			left.push(th.fg("dim", " (0 matching passages)"));
			right.push(th.fg("dim", ` No passages matched "${this.activeQuery}" in ${this.scopeLabel()}.`));
			if (this.result.degradedReason) {
				right.push(th.fg("warning", ` Note: ${this.result.degradedReason}`));
			}
			return { left, right };
		}

		const visibleSlots = Math.max(1, Math.floor(rows / 2));
		this.listTop = Math.max(
			0,
			Math.min(this.listTop, Math.max(0, hits.length - visibleSlots), this.selectedIdx),
		);
		if (this.selectedIdx >= this.listTop + visibleSlots) {
			this.listTop = this.selectedIdx - visibleSlots + 1;
		}

		const curHit = this.currentHit();
		for (const hit of hits.slice(this.listTop, this.listTop + visibleSlots)) {
			const isSel = hit === curHit;
			const active = isSel && this.focus === "results";
			const marker = active ? th.fg("accent", "▶ ") : isSel ? th.fg("dim", "• ") : "  ";
			const cit = hit.citations[0] ?? hit.documentCitation;
			const title = active
				? th.fg("accent", `${cit} ${hit.filename}`)
				: `${th.fg("dim", cit)} ${hit.filename}`;
			left.push(truncateToWidth(`${marker}${title}`, leftW));
			const pageRange =
				hit.pageStart === hit.pageEnd ? `p.${hit.pageStart}` : `pp.${hit.pageStart}-${hit.pageEnd}`;
			left.push(
				truncateToWidth(
					th.fg("dim", `   ${pageRange} · ${oneLineSnippet(hit.text, Math.max(12, leftW - 12))}`),
					leftW,
				),
			);
		}

		if (curHit) {
			const connected = this.sessionState.isConnected(curHit.kbId);
			const connTag = connected ? th.fg("success", "[connected]") : th.fg("dim", "[disconnected]");
			const cit = curHit.citations[0] ?? curHit.documentCitation;
			right.push(` ${th.fg("accent", th.bold(cit))} ${th.bold(curHit.filename)} ${connTag}`);
			const pageRange =
				curHit.pageStart === curHit.pageEnd
					? `p.${curHit.pageStart}`
					: `pp.${curHit.pageStart}-${curHit.pageEnd}`;
			const ev =
				curHit.evidencePages.length > 0 ? ` · evidence p.${curHit.evidencePages.join(",")}` : "";
			right.push(
				th.fg(
					"dim",
					` KB ${curHit.kbId} "${curHit.kbName}" · ${pageRange}${ev} · score ${curHit.score.toFixed(4)}`,
				),
			);
			if (this.result.degradedReason) {
				right.push(th.fg("warning", ` ${this.result.degradedReason}`));
			} else {
				right.push(th.fg("dim", ` Citations: ${curHit.citations.join(", ")}`));
			}
			right.push(th.fg("borderMuted", ` ${"─".repeat(Math.max(4, rightW - 2))}`));

			const lines = this.buildPreviewLines(curHit, rightW);
			const room = Math.max(1, rows - PREVIEW_HEADER_ROWS);
			const maxTop = Math.max(0, lines.length - room);
			this.previewScrollTop = Math.max(0, Math.min(maxTop, this.previewScrollTop));
			for (const l of lines.slice(this.previewScrollTop, this.previewScrollTop + room)) {
				right.push(` ${l}`);
			}
		}

		return { left, right };
	}
}

export async function openSearchOverlay(opts: {
	ctx: ExtensionCommandContext;
	rootDir: string;
	sessionState: SessionStateManager;
	persistSessionState: () => void;
	onRefreshStatus: () => void;
	initialQuery?: string;
}): Promise<void> {
	const { ctx, rootDir, sessionState, persistSessionState, onRefreshStatus, initialQuery } = opts;

	if (!ctx.hasUI || ctx.mode !== "tui") {
		const q = initialQuery?.trim() ?? "";
		if (!q) {
			ctx.ui.notify("Usage: /realkb search <query>", "warning");
			return;
		}
		const connected = sessionState.getConnectedKbs();
		const targetIds = connected.length > 0 ? connected : listKbs(rootDir).map((k) => k.id);
		if (targetIds.length === 0) {
			ctx.ui.notify("realkb: no knowledge bases exist yet.", "info");
			return;
		}
		const res = await searchConnectedKbs({
			query: q,
			connectedKbIds: targetIds,
			filterKbIds: targetIds,
			limit: 8,
			rootDir,
		});
		if (res.hits.length === 0) {
			ctx.ui.notify(`realkb search "${q}": no matching passages found.`, "info");
			return;
		}
		const lines = res.hits.map(
			(h, idx) =>
				`${idx + 1}. ${h.citations[0] ?? h.documentCitation} ${h.filename} (pp.${h.pageStart}-${h.pageEnd}): ${oneLineSnippet(h.text, 100)}`,
		);
		ctx.ui.notify(`realkb search "${q}" (${res.hits.length} hit(s)):\n${lines.join("\n")}`, "info");
		return;
	}

	await ctx.ui.custom<void>(
		(tui, theme, kb, done) =>
			new RealkbSearchOverlay({
				rootDir,
				sessionState,
				persistSessionState,
				onRefreshStatus,
				tui,
				theme,
				kb,
				done,
				initialQuery,
			}),
		{
			overlay: true,
			overlayOptions: { width: "90%", maxHeight: "90%", anchor: "center" },
		},
	);
}
