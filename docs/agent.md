# realkb Agent Guide

`realkb` manages persistent local PDF, Markdown (`.md`), and plain-text (`.txt`) knowledge bases stored in `~/.pi/agent/realkb/` (or `$REALKB_DIR`). Reading this file activates all `realkb_*` tools for the session.

## Session Connection Model

- Knowledge bases on disk are **isolated per session**. New sessions start with **0 KBs connected**.
- Only **connected** KBs can be searched (`realkb_search`) or read (`realkb_read`).
- Always start by calling `realkb_list` to see existing KBs (`001`, `002`, ...) and which ones are currently connected to this session.
- Use `realkb_connect` to connect or disconnect KBs (connecting asks the user for approval by default unless `approvalMode` is `yolo` or session-approved).
- Use `realkb_create` to create a new KB (auto-connects by default unless `connect: false`).

## Available Tools

- `realkb_list`: List all local KBs and current-session connection status (does not leak document titles of disconnected KBs).
- `realkb_create({ name, connect? })`: Create a new KB with a permanent 3-digit ID (`001`, `002`, ...).
- `realkb_connect({ kbs, action? })`: Connect (`"connect"`, default) or `"disconnect"` KBs by ID or name.
- `realkb_zotero({ action, kb })`: Link a local Zotero collection (`"connect"`) or update an existing link (`"refresh"`). This is separate from connecting a KB to the Pi session.
- `realkb_import({ kb, paths, allow_ext?, run_in_background?, timeout? })`: Import files or directories into an explicit target KB.
- `realkb_search({ query, kbs?, limit? })`: Hybrid vector + BM25 keyword search across connected KBs, with summary routing when configured. Results are original passages, not summaries.
- `realkb_read({ ref, chunk?, neighbors?, pageStart?, pageEnd? })`: Read surrounding chunks (`chunk ± neighbors`) or 1-based PDF page ranges (`pageStart`..`pageEnd`) in a connected KB.
- `realkb_source_info({ ref })`: Resolve a citation/reference (`001_c676ea9`, `[rkb:001_c676ea9p7]`, `001:c676ea9`) to metadata and the original file path when available. Works even when that KB is disconnected, without connecting it.

## Importing Files & Directories (`realkb_import`)

- Never guess the target `kb`. If unclear, call `realkb_list` and ask the user.
- **Single specific files** (`.pdf`, `.md`, `.markdown`, `.txt`) can be imported directly without `allow_ext`.
- **Directories** are scanned recursively (ignoring dot-entries like `.git` and `.DS_Store`) and **only allow `.pdf` files by default**.
  - Before calling `realkb_import` on a directory, inspect its contents (including subfolders).
  - Pass `allow_ext: ["md", "txt"]` only when the user wants `.md` or `.txt` files from a directory.
  - Flag any unexpected/disallowed files rather than importing a mixed directory.
- **Background jobs**:
  - `run_in_background` defaults to `true` for 2+ files (and single-file imports auto-promote to background after `timeout` seconds, default `15`).
  - When a job runs in the background, **do not poll in a loop** — Pi delivers one `<realkb-notification>` message when the import finishes.

## Zotero Connect (`realkb_zotero`)

- Call only at the user’s request and specify the realkb KB by ID or name. On `"connect"`, the user chooses the Zotero collection in the dialog; `"refresh"` uses the saved link.
- Both actions use the same PDF change preview and explicit confirmation as `/realkb zotero`, even in `yolo` mode. A session without dialogs cannot apply changes.
- The tool updates realkb only, without copying PDFs, writing to Zotero, or connecting the KB to the session. If the user wants to search or read it afterwards, use `realkb_connect` separately.

## Citations & Reading Rules

- Cite every fact retrieved from `realkb_search` or `realkb_read` using its bare page citation:
  - `[rkb:<kbId>_<shortHash>p<page>]` (for example, `[rkb:001_c676ea9p7]`) or `[rkb:<kbId>_<shortHash>]` for a document.
- **Never** wrap `[rkb:...]` in Markdown links or `file://` URLs yourself — Pi's TUI frontend automatically renders bare `[rkb:...]` citations as compact clickable links.
- Extracted PDF text preserves `[FIG pX-Y]` figure markers without OCR; direct the user to the clickable `[rkb:...]` citation link when visual inspection of figures or scanned/unreadable pages is needed.

## User Slash Commands

Users can also manage KBs directly in the TUI with `/realkb manage` (2-pane KB/source/job overlay), `/realkb search [query]` (dedicated search UI), `/realkb config` / `/realkb settings` (`SettingsList`), `/realkb list`, `/realkb status`, `/realkb connect`, `/realkb disconnect`, `/realkb jobs`, `/realkb stop`, and `/realkb cleanup`.

- `/realkb config` lets the user choose a fixed Pi **Summary model** or turn summaries off. The footer asks for a model if one isn't configured. When enabled, imports send representative excerpts to the selected model in addition to separate embedding requests.
- `/realkb summaries <kb>` sends stored text excerpts to the user-selected Pi model to generate missing keyword-searchable summaries.
- `/realkb zotero connect [kb]` and `/realkb zotero refresh [kb]` are interactive, read-only Zotero integration commands. They preview one local collection and update realkb without copying PDFs or writing to Zotero. If an indexed attachment moves or changes, refresh at the user’s request rather than substituting a newer PDF for an older citation.
- `/realkb rebuild-vectors <kb>` regenerates vectors for already indexed text and existing summaries (when enabled) using the currently configured embedding service. It does not generate summaries. Use it after switching providers or models; there is no need to re-import those files. This is a user command, not an agent tool.
