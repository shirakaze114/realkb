import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	copyToClipboard,
	formatSize,
	type ExtensionCommandContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Input,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
	type Keybinding,
	type KeyId,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { loadConfig, summaryModelLabel } from "../../src/config.ts";
import {
	removeSourceFromKb,
	searchConnectedKbs,
	type SearchExecutionResult,
	type SearchResultPassage,
} from "../../src/engine.ts";
import {
	formatDuration,
	formatJobOutcomeSummary,
	formatJobProgressShort,
	type ImportJob,
	type ImportJobManager,
	spinnerFrame,
} from "../../src/import-jobs.ts";
import type { SessionStateManager } from "../../src/session-state.ts";
import {
	cleanupUnreferencedObjects,
	createKb,
	deleteKb,
	formatCitation,
	inspectImportPaths,
	type KbMeta,
	listKbs,
	listSourcesInKb,
	loadSourceMeta,
	objectPdfPath,
	renameKb,
	type SourceMeta,
} from "../../src/storage.ts";
import { SourceContentViewer } from "./source-viewer.ts";
import { createPiSummarizer } from "./summarizer.ts";

export interface OverlayKeys {
	matches(data: string, keybinding: Keybinding): boolean;
}

type ActiveTab = "kbs" | "jobs";
type KbFocusPane = "kbs" | "sources" | "search";

interface KbSearchState {
	kbId: string;
	query: string;
	searching: boolean;
	error?: string;
	result?: SearchExecutionResult;
	selectedIdx: number;
	listTop: number;
	abortController?: AbortController;
}

type PromptState =
	| {
			kind: "input";
			mode: "create-kb" | "rename-kb" | "import-path" | "search-kb";
			label: string;
			input: Input;
			kbId?: string;
	  }
	| {
			kind: "confirm";
			label: string;
			onConfirm: () => Promise<void> | void;
	  };

const OVERLAY_HEIGHT = 0.9;
/** top border + title + header separator + footer + bottom border */
const FRAME_ROWS = 5;
const KB_RIGHT_HEADER_ROWS = 3;
const JOB_RIGHT_HEADER_ROWS = 3;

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

function stripMatchingQuotes(raw: string): string {
	const s = raw.trim();
	if (s.length >= 2) {
		if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
			return s.slice(1, -1).trim();
		}
	}
	return s;
}

function expandHome(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/") || p.startsWith("~\\")) {
		return join(homedir(), p.slice(2));
	}
	return p;
}

function setInputToEnd(input: Input, value: string): void {
	input.setValue(value);
	input.handleInput("\x05");
}

function oneLineSnippet(text: string, maxLen = 140): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

function jobStatusIcon(job: ImportJob, th: Theme, now = Date.now()): string {
	switch (job.status) {
		case "running":
			return th.fg("accent", spinnerFrame(now));
		case "completed":
			return th.fg("success", "✓");
		case "stopped":
			return th.fg("warning", "■");
		case "failed":
		default:
			return th.fg("error", "✗");
	}
}

function sourceStatusIcon(src: SourceMeta, th: Theme): string {
	if (src.status === "ready") return th.fg("success", "✓");
	if (src.status === "failed") return th.fg("error", "✗");
	return th.fg("warning", "⋯");
}

export class RealkbManageOverlay implements Component, Focusable {
	readonly capturesViewportInput = true;
	private tab: ActiveTab = "kbs";
	private focusPane: KbFocusPane = "kbs";

	private kbs: KbMeta[] = [];
	private sourcesByKb = new Map<string, SourceMeta[]>();
	private selectedKbIdx = 0;
	private selectedKbId: string | undefined;
	private kbListTop = 0;

	private selectedSourceIdx = 0;
	private selectedSourceHash: string | undefined;
	private sourceListTop = 0;

	private kbSearch: KbSearchState | undefined;
	private viewer: SourceContentViewer | undefined;

	private selectedJobIdx = 0;
	private selectedJobId: string | undefined;
	private jobListTop = 0;
	private pausedJobLog: { id: string; lines: string[]; top: number } | undefined;

	private leftW = 0;
	private lastInnerW = 80;
	private tab1HitEnd = 0;
	private tab2HitStart = 0;
	private tab2HitEnd = 0;

	private flash = "";
	private flashIsError = false;
	private prompt: PromptState | undefined;
	private _focused = false;

	private readonly ctx: ExtensionCommandContext;
	private readonly rootDir: string;
	private readonly sessionState: SessionStateManager;
	private readonly jobManager: ImportJobManager;
	private readonly persistSessionState: () => void;
	private readonly onRefreshStatus: () => void;
	private readonly tui: TUI;
	private readonly th: Theme;
	private readonly kb: OverlayKeys;
	private readonly done: () => void;
	private readonly offJobs: () => void;
	private readonly ticker: ReturnType<typeof setInterval>;

