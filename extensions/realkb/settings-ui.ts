import {
	type ExtensionCommandContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Input,
	matchesKey,
	SettingsList,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
	type SettingItem,
	type SettingsListTheme,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
	type ApprovalMode,
	configFilePath,
	embeddingFingerprint,
	loadConfig,
	maskSecret,
	normalizeEndpoint,
	type RealkbConfig,
	type SummaryConfig,
	saveConfig,
	summaryModelLabel,
} from "../../src/config.ts";
import { Embedder } from "../../src/embedder.ts";
import type { SessionStateManager } from "../../src/session-state.ts";

function setInputToEnd(input: Input, value: string): void {
	input.setValue(value);
	input.handleInput("\x05");
}

class InputSubmenu implements Component, Focusable {
	private readonly input = new Input();
	private readonly theme: Theme;
	private readonly label: string;
	private readonly help: string;
	private readonly secret: boolean;
	private readonly validate: (v: string) => string | undefined;
	private readonly onSave: (v: string) => string;
	private readonly done: (displayValue?: string) => void;
	private error: string | undefined;
	private _focused = false;

	constructor(opts: {
		theme: Theme;
		label: string;
		help?: string;
		value: string;
		secret?: boolean;
		validate?: (v: string) => string | undefined;
		onSave: (v: string) => string;
		done: (displayValue?: string) => void;
	}) {
		this.theme = opts.theme;
		this.label = opts.label;
		this.help = opts.help ?? "";
		this.secret = opts.secret ?? false;
		this.validate = opts.validate ?? (() => undefined);
		this.onSave = opts.onSave;
		this.done = opts.done;
		if (!this.secret) {
			setInputToEnd(this.input, opts.value);
		}
		this.input.focused = true;
		this.input.onSubmit = (raw) => {
			const trimmed = raw.trim();
			if (this.secret && trimmed === "") {
				this.done(undefined);
				return;
			}
			const err = this.validate(trimmed);
			if (err) {
				this.error = err;
				return;
			}
			const nextDisplay = this.onSave(trimmed);
			this.done(nextDisplay);
		};
		this.input.onEscape = () => this.done(undefined);
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	render(width: number): string[] {
		const t = this.theme;
		const out: string[] = [
			truncateToWidth(t.fg("accent", t.bold(this.label)), width),
		];
		if (this.help) {
			for (const l of wrapTextWithAnsi(t.fg("muted", this.help), width)) {
				out.push(l);
			}
		}
		out.push(...this.input.render(width));
		if (this.error) {
			out.push(truncateToWidth(t.fg("error", this.error), width));
		}
		out.push(
			truncateToWidth(
				t.fg(
					"dim",
					this.secret
						? "Enter save (empty keeps current, '-' clears) · Esc cancel"
						: "Enter save · Esc cancel",
				),
				width,
			),
		);
		return out;
	}

	handleInput(data: string): void {
		this.error = undefined;
		this.input.handleInput(data);
	}

	invalidate(): void {
		this.input.invalidate();
	}
}

class TestEmbeddingSubmenu implements Component {
	private readonly theme: Theme;
	private readonly tui: TUI;
	private readonly cfg: RealkbConfig;
	private readonly done: () => void;
	private readonly ac = new AbortController();
	private status: "running" | "ok" | "error" = "running";
	private lines: string[] = [];

	constructor(theme: Theme, tui: TUI, cfg: RealkbConfig, done: () => void) {
		this.theme = theme;
		this.tui = tui;
		this.cfg = cfg;
		this.done = done;
		this.lines = [theme.fg("accent", "Calling /v1/embeddings connectivity test…")];
		void this.run();
	}

