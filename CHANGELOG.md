# Changelog

All notable changes to `realkb` will be documented in this file.

## [Unreleased]

### Added
- **`realkb_zotero` agent tool**: Link or refresh a Zotero collection with the same interactive preview and approval as `/realkb zotero`.

## [0.3.0] - 2026-11-27

### Added
- **Zotero Connect**: Link a local Zotero 10+ collection and manually preview and refresh its indexed PDFs. realkb stores references and searchable text without copying PDFs or writing to Zotero; citations link to the matching original version when available.
- **Summary-first search**: Choose a fixed model from Pi in `/realkb config` or turn summaries off. The footer warns when no usable summary model is configured. When enabled, imports index model-generated summaries alongside passages, and `/realkb summaries <kb>` backfills missing summaries. Results still cite original text.
- **Vector rebuild**: `/realkb rebuild-vectors <kb>` regenerates vectors for stored chunks and available summaries with the configured embedding service, atomically replacing the index without calling the old service, regenerating summaries, or re-importing source files.

## [0.2.2] - 2026-11-15

### Added
- **Interactive TUI Manager (`/realkb manage`)**: Two-pane, two-tab overlay (`[1] KBs` and `[2] Jobs`, modeled after `realtasks`) for toggling session connections, creating/renaming/deleting KBs (preserving `state.json` IDs and `objects/`), inspecting/viewing (`Enter`)/importing/retrying/removing sources, running manual hybrid KB search (`/` or `s`), running `objects/` cleanup, and viewing live scrolling import job logs (`stop` / `clear`).
- **Interactive TUI Search Page (`/realkb search [query]`)**: Dedicated search overlay with query input bar, KB scope switcher (`Connected`, `All KBs`, or single KB), 2-pane hit list + wrapped passage preview, session connection toggle (`c`), citation copy (`p`), and full source content viewer (`Enter`, jumping directly to the matched page).
- **Pi-native Settings UI (`/realkb config`, `/realkb settings`)**: Separate `SettingsList` overlay with inline input submenus, `batchSize` / `timeoutMs` / `queryInstruction` editing, live `/v1/embeddings` connectivity testing, and session approval override reset (while preserving CLI shortcuts).
- **Storage & index helpers**: Added `renameKb`, `deleteKb`, `removeSourceFromKb`, and `KbSearchIndex.deleteDocumentChunks`.

### Fixed
- **Status bar indicator**: Hide `·📚 0` when 0 knowledge bases are connected in the current session (only show `·📚 <count>` when 1+ KBs are connected, or `·📚 <spinner> <job>` while an import job is running).

### Changed
- **Extension-only packaging & cache-safe lazy tool loading**: Removed the bundled `skills/realkb/SKILL.md` and `resources_discover` skill registration; replaced the dynamic `sections.realkb` connected-KB list and always-active `realkb_*` schemas with a static 2-line `before_agent_start` pointer to `docs/agent.md` (`defaultActive: false` tools auto-activate when `read` loads `docs/agent.md`, avoiding system-prompt diffs and preserving prompt caching across turns and KB connections).

## [0.2.1] - 2026-11-06

### Added
- `/realkb status` command to list only the knowledge bases currently connected to the active session.
- Support for `[1:abc1234,p2]` compact reference syntax in `parseReference` (`realkb_read` and `realkb_source_info`).

### Changed
- **Status bar indicator**: Changed footer status from `📚 KB: 001, 002` to compact `·📚 <count>` (e.g. `·📚 2`).
- **Context-clean citations**: Removed `file://` URLs and raw object paths from `realkb_import`, `realkb_search`, and `realkb_read` tool outputs so LLM context and prompt caching remain compact (`[rkb:001_c676ea9p7]`).
- **Frontend-only clickable links**: `pi.registerMarkdownTransformer` now renders bare `[rkb:001_c676ea9p7]` tags in the Pi TUI as compact clickable `[1:c676ea9,p7]` links pointing to `file:///.../objects/<sha256>.pdf#page=7` without modifying the LLM context.

## [0.2.0] - 2026-11-06

### Added
- **Background imports & live progress**: `realkb_import` runs in the background by default when importing 2+ files (and auto-promotes foreground single-file imports after `timeout` seconds), with a live TUI dock widget (`realkb-dock`), `<realkb-notification>` wakeup messages, `/realkb jobs`, and `/realkb stop [id|all]`.
- **Markdown (`.md`) and plain-text (`.txt`) support**:
  - Single specific `.pdf`, `.md`, or `.txt` files can be imported directly without `allow_ext`.
  - Directory imports default to `.pdf` only unless `allow_ext: ["md", "txt"]` is passed.

## [0.1.0] - 2026-11-05

### Added
- Initial release of `realkb` local PDF knowledge bases (`~/.pi/agent/realkb/`):
  - Permanent 3-digit KB IDs (`001`, `002`, ...) and content-addressed `objects/<sha256>.pdf` storage with `/realkb cleanup`.
  - Self-contained PDF text extraction (`pdfjs-dist`) with `[FIG pX-Y]` figure markers and structure-aware ~600-token sentence chunking.
  - Hybrid `sqlite-vec` cosine KNN + SQLite `FTS5` BM25 search with graceful keyword fallback.
  - Session-scoped KB connections (`new`, `resume`, `fork`, and `tree` rewind rules) and `ask`/`yolo` approval controls.