	constructor(opts: {
		ctx: ExtensionCommandContext;
		rootDir: string;
		sessionState: SessionStateManager;
		jobManager: ImportJobManager;
		persistSessionState: () => void;
		onRefreshStatus: () => void;
		tui: TUI;
		theme: Theme;
		kb: OverlayKeys;
		done: () => void;
	}) {
		this.ctx = opts.ctx;
		this.rootDir = opts.rootDir;
		this.sessionState = opts.sessionState;
		this.jobManager = opts.jobManager;
		this.persistSessionState = opts.persistSessionState;
		this.onRefreshStatus = opts.onRefreshStatus;
		this.tui = opts.tui;
		this.th = opts.theme;
		this.kb = opts.kb;
		this.done = opts.done;

		this.refreshData();
		this.offJobs = this.jobManager.onChange(() => {
			this.refreshData();
			this.tui.requestRender();
		});
		this.ticker = setInterval(() => {
			if (this.jobManager.runningJobs().length > 0 || this.kbSearch?.searching) {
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
		if (this.prompt?.kind === "input") {
			this.prompt.input.focused = value;
		}
	}

	private setFlash(msg: string, isError = false): void {
		this.flash = msg;
		this.flashIsError = isError;
	}

	private refreshData(): void {
		this.kbs = listKbs(this.rootDir);
		this.sourcesByKb.clear();
		for (const k of this.kbs) {
			this.sourcesByKb.set(k.id, listSourcesInKb(this.rootDir, k.id));
		}
		this.currentKb();
		this.currentSource();
		this.currentJob();
	}

	private currentKb(): KbMeta | undefined {
		if (this.kbs.length === 0) {
			this.selectedKbIdx = 0;
			this.selectedKbId = undefined;
			return undefined;
		}
		const at = this.selectedKbId ? this.kbs.findIndex((k) => k.id === this.selectedKbId) : -1;
		this.selectedKbIdx = Math.max(0, Math.min(this.kbs.length - 1, at >= 0 ? at : this.selectedKbIdx));
		const cur = this.kbs[this.selectedKbIdx];
		this.selectedKbId = cur?.id;
		return cur;
	}

	private clearKbSearch(): void {
		this.kbSearch?.abortController?.abort();
		this.kbSearch = undefined;
		if (this.focusPane === "search") {
			this.focusPane = this.currentSources().length > 0 ? "sources" : "kbs";
		}
	}

	private selectKb(index: number): void {
		if (this.kbs.length === 0) {
			this.selectedKbIdx = 0;
			this.selectedKbId = undefined;
			return;
		}
		const prevId = this.selectedKbId;
		this.selectedKbIdx = Math.max(0, Math.min(this.kbs.length - 1, index));
		this.selectedKbId = this.kbs[this.selectedKbIdx]?.id;
		if (this.selectedKbId !== prevId) {
			this.clearKbSearch();
			this.selectedSourceIdx = 0;
			this.selectedSourceHash = undefined;
			this.sourceListTop = 0;
			if (this.currentSources().length === 0) {
				this.focusPane = "kbs";
			}
		}
	}

	private currentSources(): SourceMeta[] {
		const kb = this.currentKb();
		return kb ? (this.sourcesByKb.get(kb.id) ?? []) : [];
	}

	private currentSource(): SourceMeta | undefined {
		const list = this.currentSources();
		if (list.length === 0) {
			this.selectedSourceIdx = 0;
			this.selectedSourceHash = undefined;
			return undefined;
		}
		const at = this.selectedSourceHash
			? list.findIndex((s) => s.fullHash === this.selectedSourceHash)
			: -1;
		this.selectedSourceIdx = Math.max(0, Math.min(list.length - 1, at >= 0 ? at : this.selectedSourceIdx));
		const cur = list[this.selectedSourceIdx];
		this.selectedSourceHash = cur?.fullHash;
		return cur;
	}

	private selectSource(index: number): void {
		const list = this.currentSources();
		if (list.length === 0) {
			this.selectedSourceIdx = 0;
			this.selectedSourceHash = undefined;
			return;
		}
		this.selectedSourceIdx = Math.max(0, Math.min(list.length - 1, index));
		this.selectedSourceHash = list[this.selectedSourceIdx]?.fullHash;
	}

	private currentSearchHit(): SearchResultPassage | undefined {
		const hits = this.kbSearch?.result?.hits ?? [];
		if (!this.kbSearch || hits.length === 0) return undefined;
		this.kbSearch.selectedIdx = Math.max(0, Math.min(hits.length - 1, this.kbSearch.selectedIdx));
		return hits[this.kbSearch.selectedIdx];
	}

	private selectSearchHit(index: number): void {
		const hits = this.kbSearch?.result?.hits ?? [];
		if (!this.kbSearch || hits.length === 0) return;
		this.kbSearch.selectedIdx = Math.max(0, Math.min(hits.length - 1, index));
	}

	private jobs(): ImportJob[] {
		return this.jobManager.list().toReversed();
	}

	private currentJob(list = this.jobs()): ImportJob | undefined {
		if (list.length === 0) {
			this.selectedJobIdx = 0;
			this.selectedJobId = undefined;
			return undefined;
		}
		const at = this.selectedJobId ? list.findIndex((j) => j.id === this.selectedJobId) : -1;
		this.selectedJobIdx = Math.max(0, Math.min(list.length - 1, at >= 0 ? at : this.selectedJobIdx));
		const cur = list[this.selectedJobIdx];
		this.selectedJobId = cur?.id;
		return cur;
	}

	private selectJob(index: number): void {
		const list = this.jobs();
		if (list.length === 0) {
			this.selectedJobIdx = 0;
			this.selectedJobId = undefined;
			return;
		}
		this.selectedJobIdx = Math.max(0, Math.min(list.length - 1, index));
		this.selectedJobId = list[this.selectedJobIdx]?.id;
	}

	private totalBodyRows(): number {
		return Math.max(8, Math.min(30, Math.floor(this.tui.terminal.rows * OVERLAY_HEIGHT) - FRAME_ROWS));
	}

	private activeBodyRows(): number {
		return this.prompt?.kind === "input" ? Math.max(6, this.totalBodyRows() - 1) : this.totalBodyRows();
	}

	private viewerViewportRows(): number {
		return Math.max(1, this.activeBodyRows() - 3);
	}

	private viewerContentWidth(): number {
		return Math.max(20, this.lastInnerW - 2);
	}

	private jobLogRoom(): number {
		return Math.max(1, this.activeBodyRows() - JOB_RIGHT_HEADER_ROWS);
	}

	private jobLogView(job: ImportJob): { lines: string[]; top: number; maxTop: number } {
		if (this.pausedJobLog?.id !== job.id) this.pausedJobLog = undefined;
		const lines = this.pausedJobLog?.lines ?? (job.logs.length > 0 ? job.logs : ["(waiting for output…)"]);
		const maxTop = Math.max(0, lines.length - this.jobLogRoom());
		const top = this.pausedJobLog ? Math.min(this.pausedJobLog.top, maxTop) : maxTop;
		return { lines, top, maxTop };
	}

	private scrollJobLog(job: ImportJob, delta: number): void {
		const { lines, top, maxTop } = this.jobLogView(job);
		const next = Math.max(0, Math.min(maxTop, top + delta));
		this.pausedJobLog = next < maxTop ? { id: job.id, lines, top: next } : undefined;
	}

	private toggleJobFollow(job: ImportJob): void {
		if (this.pausedJobLog) {
			this.pausedJobLog = undefined;
			return;
		}
		const { lines, top } = this.jobLogView(job);
		this.pausedJobLog = { id: job.id, lines, top };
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

	private toggleConnection(kb: KbMeta): void {
		if (this.sessionState.isConnected(kb.id)) {
			this.sessionState.disconnect([kb.id]);
			this.setFlash(`Disconnected ${kb.id} ("${kb.name}")`);
		} else {
			this.sessionState.connect([kb.id]);
			this.setFlash(`Connected ${kb.id} ("${kb.name}")`);
		}
		this.persistSessionState();
		this.onRefreshStatus();
	}

	private openSourceViewer(kb: KbMeta, source: SourceMeta, initialPage?: number): void {
		this.viewer = new SourceContentViewer({
			rootDir: this.rootDir,
			kb,
			source,
			initialPage,
		});
	}

	private openInputPrompt(
		mode: "create-kb" | "rename-kb" | "import-path" | "search-kb",
		label: string,
		initialValue = "",
		kbId?: string,
	): void {
		const input = new Input();
		if (initialValue) setInputToEnd(input, initialValue);
		input.focused = this._focused;
		input.onEscape = () => {
			this.prompt = undefined;
			this.tui.requestRender();
		};
		input.onSubmit = (raw) => {
			this.prompt = undefined;
			void this.handleInputSubmit(mode, raw, kbId);
		};
		this.prompt = { kind: "input", mode, label, input, kbId };
		this.setFlash("");
	}

	private async runKbSearch(kb: KbMeta, query: string): Promise<void> {
		const readyCount = (this.sourcesByKb.get(kb.id) ?? []).filter((s) => s.status === "ready").length;
		if (readyCount === 0) {
			this.setFlash(`KB ${kb.id} has no ready indexed sources to search.`, true);
			this.tui.requestRender();
			return;
		}

		this.kbSearch?.abortController?.abort();
		const abortController = new AbortController();
		const state: KbSearchState = {
			kbId: kb.id,
			query,
			searching: true,
			selectedIdx: 0,
			listTop: 0,
			abortController,
		};
		this.kbSearch = state;
		this.focusPane = "search";
		this.tui.requestRender();

		try {
			const res = await searchConnectedKbs({
				query,
				connectedKbIds: [kb.id],
				filterKbIds: [kb.id],
				limit: 20,
				rootDir: this.rootDir,
				signal: abortController.signal,
			});
			if (this.kbSearch !== state || abortController.signal.aborted) return;
			state.searching = false;
			state.result = res;
			state.selectedIdx = 0;
			state.listTop = 0;
		} catch (err) {
			if (this.kbSearch !== state || abortController.signal.aborted) return;
			state.searching = false;
			state.error = err instanceof Error ? err.message : String(err);
		}
		this.tui.requestRender();
	}

	private async handleInputSubmit(
		mode: "create-kb" | "rename-kb" | "import-path" | "search-kb",
		raw: string,
		kbId?: string,
	): Promise<void> {
		const trimmed = raw.trim();
		if (!trimmed) {
			if (mode === "search-kb") {
				this.clearKbSearch();
			}
			this.tui.requestRender();
			return;
		}
		try {
			if (mode === "create-kb") {
				const created = await createKb(trimmed, this.rootDir);
				this.sessionState.connect([created.id]);
				this.persistSessionState();
				this.onRefreshStatus();
				this.selectedKbId = created.id;
				this.focusPane = "kbs";
				this.refreshData();
				this.setFlash(`Created and connected KB ${created.id} ("${created.name}")`);
			} else if (mode === "rename-kb" && kbId) {
				const updated = await renameKb(kbId, trimmed, this.rootDir);
				this.refreshData();
				this.setFlash(`Renamed KB ${updated.id} to "${updated.name}"`);
			} else if (mode === "import-path" && kbId) {
				const kb = this.kbs.find((k) => k.id === kbId);
				if (!kb) return;
				const cleanedPath = expandHome(stripMatchingQuotes(trimmed));
				this.startImportWithInspection(kb, [cleanedPath]);
			} else if (mode === "search-kb" && kbId) {
				const kb = this.kbs.find((k) => k.id === kbId);
				if (!kb) return;
				await this.runKbSearch(kb, trimmed);
				return;
			}
		} catch (err) {
			this.setFlash(err instanceof Error ? err.message : String(err), true);
		}
		this.tui.requestRender();
	}

	private startImportWithInspection(
		kb: KbMeta,
		paths: string[],
		allowExt?: string[],
	): void {
		const inspection = inspectImportPaths(paths, this.ctx.cwd, allowExt);
		if (inspection.missingPaths.length > 0) {
			this.setFlash(`Path not found: ${inspection.missingPaths.join(", ")}`, true);
			return;
		}
		if (inspection.unexpectedFiles.length > 0) {
			const allAllowableText =
				!allowExt &&
				inspection.unexpectedFiles.every((u) => u.reason.includes("pass allow_ext"));
			if (allAllowableText) {
				this.prompt = {
					kind: "confirm",
					label: `Directory contains ${inspection.unexpectedFiles.length} .md/.txt file(s). Include them (allow_ext)? [y/N]`,
					onConfirm: () => {
						this.startImportWithInspection(kb, paths, ["md", "txt"]);
					},
				};
				return;
			}
			const first = inspection.unexpectedFiles[0];
			this.setFlash(
				`Refused mixed directory: ${first.filePath} (${first.reason})`,
				true,
			);
			return;
		}
		if (inspection.validPdfFiles.length === 0) {
			this.setFlash("No importable .pdf, .md, or .txt files found.", true);
			return;
		}

		if (!this.sessionState.isConnected(kb.id)) {
			this.sessionState.connect([kb.id]);
			this.persistSessionState();
		}
		const cfg = loadConfig(this.rootDir);
		const job = this.jobManager.startJob({
			kb,
			paths,
			allowExt,
			validFileCount: inspection.validPdfFiles.length,
			cwd: this.ctx.cwd,
			rootDir: this.rootDir,
			config: cfg,
			summarize: createPiSummarizer(cfg.summary, this.ctx.modelRegistry),
			background: true,
		});
		this.onRefreshStatus();
		this.selectedJobId = job.id;
		this.setFlash(
			`Started ${job.id} (${inspection.validPdfFiles.length} file(s) → KB ${kb.id}). Press Tab for Jobs.`,
		);
	}

	private handleConfirmInput(data: string): void {
		if (this.prompt?.kind !== "confirm") return;
		const p = this.prompt;
		if (matchesKey(data, "escape") || data === "n" || data === "N") {
			this.prompt = undefined;
			this.setFlash("Cancelled");
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "enter") || data === "y" || data === "Y") {
			this.prompt = undefined;
			void Promise.resolve(p.onConfirm())
				.catch((err) => {
					this.setFlash(err instanceof Error ? err.message : String(err), true);
				})
				.finally(() => {
					this.refreshData();
					this.tui.requestRender();
				});
		}
	}

	private handleViewerInput(data: string, is: (id: Keybinding) => boolean): void {
		const viewer = this.viewer;
		if (!viewer) return;
		const vpRows = this.viewerViewportRows();
		const width = this.viewerContentWidth();

		if (is("tui.select.cancel") || matchesKey(data, "backspace") || data === "q") {
			this.viewer = undefined;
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
		if (this.prompt) {
			if (this.prompt.kind === "input") {
				this.prompt.input.handleInput(data);
				this.tui.requestRender();
				return;
			}
			this.handleConfirmInput(data);
			return;
		}

		const is = (id: Keybinding) => this.kb.matches(data, id);
		this.setFlash("");

		if (this.viewer) {
			this.handleViewerInput(data, is);
			this.tui.requestRender();
			return;
		}

		if (data === "\t") {
			this.tab = this.tab === "kbs" ? "jobs" : "kbs";
			this.tui.requestRender();
			return;
		}
		if (data === "1") {
			this.tab = "kbs";
			this.tui.requestRender();
			return;
		}
		if (data === "2") {
			this.tab = "jobs";
			this.tui.requestRender();
			return;
		}

		if (this.tab === "jobs") {
			this.handleJobsInput(data, is);
		} else {
			this.handleKbsInput(data, is);
		}
		this.tui.requestRender();
	}

	private handleJobsInput(data: string, is: (id: Keybinding) => boolean): void {
		const job = this.currentJob();
		if (is("tui.select.cancel") || data === "q") {
			this.close();
			return;
		}
		const delta = this.scrollDelta(data, this.jobLogRoom());
		if (delta !== undefined) {
			if (job) this.scrollJobLog(job, delta);
			return;
		}
		if (is("tui.select.up")) {
			this.selectJob(this.selectedJobIdx - 1);
		} else if (is("tui.select.down")) {
			this.selectJob(this.selectedJobIdx + 1);
		} else if (is("tui.select.confirm")) {
			if (job) this.toggleJobFollow(job);
		} else if (job && data === "k") {
			if (job.status === "running") {
				this.jobManager.stopJob(job.id);
				this.setFlash(`Stopping ${job.id}…`);
			} else {
				this.setFlash(`${job.id} is already ${job.status}`);
			}
		} else if (data === "x") {
			const cleared = this.jobManager.clearFinished();
			this.setFlash(cleared > 0 ? `Cleared ${cleared} finished job(s)` : "No finished jobs to clear");
		}
	}

	private handleKbsInput(data: string, is: (id: Keybinding) => boolean): void {
		const kb = this.currentKb();
		const src = this.currentSource();
		const sources = this.currentSources();

		if (data === "q") {
			this.close();
			return;
		}
		if (is("tui.select.cancel")) {
			if (this.focusPane === "search" || this.kbSearch) {
				this.clearKbSearch();
				return;
			}
			if (this.focusPane === "sources") {
				this.focusPane = "kbs";
				return;
			}
			this.close();
			return;
		}

		if (data === " ") {
			if (kb) this.toggleConnection(kb);
			return;
		}

		// Search within the currently selected KB
		if ((data === "/" || data === "s") && kb) {
			const prevQuery = this.kbSearch?.kbId === kb.id ? this.kbSearch.query : "";
			this.openInputPrompt(
				"search-kb",
				`Search KB ${kb.id} ("${kb.name}"):`,
				prevQuery,
				kb.id,
			);
			return;
		}

		if (this.focusPane === "search" && this.kbSearch && kb) {
			const hit = this.currentSearchHit();
			if (is("tui.select.up")) {
				this.selectSearchHit(this.kbSearch.selectedIdx - 1);
				return;
			}
			if (is("tui.select.down")) {
				this.selectSearchHit(this.kbSearch.selectedIdx + 1);
				return;
			}
			if (matchesKey(data, "left")) {
				this.clearKbSearch();
				return;
			}
			if (is("tui.select.confirm") && hit) {
				const hitSource =
					(this.sourcesByKb.get(kb.id) ?? []).find((s) => s.fullHash === hit.fullHash) ??
					loadSourceMeta(this.rootDir, kb.id, hit.fullHash);
				if (!hitSource) {
					this.setFlash(`Source ${hit.shortHash} is no longer on disk.`, true);
					return;
				}
				this.openSourceViewer(kb, hitSource, hit.evidencePages[0] ?? hit.pageStart);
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
			return;
		}

		if (is("tui.select.up")) {
			if (this.focusPane === "sources") {
				this.selectSource(this.selectedSourceIdx - 1);
			} else {
				this.selectKb(this.selectedKbIdx - 1);
			}
			return;
		}
		if (is("tui.select.down")) {
			if (this.focusPane === "sources") {
				this.selectSource(this.selectedSourceIdx + 1);
			} else {
				this.selectKb(this.selectedKbIdx + 1);
			}
			return;
		}

		if (is("tui.select.confirm")) {
			if (this.focusPane === "kbs" && kb && sources.length > 0) {
				this.focusPane = "sources";
				this.currentSource();
			} else if (this.focusPane === "sources" && kb && src) {
				this.openSourceViewer(kb, src);
			}
			return;
		}
		if (matchesKey(data, "right")) {
			if (this.focusPane === "kbs" && kb && sources.length > 0) {
				this.focusPane = "sources";
				this.currentSource();
			}
			return;
		}
		if (matchesKey(data, "left")) {
			if (this.focusPane === "sources") {
				this.focusPane = "kbs";
			}
			return;
		}

		if (data === "n") {
			this.openInputPrompt("create-kb", "New KB name:");
			return;
		}
		if (data === "e" && kb) {
			this.openInputPrompt("rename-kb", `Rename KB ${kb.id}:`, kb.name, kb.id);
			return;
		}
		if (data === "i" && kb) {
			const cfg = loadConfig(this.rootDir);
			const endpoint = cfg.embedding.endpoint.trim() || "(unconfigured endpoint)";
			const summaryNotice = cfg.summary.mode === "model" ? ` · summary: ${summaryModelLabel(cfg.summary)}` : "";
			this.openInputPrompt(
				"import-path",
				`Import path → KB ${kb.id} (sends text to ${endpoint}${summaryNotice}):`,
				"",
				kb.id,
			);
			return;
		}
		if (data === "c") {
			this.prompt = {
				kind: "confirm",
				label: "Remove unreferenced files in objects/ (not used by any KB)? [y/N]",
				onConfirm: async () => {
					const res = await cleanupUnreferencedObjects(this.rootDir);
					this.setFlash(
						`Cleanup: removed ${res.deletedCount} file(s) (${formatSize(res.deletedBytes)} freed), retained ${res.retainedCount}`,
					);
				},
			};
			return;
		}

		if (data === "r" && this.focusPane === "sources" && kb && src) {
			if (src.status === "ready") {
				this.setFlash(`"${src.originalFilename}" is already ready.`);
				return;
			}
			if (src.objectRelPath === undefined) {
				this.setFlash(`Retry Zotero attachments with /realkb zotero refresh ${kb.id}.`);
				return;
			}
			const stored = objectPdfPath(this.rootDir, src.fullHash);
			const retryPath = existsSync(src.originalPath)
				? src.originalPath
				: existsSync(stored)
					? stored
					: undefined;
			if (!retryPath) {
				this.setFlash(`Cannot retry "${src.originalFilename}": source file not found.`, true);
				return;
			}
			this.startImportWithInspection(kb, [retryPath]);
			return;
		}

		if (data === "p" && this.focusPane === "sources" && kb && src) {
			const cit = formatCitation(kb.id, src.shortHash);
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

		if (data === "d" || matchesKey(data, "delete")) {
			if (this.focusPane === "sources" && kb && src) {
				const cit = formatCitation(kb.id, src.shortHash);
				this.prompt = {
					kind: "confirm",
					label: `Remove "${src.originalFilename}" (${cit}) from KB ${kb.id}? (objects/ kept) [y/N]`,
					onConfirm: async () => {
						await removeSourceFromKb(kb.id, src.fullHash, this.rootDir);
						this.refreshData();
						if (this.currentSources().length === 0) {
							this.focusPane = "kbs";
						}
						this.setFlash(`Removed ${cit} from KB ${kb.id}`);
					},
				};
				return;
			}
			if (this.focusPane === "kbs" && kb) {
				const count = sources.length;
				this.prompt = {
					kind: "confirm",
					label: `Delete KB ${kb.id} "${kb.name}" (${count} source(s))? (ID never reused; objects/ kept) [y/N]`,
					onConfirm: async () => {
						if (this.sessionState.isConnected(kb.id)) {
							this.sessionState.disconnect([kb.id]);
							this.persistSessionState();
							this.onRefreshStatus();
						}
						this.clearKbSearch();
						await deleteKb(kb.id, this.rootDir);
						this.refreshData();
						this.setFlash(`Deleted KB ${kb.id} ("${kb.name}")`);
					},
				};
			}
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.prompt) return undefined;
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
			if (this.tab === "jobs") {
				const job = this.currentJob();
				if (overLeft) this.selectJob(this.selectedJobIdx + delta);
				else if (job) this.scrollJobLog(job, event.wheelDelta ?? delta);
			} else if (overLeft) {
				this.selectKb(this.selectedKbIdx + delta);
			} else if (this.focusPane === "search" && this.kbSearch) {
				this.selectSearchHit(this.kbSearch.selectedIdx + delta);
			} else {
				this.selectSource(this.selectedSourceIdx + delta);
			}
			this.tui.requestRender();
			return { handled: true };
		}

		if (event.type !== "click" || event.button !== "left") return undefined;
		// Title bar is row y = 1
		if (event.y === 1) {
			if (event.x >= 1 && event.x <= this.tab1HitEnd) {
				this.tab = "kbs";
				this.tui.requestRender();
				return { handled: true };
			}
			if (event.x >= this.tab2HitStart && event.x <= this.tab2HitEnd) {
				this.tab = "jobs";
				this.tui.requestRender();
				return { handled: true };
			}
			return undefined;
		}

		// Body rows start below top border (0), title (1), separator (2)
		const row = event.y - 3;
		const bodyRows = this.activeBodyRows();
		if (row < 0 || row >= bodyRows) return undefined;

		if (this.tab === "jobs") {
			if (!overLeft) return undefined;
			const idx = this.jobListTop + row;
			if (idx < this.jobs().length) {
				this.selectJob(idx);
				this.tui.requestRender();
				return { handled: true };
			}
			return undefined;
		}

		if (overLeft) {
			this.focusPane = "kbs";
			const idx = this.kbListTop + row;
			if (idx < this.kbs.length) {
				this.selectKb(idx);
				this.tui.requestRender();
				return { handled: true };
			}
			return undefined;
		}

		// Right pane in KBs tab
		const srcRow = row - KB_RIGHT_HEADER_ROWS;
		if (this.focusPane === "search" && this.kbSearch?.result) {
			if (srcRow >= 0) {
				const idx = this.kbSearch.listTop + Math.floor(srcRow / 2);
				if (idx >= 0 && idx < this.kbSearch.result.hits.length) {
					this.selectSearchHit(idx);
					this.tui.requestRender();
					return { handled: true };
				}
			}
			return undefined;
		}

		if (srcRow >= 0) {
			const idx = this.sourceListTop + Math.floor(srcRow / 2);
			const sources = this.currentSources();
			if (idx >= 0 && idx < sources.length) {
				this.focusPane = "sources";
				this.selectSource(idx);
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
		this.kbSearch?.abortController?.abort();
		this.offJobs();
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

		const bodyRows = this.activeBodyRows();
		const jobs = this.jobs();
		const runningCount = jobs.filter((j) => j.status === "running").length;
		const connectedCount = this.kbs.filter((k) => this.sessionState.isConnected(k.id)).length;

		const tab1Text = `[1] KBs (${this.kbs.length})`;
		const tab2Text = runningCount > 0 ? `[2] Jobs (${runningCount} running)` : `[2] Jobs (${jobs.length})`;
		const tab1Styled =
			this.tab === "kbs" ? th.fg("accent", th.bold(tab1Text)) : th.fg("dim", tab1Text);
		const tab2Styled =
			this.tab === "jobs" ? th.fg("accent", th.bold(tab2Text)) : th.fg("dim", tab2Text);

		const prefixTitle = ` ${th.bold("realkb")} · `;
		this.tab1HitEnd = 1 + visibleWidth(prefixTitle) + visibleWidth(tab1Text);
		this.tab2HitStart = this.tab1HitEnd + 2;
		this.tab2HitEnd = this.tab2HitStart + visibleWidth(tab2Text);

		const titleLeft = `${prefixTitle}${tab1Styled}  ${tab2Styled}`;

		const out: string[] = [];
		out.push(border(`╭${"─".repeat(inner)}╮`));

		if (this.viewer) {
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

			let footerText: string;
			if (this.flash) {
				footerText = th.fg(this.flashIsError ? "error" : "accent", ` ${this.flash}`);
			} else {
				const full =
					" ↑↓/pg scroll · ←/→ prev/next page · g/G top/bottom · p copy ref · esc/q back";
				const short = " ↑↓/pg scroll · ←/→ page · p ref · esc back";
				footerText = th.fg("dim", visibleWidth(full) <= inner ? full : short);
			}
			out.push(border("│") + pad(footerText, inner) + border("│"));
			out.push(border(`╰${"─".repeat(inner)}╯`));
			return out;
		}

		const leftW = Math.min(38, Math.max(20, Math.floor(inner * 0.36)));
		const rightW = inner - leftW - 1;
		this.leftW = leftW;

		let titleRight = "";
		if (this.tab === "kbs") {
			const paneTag =
				this.focusPane === "search"
					? "pane: search"
					: this.focusPane === "sources"
						? "pane: sources"
						: "pane: kbs";
			titleRight = th.fg("dim", `${connectedCount} connected · ${paneTag} `);
		} else {
			const curJob = this.currentJob(jobs);
			if (!curJob) {
				titleRight = th.fg("dim", "no jobs ");
			} else if (!this.pausedJobLog) {
				titleRight = th.fg("dim", "following ");
			} else {
				const { lines, top } = this.jobLogView(curJob);
				const shown = lines.slice(top, top + this.jobLogRoom());
				titleRight = th.fg(
					"warning",
					shown.length
						? `paused · ${top + 1}-${top + shown.length}/${lines.length} `
						: "paused ",
				);
			}
		}

		const { left, right } =
			this.tab === "kbs"
				? this.renderKbsTab(leftW, rightW, bodyRows)
				: this.renderJobsTab(jobs, leftW, rightW, bodyRows);

		const gap = inner - visibleWidth(titleLeft) - visibleWidth(titleRight);
		out.push(
			border("│") +
				(gap > 0 ? `${titleLeft}${" ".repeat(gap)}${titleRight}` : pad(titleLeft, inner)) +
				border("│"),
		);
		out.push(
			border("├") +
				border("─".repeat(leftW)) +
				border("┬") +
				border("─".repeat(rightW)) +
				border("┤"),
		);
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

		// Footer (inline prompt / confirm / flash / key hints)
		if (this.prompt?.kind === "input") {
			out.push(
				border("│") +
					pad(` ${th.fg("accent", this.prompt.label)} ${th.fg("dim", "(Enter submit · Esc cancel)")}`, inner) +
					border("│"),
			);
			const inputLine = this.prompt.input.render(Math.max(10, inner - 2))[0] ?? "";
			out.push(border("│") + pad(` ${inputLine}`, inner) + border("│"));
		} else if (this.prompt?.kind === "confirm") {
			out.push(
				border("│") +
					pad(` ${th.fg("warning", this.prompt.label)}`, inner) +
					border("│"),
			);
		} else {
			let footerText: string;
			if (this.flash) {
				footerText = th.fg(this.flashIsError ? "error" : "accent", ` ${this.flash}`);
			} else if (this.tab === "jobs") {
				const full =
					" ↑↓ job · shift+↑↓ pgup/dn scroll · enter follow · k stop · x clear · tab kbs · esc close";
				const short = " ↑↓ job · pg scroll · ⏎ follow · k stop · x clear · tab · esc";
				footerText = th.fg("dim", visibleWidth(full) <= inner ? full : short);
			} else if (this.focusPane === "search") {
				const full =
					" ↑↓ hit · ⏎ view content · / new search · p copy ref · esc/← sources · tab jobs";
				const short = " ↑↓ hit · ⏎ view · / search · p ref · esc back";
				footerText = th.fg("dim", visibleWidth(full) <= inner ? full : short);
			} else if (this.focusPane === "sources") {
				const full =
					" ↑↓ source · ⏎ view content · ←/esc kbs · / search KB · r retry · d remove · p ref · tab jobs";
				const short = " ↑↓ src · ⏎ view · ← kbs · / search · r retry · d rm · p ref";
				footerText = th.fg("dim", visibleWidth(full) <= inner ? full : short);
			} else {
				const full =
					" ↑↓ kb · space conn · ⏎/→ sources · / search KB · n new · e rename · i import · d del · c clean · tab jobs";
				const short =
					" ↑↓ · space conn · ⏎ src · / search · n new · e ren · i imp · d del · tab";
				footerText = th.fg("dim", visibleWidth(full) <= inner ? full : short);
			}
			out.push(border("│") + pad(footerText, inner) + border("│"));
		}

		out.push(border(`╰${"─".repeat(inner)}╯`));
		return out;
	}

	private renderKbsTab(
		leftW: number,
		rightW: number,
		rows: number,
	): { left: string[]; right: string[] } {
		const th = this.th;
		const curKb = this.currentKb();

		// Keep selected KB inside window
		if (this.kbs.length === 0) {
			this.kbListTop = 0;
		} else {
			this.kbListTop = Math.max(
				0,
				Math.min(this.kbListTop, Math.max(0, this.kbs.length - rows), this.selectedKbIdx),
			);
			if (this.selectedKbIdx >= this.kbListTop + rows) {
				this.kbListTop = this.selectedKbIdx - rows + 1;
			}
		}

		const left: string[] = [];
		if (this.kbs.length === 0) {
			left.push(th.fg("dim", " (no knowledge bases)"));
			left.push(th.fg("dim", " press n to create one"));
		} else {
			for (const kb of this.kbs.slice(this.kbListTop, this.kbListTop + rows)) {
				const isSel = kb.id === curKb?.id;
				const connected = this.sessionState.isConnected(kb.id);
				const srcs = this.sourcesByKb.get(kb.id) ?? [];
				const failedCount = srcs.filter((s) => s.status !== "ready").length;
				const dot = connected ? th.fg("success", "●") : th.fg("dim", "○");
				const countPart =
					failedCount > 0
						? th.fg("warning", ` (${srcs.length}, ${failedCount}!)`)
						: th.fg("dim", ` (${srcs.length})`);
				const prefix = isSel
					? th.fg(this.focusPane === "kbs" ? "accent" : "muted", "▶ ")
					: "  ";
				const nameText =
					isSel && this.focusPane === "kbs"
						? th.fg("accent", `${kb.id} ${kb.name}`)
						: `${kb.id} ${kb.name}`;
				left.push(truncateToWidth(`${prefix}${dot} ${nameText}${countPart}`, leftW));
			}
		}

		const right: string[] = [];
		if (!curKb) {
			right.push(th.fg("dim", " Select or create a knowledge base."));
			return { left, right };
		}

		const connected = this.sessionState.isConnected(curKb.id);
		const sources = this.currentSources();
		const readyCount = sources.filter((s) => s.status === "ready").length;
		const failedCount = sources.length - readyCount;
		const badge = connected
			? th.fg("success", "[connected]")
			: th.fg("dim", "[disconnected]");

		// Search mode inside this KB
		if (this.kbSearch && this.kbSearch.kbId === curKb.id) {
			return {
				left,
				right: this.renderKbSearchRightPane(curKb, badge, this.kbSearch, rightW, rows),
			};
		}

		right.push(` ${th.bold(`KB ${curKb.id} "${curKb.name}"`)}  ${badge}`);
		right.push(
			th.fg(
				"dim",
				` ${readyCount} ready · ${failedCount} failed · ${curKb.updatedAt.slice(0, 10)} · [/] search KB`,
			),
		);
		right.push(th.fg("borderMuted", ` ${"─".repeat(Math.max(4, rightW - 2))}`));

		const curSrc = this.currentSource();
		const showDetailFooter = Boolean(curSrc && rows >= 10);
		const detailRows = showDetailFooter ? 3 : 0;
		const listRoom = Math.max(2, rows - KB_RIGHT_HEADER_ROWS - detailRows);
		const visibleSourceSlots = Math.max(1, Math.floor(listRoom / 2));

		if (sources.length === 0) {
			right.push(th.fg("dim", " (no sources imported yet — press i to import)"));
		} else {
			this.sourceListTop = Math.max(
				0,
				Math.min(
					this.sourceListTop,
					Math.max(0, sources.length - visibleSourceSlots),
					this.selectedSourceIdx,
				),
			);
			if (this.selectedSourceIdx >= this.sourceListTop + visibleSourceSlots) {
				this.sourceListTop = this.selectedSourceIdx - visibleSourceSlots + 1;
			}

			const visible = sources.slice(
				this.sourceListTop,
				this.sourceListTop + visibleSourceSlots,
			);
			for (const src of visible) {
				const isSel = curSrc?.fullHash === src.fullHash;
				const active = isSel && this.focusPane === "sources";
				const marker = active ? th.fg("accent", "▸") : isSel ? th.fg("dim", "•") : " ";
				const icon = sourceStatusIcon(src, th);
				const cit = formatCitation(curKb.id, src.shortHash);
				const title = active
					? th.fg("accent", `${cit} ${src.originalFilename}`)
					: `${th.fg("dim", cit)} ${src.originalFilename}`;
				right.push(` ${marker} ${icon} ${title}`);

				const ext = src.sourceType ?? "pdf";
				const meta =
					src.status === "ready"
						? `${ext} · ${src.usableTextPages}/${src.pageCount} pp · ${src.chunkCount ?? 0} ch · ${src.figureCount} fig · ${formatSize(src.fileSize)}`
						: `${ext} · ${src.status}${src.failingStep ? ` at ${src.failingStep}` : ""}${src.error ? `: ${src.error}` : ""}`;
				const metaStyled =
					src.status === "failed" ? th.fg("error", `     ${meta}`) : th.fg("dim", `     ${meta}`);
				right.push(metaStyled);
			}

			if (showDetailFooter && curSrc) {
				while (right.length < rows - detailRows) right.push("");
				right.push(th.fg("borderMuted", ` ${"─".repeat(Math.max(4, rightW - 2))}`));
				const referenced = curSrc.objectRelPath === undefined;
				right.push(th.fg("dim", referenced ? " Zotero PDF reference (no local copy in realkb)" : ` Stored: ${objectPdfPath(this.rootDir, curSrc.fullHash)}`));
				right.push(th.fg("dim", ` ${referenced ? "Indexed from" : "Origin"}: ${curSrc.originalPath}`));
			}
		}

		return { left, right };
	}

	private renderKbSearchRightPane(
		curKb: KbMeta,
		badge: string,
		search: KbSearchState,
		rightW: number,
		rows: number,
	): string[] {
		const th = this.th;
		const right: string[] = [];

		right.push(` ${th.bold(`KB ${curKb.id} "${curKb.name}"`)}  ${badge}`);
		if (search.searching) {
			right.push(
				` ${th.fg("accent", spinnerFrame())} Search: ${th.bold(`"${search.query}"`)} ${th.fg("dim", "· searching…")}`,
			);
			right.push(th.fg("borderMuted", ` ${"─".repeat(Math.max(4, rightW - 2))}`));
			right.push(th.fg("dim", " Querying hybrid vector + BM25 index… (Esc to cancel)"));
			return right;
		}

		if (search.error) {
			right.push(
				` ${th.fg("error", "✗")} Search: ${th.bold(`"${search.query}"`)} ${th.fg("dim", "· [/] retry · esc clear")}`,
			);
			right.push(th.fg("borderMuted", ` ${"─".repeat(Math.max(4, rightW - 2))}`));
			right.push(th.fg("error", ` ${search.error}`));
			return right;
		}

		const res = search.result;
		const hits = res?.hits ?? [];
		const modeTag = res?.degradedToKeywordOnly ? th.fg("warning", "keyword-only") : th.fg("success", "hybrid");
		right.push(
			` ${th.fg("accent", "🔍")} "${search.query}" · ${hits.length} hit(s) (${modeTag}) ${th.fg("dim", "· [/] new · esc clear")}`,
		);
		right.push(th.fg("borderMuted", ` ${"─".repeat(Math.max(4, rightW - 2))}`));

		if (hits.length === 0) {
			right.push(th.fg("dim", " (no matching passages found — press / to try another query)"));
			return right;
		}

		const curHit = this.currentSearchHit();
		const showPreviewFooter = Boolean(curHit && rows >= 10);
		const previewRows = showPreviewFooter ? 3 : 0;
		const listRoom = Math.max(2, rows - KB_RIGHT_HEADER_ROWS - previewRows);
		const visibleSlots = Math.max(1, Math.floor(listRoom / 2));

		search.listTop = Math.max(
			0,
			Math.min(search.listTop, Math.max(0, hits.length - visibleSlots), search.selectedIdx),
		);
		if (search.selectedIdx >= search.listTop + visibleSlots) {
			search.listTop = search.selectedIdx - visibleSlots + 1;
		}

		for (const hit of hits.slice(search.listTop, search.listTop + visibleSlots)) {
			const isSel = hit === curHit;
			const marker = isSel ? th.fg("accent", "▸") : " ";
			const cit = hit.citations[0] ?? hit.documentCitation;
			const pageRange =
				hit.pageStart === hit.pageEnd ? `p.${hit.pageStart}` : `pp.${hit.pageStart}-${hit.pageEnd}`;
			const title = isSel
				? th.fg("accent", `${cit} ${hit.filename} (${pageRange})`)
				: `${th.fg("dim", cit)} ${hit.filename} ${th.fg("dim", `(${pageRange})`)}`;
			right.push(` ${marker} ${title}`);
			right.push(th.fg("dim", `    ${oneLineSnippet(hit.text, Math.max(20, rightW - 6))}`));
		}

		if (showPreviewFooter && curHit) {
			while (right.length < rows - previewRows) right.push("");
			right.push(th.fg("borderMuted", ` ${"─".repeat(Math.max(4, rightW - 2))}`));
			const cit = curHit.citations[0] ?? curHit.documentCitation;
			right.push(
				th.fg(
					"dim",
					` ${cit} · score ${curHit.score.toFixed(4)} · Enter to open page ${curHit.evidencePages[0] ?? curHit.pageStart}`,
				),
			);
			right.push(` ${oneLineSnippet(curHit.text, Math.max(20, rightW - 3))}`);
		}

		return right;
	}

	private renderJobsTab(
		jobs: ImportJob[],
		leftW: number,
		rightW: number,
		rows: number,
	): { left: string[]; right: string[] } {
		const th = this.th;
		const now = Date.now();
		const cur = this.currentJob(jobs);

		if (jobs.length === 0) {
			this.jobListTop = 0;
		} else {
			this.jobListTop = Math.max(
				0,
				Math.min(this.jobListTop, Math.max(0, jobs.length - rows), this.selectedJobIdx),
			);
			if (this.selectedJobIdx >= this.jobListTop + rows) {
				this.jobListTop = this.selectedJobIdx - rows + 1;
			}
		}

		const left: string[] = [];
		if (jobs.length === 0) {
			left.push(th.fg("dim", " (no import jobs in session)"));
		} else {
			for (const j of jobs.slice(this.jobListTop, this.jobListTop + rows)) {
				const icon = jobStatusIcon(j, th, now);
				const label = `${j.id} → KB ${j.kb.id} (${j.totalFiles})`;
				const isSel = j === cur;
				left.push(isSel ? th.fg("accent", `▶ ${icon} ${label}`) : `  ${icon} ${label}`);
			}
		}

		const right: string[] = [];
		if (!cur) {
			right.push(th.fg("dim", " Start an import via realkb_import or press i in [1] KBs."));
			return { left, right };
		}

		const dur = formatDuration((cur.endedAt ?? now) - cur.startedAt);
		right.push(
			` ${th.bold(`${cur.id} ${cur.status}`)} · KB ${cur.kb.id} ("${cur.kb.name}") · ${dur}`,
		);
		const summaryLine =
			cur.status === "running"
				? formatJobProgressShort(cur)
				: formatJobOutcomeSummary(cur, now);
		right.push(th.fg("dim", ` ${summaryLine}`));
		right.push(th.fg("borderMuted", ` ${"─".repeat(Math.max(4, rightW - 2))}`));

		const { lines, top } = this.jobLogView(cur);
		const shown = lines.slice(top, top + this.jobLogRoom());
		for (const l of shown) {
			right.push(` ${l}`);
		}

		return { left, right };
	}
}

export async function openManageOverlay(opts: {
	ctx: ExtensionCommandContext;
	rootDir: string;
	sessionState: SessionStateManager;
	jobManager: ImportJobManager;
	persistSessionState: () => void;
	onRefreshStatus: () => void;
}): Promise<void> {
	const { ctx, rootDir, sessionState, jobManager, persistSessionState, onRefreshStatus } = opts;
	if (!ctx.hasUI || ctx.mode !== "tui") {
		const kbs = listKbs(rootDir);
		if (kbs.length === 0) {
			ctx.ui.notify("realkb: no knowledge bases exist yet.", "info");
			return;
		}
		const connected = new Set(sessionState.getConnectedKbs());
		const lines = kbs.map((k) => {
			const srcs = listSourcesInKb(rootDir, k.id);
			return `• ${k.id} "${k.name}" [${connected.has(k.id) ? "connected" : "disconnected"}] — ${srcs.length} source(s)`;
		});
		ctx.ui.notify(`realkb knowledge bases (${kbs.length}):\n${lines.join("\n")}`, "info");
		return;
	}

	await ctx.ui.custom<void>(
		(tui, theme, kb, done) =>
			new RealkbManageOverlay({
				ctx,
				rootDir,
				sessionState,
				jobManager,
				persistSessionState,
				onRefreshStatus,
				tui,
				theme,
				kb,
				done,
			}),
		{
			overlay: true,
			overlayOptions: { width: "90%", maxHeight: "90%", anchor: "center" },
		},
	);
}