	private async run(): Promise<void> {
		const t0 = Date.now();
		try {
			const embedder = new Embedder(this.cfg);
			const [vec] = await embedder.embedTexts(
				["realkb embedding connectivity test"],
				"document",
				this.ac.signal,
			);
			const ms = Date.now() - t0;
			const preview = Array.from(vec.slice(0, 4))
				.map((x) => x.toFixed(4))
				.join(", ");
			this.status = "ok";
			this.lines = [
				this.theme.fg("success", `✓ Embedding API OK in ${ms}ms`),
				`Endpoint: ${normalizeEndpoint(this.cfg.embedding.endpoint)}/v1/embeddings`,
				`Model: ${this.cfg.embedding.model} (${vec.length} dims)`,
				`Fingerprint: ${embedder.fingerprint}`,
				`Vector sample: [${preview}, …]`,
			];
		} catch (err) {
			if (this.ac.signal.aborted) return;
			this.status = "error";
			this.lines = [
				this.theme.fg("error", "✗ Embedding API check failed"),
				err instanceof Error ? err.message : String(err),
			];
		}
		this.tui.requestRender();
	}

	render(width: number): string[] {
		const t = this.theme;
		const out: string[] = [truncateToWidth(t.fg("accent", t.bold("Test Embedding API")), width), ""];
		for (const line of this.lines) {
			for (const wrapped of wrapTextWithAnsi(line, width)) {
				out.push(wrapped);
			}
		}
		out.push(
			"",
			truncateToWidth(
				t.fg("dim", this.status === "running" ? "Esc cancel" : "Enter or Esc to return"),
				width,
			),
		);
		return out;
	}

	handleInput(data: string): void {
		if (
			matchesKey(data, "escape") ||
			(this.status !== "running" && (matchesKey(data, "enter") || data === " "))
		) {
			this.ac.abort();
			this.done();
		}
	}

	invalidate(): void {}
}

class ConfirmActionSubmenu implements Component {
	private readonly theme: Theme;
	private readonly title: string;
	private readonly body: string;
	private readonly onConfirm: () => string;
	private readonly done: (displayValue?: string) => void;
	private completedMessage: string | undefined;

	constructor(opts: {
		theme: Theme;
		title: string;
		body: string;
		onConfirm: () => string;
		done: (displayValue?: string) => void;
	}) {
		this.theme = opts.theme;
		this.title = opts.title;
		this.body = opts.body;
		this.onConfirm = opts.onConfirm;
		this.done = opts.done;
	}

	render(width: number): string[] {
		const t = this.theme;
		const out = [truncateToWidth(t.fg("accent", t.bold(this.title)), width), ""];
		if (this.completedMessage) {
			out.push(truncateToWidth(t.fg("success", this.completedMessage), width));
			out.push("", truncateToWidth(t.fg("dim", "Press Enter or Esc to return"), width));
		} else {
			for (const l of wrapTextWithAnsi(this.body, width)) {
				out.push(l);
			}
			out.push("", truncateToWidth(t.fg("dim", "Press y or Enter to confirm · Esc/n to cancel"), width));
		}
		return out;
	}

	handleInput(data: string): void {
		if (this.completedMessage) {
			if (matchesKey(data, "enter") || matchesKey(data, "escape") || data === " ") {
				this.done("none");
			}
			return;
		}
		if (matchesKey(data, "escape") || data === "n" || data === "N") {
			this.done(undefined);
			return;
		}
		if (matchesKey(data, "enter") || data === "y" || data === "Y") {
			this.completedMessage = this.onConfirm();
		}
	}

