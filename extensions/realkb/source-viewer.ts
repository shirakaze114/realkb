import { existsSync } from "node:fs";
import { formatSize, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { KbSearchIndex } from "../../src/db.ts";
import {
	formatCitation,
	kbIndexDbPath,
	type KbMeta,
	loadSourcePages,
	type SourceMeta,
} from "../../src/storage.ts";

interface ContentSection {
	pageNumber: number;
	label: string;
	hasUsableText: boolean;
	text: string;
}

interface WrappedLayout {
	width: number;
	lines: string[];
	lineToPage: number[];
	pageStartLine: Map<number, number>;
	pageNumbers: number[];
}

export class SourceContentViewer {
	readonly kb: KbMeta;
	readonly source: SourceMeta;
	readonly rootDir: string;

	private readonly sections: ContentSection[] = [];
	private readonly sourceMode: "pages" | "chunks" | "empty";
	private pendingJumpPage: number | undefined;
	private scrollTop = 0;
	private layout: WrappedLayout | undefined;

	constructor(opts: {
		rootDir: string;
		kb: KbMeta;
		source: SourceMeta;
		initialPage?: number;
	}) {
		this.rootDir = opts.rootDir;
		this.kb = opts.kb;
		this.source = opts.source;
		this.pendingJumpPage = opts.initialPage;

		const pagesData = loadSourcePages(this.rootDir, this.kb.id, this.source.fullHash);
		if (pagesData && pagesData.pages.length > 0) {
			this.sourceMode = "pages";
			for (const pg of pagesData.pages) {
				const text = pg.text.trim()
					? pg.text
					: "(No usable selectable text on this page; consult the original file.)";
				this.sections.push({
					pageNumber: pg.pageNumber,
					label: `Page ${pg.pageNumber} / ${pagesData.pageCount}`,
					hasUsableText: pg.hasUsableText,
					text,
				});
			}
			return;
		}

		const dbPath = kbIndexDbPath(this.rootDir, this.kb.id);
		if (existsSync(dbPath)) {
			const idx = new KbSearchIndex(dbPath);
			try {
				const chunks = idx.getChunksForSource(this.source.fullHash);
				if (chunks.length > 0) {
					this.sourceMode = "chunks";
					for (const ch of chunks) {
						const pLabel =
							ch.pageStart === ch.pageEnd
								? `p.${ch.pageStart}`
								: `pp.${ch.pageStart}-${ch.pageEnd}`;
						this.sections.push({
							pageNumber: ch.pageStart,
							label: `Chunk #${ch.chunkIndex} (${pLabel})`,
							hasUsableText: true,
							text: ch.text,
						});
					}
					return;
				}
			} finally {
				idx.close();
			}
		}

		this.sourceMode = "empty";
		const details = [
			`Status: ${this.source.status}`,
			this.source.failingStep ? `Failing step: ${this.source.failingStep}` : "",
			this.source.error ? `Error: ${this.source.error}` : "",
			`${this.source.objectRelPath === undefined ? "Zotero PDF indexed from" : "Original path"}: ${this.source.originalPath}`,
			"",
			"No extracted page text or indexed chunks are stored for this source yet.",
		]
			.filter((l, i, arr) => l !== "" || (i > 0 && arr[i - 1] !== ""))
			.join("\n");

		this.sections.push({
			pageNumber: 1,
			label: "Status",
			hasUsableText: false,
			text: details,
		});
	}

	private buildLayout(width: number, th: Theme): WrappedLayout {
		const safeWidth = Math.max(20, width);
		if (this.layout && this.layout.width === safeWidth) {
			return this.layout;
		}

		const lines: string[] = [];
		const lineToPage: number[] = [];
		const pageStartLine = new Map<number, number>();
		const pageNumbers: number[] = [];

		const showSectionHeaders = this.sections.length > 1 || this.sourceMode === "chunks";
		const ruleWidth = Math.max(8, Math.min(safeWidth, 68));

		for (let i = 0; i < this.sections.length; i++) {
			const sec = this.sections[i];
			if (!pageStartLine.has(sec.pageNumber)) {
				pageStartLine.set(sec.pageNumber, lines.length);
				pageNumbers.push(sec.pageNumber);
			}

			if (showSectionHeaders) {
				if (i > 0) {
					lines.push("");
					lineToPage.push(sec.pageNumber);
				}
				const cit = formatCitation(this.kb.id, this.source.shortHash, sec.pageNumber);
				const tag = `── ${sec.label} ${cit} `;
				const fill = "─".repeat(Math.max(2, ruleWidth - tag.length));
				lines.push(truncateToWidth(th.fg("accent", `${tag}${fill}`), safeWidth));
				lineToPage.push(sec.pageNumber);
			}

			const rawLines = sec.text.replace(/\r\n?/g, "\n").split("\n");
			for (const raw of rawLines) {
				if (raw.trim() === "") {
					lines.push("");
					lineToPage.push(sec.pageNumber);
					continue;
				}
				const wrapped = wrapTextWithAnsi(raw, safeWidth);
				if (wrapped.length === 0) {
					lines.push("");
					lineToPage.push(sec.pageNumber);
				} else {
					for (const wl of wrapped) {
						lines.push(wl);
						lineToPage.push(sec.pageNumber);
					}
				}
			}
		}

		if (lines.length === 0) {
			lines.push(th.fg("dim", "(empty document)"));
			lineToPage.push(1);
			pageStartLine.set(1, 0);
			pageNumbers.push(1);
		}

		this.layout = {
			width: safeWidth,
			lines,
			lineToPage,
			pageStartLine,
			pageNumbers,
		};
		return this.layout;
	}

	private applyPendingJump(layout: WrappedLayout, viewportRows: number): void {
		if (this.pendingJumpPage === undefined) return;
		const target = this.pendingJumpPage;
		this.pendingJumpPage = undefined;
		const exact = layout.pageStartLine.get(target);
		let row = exact;
		if (row === undefined && layout.pageNumbers.length > 0) {
			// Find nearest page <= target
			let nearest = layout.pageNumbers[0];
			for (const p of layout.pageNumbers) {
				if (p <= target) nearest = p;
			}
			row = layout.pageStartLine.get(nearest) ?? 0;
		}
		const maxTop = Math.max(0, layout.lines.length - Math.max(1, viewportRows));
		this.scrollTop = Math.max(0, Math.min(maxTop, row ?? 0));
	}

	scrollBy(delta: number, viewportRows: number, width: number, th: Theme): void {
		const layout = this.buildLayout(width, th);
		this.applyPendingJump(layout, viewportRows);
		const maxTop = Math.max(0, layout.lines.length - Math.max(1, viewportRows));
		if (delta === -Infinity) {
			this.scrollTop = 0;
		} else if (delta === Infinity) {
			this.scrollTop = maxTop;
		} else {
			this.scrollTop = Math.max(0, Math.min(maxTop, this.scrollTop + delta));
		}
	}

	jumpPageDelta(delta: -1 | 1, viewportRows: number, width: number, th: Theme): number | undefined {
		const layout = this.buildLayout(width, th);
		this.applyPendingJump(layout, viewportRows);
		if (layout.pageNumbers.length <= 1) return undefined;
		const curPage = layout.lineToPage[Math.min(this.scrollTop, layout.lineToPage.length - 1)] ?? 1;
		const idx = layout.pageNumbers.indexOf(curPage);
		const nextIdx = Math.max(0, Math.min(layout.pageNumbers.length - 1, (idx >= 0 ? idx : 0) + delta));
		const nextPage = layout.pageNumbers[nextIdx];
		const targetLine = layout.pageStartLine.get(nextPage) ?? 0;
		const maxTop = Math.max(0, layout.lines.length - Math.max(1, viewportRows));
		this.scrollTop = Math.max(0, Math.min(maxTop, targetLine));
		return nextPage;
	}

	currentPage(width: number, viewportRows: number, th: Theme): number {
		const layout = this.buildLayout(width, th);
		this.applyPendingJump(layout, viewportRows);
		return layout.lineToPage[Math.min(this.scrollTop, layout.lineToPage.length - 1)] ?? 1;
	}

	currentCitation(width: number, viewportRows: number, th: Theme): string {
		if (this.sourceMode === "empty") {
			return formatCitation(this.kb.id, this.source.shortHash);
		}
		const page = this.currentPage(width, viewportRows, th);
		return formatCitation(this.kb.id, this.source.shortHash, page);
	}

	renderView(
		innerWidth: number,
		totalRows: number,
		th: Theme,
	): { titleRight: string; rows: string[] } {
		const contentW = Math.max(20, innerWidth - 2);
		const headerRows = 3;
		const bodyRows = Math.max(1, totalRows - headerRows);

		const layout = this.buildLayout(contentW, th);
		this.applyPendingJump(layout, bodyRows);

		const maxTop = Math.max(0, layout.lines.length - bodyRows);
		this.scrollTop = Math.max(0, Math.min(maxTop, this.scrollTop));

		const curPage = layout.lineToPage[Math.min(this.scrollTop, layout.lineToPage.length - 1)] ?? 1;
		const totalPages = Math.max(this.source.pageCount || 1, layout.pageNumbers.length || 1);
		const cit = formatCitation(this.kb.id, this.source.shortHash, this.sourceMode === "empty" ? undefined : curPage);
		const ext = this.source.sourceType ?? "pdf";

		const header1 = ` ${th.fg("accent", th.bold(cit))} ${th.bold(this.source.originalFilename)} ${th.fg("dim", `· KB ${this.kb.id} "${this.kb.name}"`)}`;
		const header2 = th.fg(
			"dim",
			` ${ext} · page ${curPage}/${totalPages} · ${this.source.chunkCount ?? 0} chunks · ${formatSize(this.source.fileSize)} · line ${this.scrollTop + 1}-${Math.min(layout.lines.length, this.scrollTop + bodyRows)}/${layout.lines.length}`,
		);
		const sep = th.fg("borderMuted", ` ${"─".repeat(Math.max(4, innerWidth - 2))}`);

		const rows: string[] = [header1, header2, sep];
		const slice = layout.lines.slice(this.scrollTop, this.scrollTop + bodyRows);
		for (const l of slice) {
			rows.push(` ${l}`);
		}
		while (rows.length < totalRows) {
			rows.push("");
		}

		const titleRight = th.fg("dim", `p.${curPage}/${totalPages} · viewer `);
		return { titleRight, rows };
	}
}