	invalidate(): void {}
}

export async function openSettingsOverlay(opts: {
	ctx: ExtensionCommandContext;
	rootDir: string;
	sessionState: SessionStateManager;
	persistSessionState: () => void;
	onConfigChange: () => void;
}): Promise<void> {
	const { ctx, rootDir, sessionState, persistSessionState, onConfigChange } = opts;

	await ctx.ui.custom<void>(
		(tui, theme, _kb, done) => {
			let cfg = loadConfig(rootDir);
			const activeOverridesLabel = (): string => {
				const ov = sessionState.getApprovalOverrides();
				const list = [ov.connect ? "connections" : "", ov.import ? "imports" : ""].filter(Boolean);
				return list.length > 0 ? list.join(", ") : "none";
			};

			const save = (next: RealkbConfig): void => {
				cfg = next;
				saveConfig(cfg, rootDir);
				onConfigChange();
			};

			const makeTextSubmenu = (
				label: string,
				help: string,
				getCurrent: () => string,
				validate: (v: string) => string | undefined,
				apply: (v: string) => string,
				secret = false,
			) => {
				return (_cur: string, finish: (selectedValue?: string) => void): Component =>
					new InputSubmenu({
						theme,
						label,
						help,
						value: getCurrent(),
						secret,
						validate,
						onSave: apply,
						done: (val) => {
							finish(val);
							tui.requestRender();
						},
					});
			};

			const items: SettingItem[] = [
				{
					id: "approvalMode",
					label: "Global approval mode",
					description:
						"Ask before agent-initiated KB connections or imports (`ask`), or auto-approve without prompts (`yolo`).",
					currentValue: cfg.approvalMode,
					values: ["ask", "yolo"],
				},
				{
					id: "summary.model",
					label: "Summary model",
					description: "Choose a fixed Pi model to summarize new documents, or turn summaries off. Document excerpts go to the selected provider.",
					currentValue: summaryModelLabel(cfg.summary),
					submenu: (_cur, finish) => {
						const choices: SummaryConfig[] = [
							{ mode: "off" },
							...ctx.modelRegistry.getAvailable().map(({ provider, id }) => ({
								mode: "model" as const, provider, model: id,
							})).sort((a, b) => summaryModelLabel(a).localeCompare(summaryModelLabel(b))),
						];
						return new SettingsList(
							choices.map((choice, i) => ({
								id: String(i),
								label: summaryModelLabel(choice),
								currentValue: summaryModelLabel(cfg.summary) === summaryModelLabel(choice) ? "✓" : "",
								values: [""],
								description: choice.mode === "model"
									? "Send document excerpts to this model for summarization."
									: "Do not generate or search summaries. Original passage search still works.",
							})),
							maxVisible,
							settingsTheme,
							(id) => {
								cfg.summary = choices[Number(id)];
								save(cfg);
								finish(summaryModelLabel(cfg.summary));
							},
							() => finish(),
							{ enableSearch: true },
						);
					},
				},
				{
					id: "embedding.endpoint",
					label: "Embedding endpoint",
					description:
						"OpenAI-compatible base URL (requests POST to <endpoint>/v1/embeddings).",
					currentValue: normalizeEndpoint(cfg.embedding.endpoint) || "(not set)",
					submenu: makeTextSubmenu(
						"Embedding Endpoint",
						"Base URL, e.g. https://api.openai.com/v1 or http://127.0.0.1:8080",
						() => cfg.embedding.endpoint,
						(v) => {
							if (!v) return undefined;
							try {
								new URL(v);
								return undefined;
							} catch {
								return "Enter a valid http(s) URL (or leave empty to clear).";
							}
						},
						(v) => {
							cfg.embedding.endpoint = v;
							save(cfg);
							return normalizeEndpoint(cfg.embedding.endpoint) || "(not set)";
						},
					),
				},
				{
					id: "embedding.model",
					label: "Embedding model",
					description: "Model ID sent in embedding requests (e.g. text-embedding-3-large).",
					currentValue: cfg.embedding.model.trim() || "(not set)",
					submenu: makeTextSubmenu(
						"Embedding Model",
						"Model identifier for both document chunks and search queries.",
						() => cfg.embedding.model,
						() => undefined,
						(v) => {
							cfg.embedding.model = v;
							save(cfg);
							return cfg.embedding.model.trim() || "(not set)";
						},
					),
				},
				{
					id: "embedding.apiKey",
					label: "Embedding API key",
					description:
						"API key or env var reference ($OPENAI_API_KEY or env:OPENAI_API_KEY). Stored with 0600 permissions.",
					currentValue: maskSecret(cfg.embedding.apiKey),
					submenu: makeTextSubmenu(
						"Embedding API Key",
						"Enter a key or $ENV_VAR / env:ENV_VAR. Enter '-' to clear.",
						() => "",
						() => undefined,
						(v) => {
							cfg.embedding.apiKey = v === "-" ? "" : v;
							save(cfg);
							return maskSecret(cfg.embedding.apiKey);
						},
						true,
					),
				},
				{
					id: "embedding.dimensions",
					label: "Embedding dimensions",
					description: "Expected output vector size (32..8192). Changing this starts a new fingerprint.",
					currentValue: String(cfg.embedding.dimensions),
					submenu: makeTextSubmenu(
						"Embedding Dimensions",
						"Integer between 32 and 8192.",
						() => String(cfg.embedding.dimensions),
						(v) => {
							const n = Number.parseInt(v, 10);
							return Number.isInteger(n) && n >= 32 && n <= 8192
								? undefined
								: "Must be an integer between 32 and 8192.";
						},
						(v) => {
							cfg.embedding.dimensions = Number.parseInt(v, 10);
							save(cfg);
							return String(cfg.embedding.dimensions);
						},
					),
				},
				{
					id: "embedding.batchSize",
					label: "Embedding batch size",
					description: "Chunks sent per embedding API call (1..128).",
					currentValue: String(cfg.embedding.batchSize),
					submenu: makeTextSubmenu(
						"Embedding Batch Size",
						"Integer between 1 and 128.",
						() => String(cfg.embedding.batchSize),
						(v) => {
							const n = Number.parseInt(v, 10);
							return Number.isInteger(n) && n >= 1 && n <= 128
								? undefined
								: "Must be an integer between 1 and 128.";
						},
						(v) => {
							cfg.embedding.batchSize = Number.parseInt(v, 10);
							save(cfg);
							return String(cfg.embedding.batchSize);
						},
					),
				},
				{
					id: "embedding.timeoutMs",
					label: "Embedding timeout (ms)",
					description: "Request timeout in milliseconds (1000..300000).",
					currentValue: String(cfg.embedding.timeoutMs),
					submenu: makeTextSubmenu(
						"Embedding Timeout (ms)",
						"Integer between 1000 and 300000 ms.",
						() => String(cfg.embedding.timeoutMs),
						(v) => {
							const n = Number.parseInt(v, 10);
							return Number.isInteger(n) && n >= 1000 && n <= 300_000
								? undefined
								: "Must be an integer between 1000 and 300000.";
						},
						(v) => {
							cfg.embedding.timeoutMs = Number.parseInt(v, 10);
							save(cfg);
							return String(cfg.embedding.timeoutMs);
						},
					),
				},
				{
					id: "embedding.queryInstruction",
					label: "Query instruction prefix",
					description: "Optional prefix prepended to search queries (leave empty for none).",
					currentValue: cfg.embedding.queryInstruction
						? truncateToWidth(cfg.embedding.queryInstruction.replace(/\n/g, "\\n"), 36)
						: "(none)",
					submenu: makeTextSubmenu(
						"Query Instruction Prefix",
						"Prepended to search queries only (not document chunks). Leave empty for none.",
						() => cfg.embedding.queryInstruction.replace(/\n/g, "\\n"),
						() => undefined,
						(v) => {
							cfg.embedding.queryInstruction = v.replace(/\\n/g, "\n");
							save(cfg);
							return cfg.embedding.queryInstruction
								? truncateToWidth(cfg.embedding.queryInstruction.replace(/\n/g, "\\n"), 36)
								: "(none)";
						},
					),
				},
				{
					id: "embedding.test",
					label: "Test embedding API",
					description: "Send a one-sentence request to /v1/embeddings using the saved config above.",
					currentValue: "run",
					submenu: (_cur, finish) =>
						new TestEmbeddingSubmenu(theme, tui, cfg, () => {
							finish(undefined);
							tui.requestRender();
						}),
				},
				{
					id: "resetSessionApprovals",
					label: "Session approval overrides",
					description: "Reset 'don't ask again this session' overrides back to global approvalMode.",
					currentValue: activeOverridesLabel(),
					submenu: (_cur, finish) =>
						new ConfirmActionSubmenu({
							theme,
							title: "Reset Session Approval Overrides",
							body: `Current session overrides: ${activeOverridesLabel()}. Reset them to follow global approvalMode ("${cfg.approvalMode}")?`,
							onConfirm: () => {
								sessionState.resetSessionApprovalOverrides();
								persistSessionState();
								return "Session overrides reset.";
							},
							done: (val) => {
								finish(val);
								tui.requestRender();
							},
						}),
				},
			];

			const settingsTheme: SettingsListTheme = {
				label: (text, selected) => (selected ? theme.fg("accent", text) : text),
				value: (text, selected) => (selected ? theme.fg("accent", text) : theme.fg("muted", text)),
				description: (text) => theme.fg("dim", text),
				cursor: theme.fg("accent", "→ "),
				hint: (text) => theme.fg("dim", text),
			};

			const maxVisible = Math.max(6, Math.min(items.length, Math.floor(tui.terminal.rows * 0.7) - 6));
			const list = new SettingsList(
				items,
				maxVisible,
				settingsTheme,
				(id, newValue) => {
					if (id === "approvalMode" && (newValue === "ask" || newValue === "yolo")) {
						cfg.approvalMode = newValue as ApprovalMode;
						save(cfg);
					}
					tui.requestRender();
				},
				() => done(),
				{ enableSearch: true },
			);

			let _focused = false;
			const submenuObj = () =>
				(list as unknown as { submenuComponent?: Component & Partial<Focusable> }).submenuComponent;

			return {
				capturesViewportInput: true,
				get focused(): boolean {
					return _focused;
				},
				set focused(value: boolean) {
					_focused = value;
					const sub = submenuObj();
					if (sub && "focused" in sub) {
						sub.focused = value;
					}
				},
				render(width: number): string[] {
					const w = Math.max(44, width);
					const inner = w - 2;
					const border = (s: string) => theme.fg("border", s);
					const pad = (s: string) => {
						const c = truncateToWidth(s, inner);
						return c + " ".repeat(Math.max(0, inner - visibleWidth(c)));
					};
					const titleLeft = ` ${theme.fg("accent", theme.bold("realkb config"))}`;
					const fpRight = theme.fg("dim", `fp:${embeddingFingerprint(cfg).slice(0, 18)} `);
					const gap = Math.max(1, inner - visibleWidth(titleLeft) - visibleWidth(fpRight));
					const subLine = theme.fg("dim", ` ${configFilePath(rootDir)}`);

					const body = list.render(inner - 2).map((line) => pad(` ${line}`));
					const out: string[] = [
						border(`╭${"─".repeat(inner)}╮`),
						border("│") + pad(`${titleLeft}${" ".repeat(gap)}${fpRight}`) + border("│"),
						border("│") + pad(subLine) + border("│"),
						border(`├${"─".repeat(inner)}┤`),
						...body.map((line) => border("│") + line + border("│")),
						border(`╰${"─".repeat(inner)}╯`),
					];
					return out;
				},
				invalidate(): void {
					list.invalidate();
				},
				handleInput(data: string): void {
					list.handleInput(data);
					const sub = submenuObj();
					if (sub && "focused" in sub) {
						sub.focused = _focused;
					}
					tui.requestRender();
				},
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					const res = list.handleMouse(event);
					if (res?.handled) tui.requestRender();
					return res;
				},
			};
		},
		{
			overlay: true,
			overlayOptions: { width: "86%", maxHeight: "88%", anchor: "center" },
		},
	);
}
