# realkb

Local knowledge bases for [Pi](https://github.com/earendil-works/pi) with session-scoped connections, structure-aware chunking, hybrid `sqlite-vec` + `FTS5` retrieval, and traceable page-level citations.

## Features

- **Persistent local library (`~/.pi/agent/realkb/`)**: Stored outside project working directories so knowledge bases are available across projects while keeping installed plugin code separate from user data.
- **Original PDF storage**: Normal imports store one copy per unique file in `objects/<sha256>.pdf`, shared across knowledge bases. Zotero imports can index PDFs by reference without copying them.
- **Permanent numeric KB IDs**: Knowledge bases receive permanent IDs (`001`, `002`, ...) tracked via `state.json` and never reused after deletion.
- **Self-contained PDF extraction (`pdfjs-dist`)**: Extracts page text in reading order, strips running headers/footers and page numbers, and inserts page-numbered figure markers (`[FIG p7-1]`, `[FIG p7-2]`) without altering the original PDF.
- **Structure-aware sentence chunking**: Packs ~600-token chunks (soft window 500–800 tokens) with 1–3 sentence overlap (~80–120 tokens), keeping headings attached to following text and preserving exact per-page character span mappings.
- **Hybrid retrieval (`sqlite-vec` + SQLite `FTS5`)**: Combines cosine vector KNN and BM25 full-text search (with English, identifier, and CJK bigram tokenization), merges adjacent overlapping chunks, and degrades gracefully to keyword-only search if the embedding endpoint is unreachable.
- **Summary-first retrieval**: When enabled, uses your chosen Pi model to generate a structured summary on import (an abstract-style overview, key terms, and key details), indexes it for keyword and vector search, and uses summary hits to find promising sources. Direct passage search still runs so details omitted from summaries can surface. Results cite original passages, not summaries.
- **Session-scoped connections & approval controls**:
  - New sessions start with no connected KBs.
  - Resumed sessions restore connections and session approval overrides.
  - Forked sessions inherit connections at the fork point while resetting session approval overrides to global settings.
  - Tree rewind restores connections and overrides at the selected branch point.
- **Traceable citations**: Cite documents as `[rkb:001_c676ea9]` and PDF pages as `[rkb:001_c676ea9p7]`, rendered with clickable links to the indexed file version and PDF page.

## Commands

- `/realkb manage` — Open the interactive 2-pane TUI manager (`[1] KBs` to browse/create/rename/delete KBs, toggle connections, inspect/view/import/retry/remove sources, search inside a KB with `/`, and clean up `objects/`; `[2] Jobs` to inspect live import logs, stop, or clear finished jobs)
- `/realkb search [query]` — Open the interactive TUI search page with top query bar, scope switcher (`Connected`, `All KBs`, or single KB), passage preview, and `Enter` to open full source content at the matched page
- `/realkb summaries <kb>` — Generate missing keyword-searchable summaries for an existing KB using the selected Pi model
- `/realkb rebuild-vectors <kb>` — Re-embed a KB's stored text chunks (and existing summaries when enabled), without re-importing files
- `/realkb zotero connect [kb]` — Preview and link a Zotero collection to a realkb KB without copying PDFs
- `/realkb zotero refresh [kb]` — Preview and apply changes from a previously linked collection
- `/realkb list` — List local KBs, their permanent IDs, connection status, and source counts
- `/realkb status` — List only the knowledge bases currently connected to this session
- `/realkb create <name>` — Create a new knowledge base and connect it to the current session
- `/realkb connect [id-or-name]` — Connect a KB to the current session
- `/realkb disconnect [id-or-name]` — Disconnect a KB from the current session
- `/realkb jobs` — Show active and recent PDF import jobs and their live chunk-embedding progress
- `/realkb stop [job-id|all]` — Stop a running background PDF import job
- `/realkb config` / `/realkb settings` — Open Pi's `SettingsList` overlay for global `approvalMode` (`ask` | `yolo`), the summary model, and OpenAI-compatible embedding settings (plus `/v1/embeddings` connectivity test and session override reset), or pass CLI arguments (`/realkb config approval yolo`, etc.)
- `/realkb cleanup` — Explicitly remove unreferenced PDFs in `objects/` that are not referenced by any KB

## Agent Tools

- `realkb_list` — List local KBs and their current-session connection status (without exposing disconnected KB contents)
- `realkb_create` — Create a new KB (asks for approval by default)
- `realkb_connect` — Connect or disconnect KBs for the current session
- `realkb_zotero({ action, kb })` — Link (`connect`) or refresh a Zotero collection using the same interactive preview and confirmation as `/realkb zotero`
- `realkb_import` — Import `.pdf`, `.md`, or `.txt` files or directories recursively into an explicit target KB (single `.pdf`/`.md`/`.txt` files need no `allow_ext`; directories default to `.pdf` only unless `allow_ext: ["md", "txt"]` is passed; runs in the background by default when importing 2+ files)
- `realkb_search` — Summary-first hybrid search across connected KBs, returning original passages
- `realkb_read` — Read surrounding chunks (`chunk ± neighbors`) or PDF page ranges from a connected KB
- `realkb_source_info` — Resolve any `[rkb:001_c676ea9p7]`, `001_c676ea9`, or `001:c676ea9` reference to its metadata and original PDF path

## Configuration (`~/.pi/agent/realkb/config.json`)

```json
{
  "approvalMode": "ask",
  "summary": { "mode": "unconfigured" },
  "embedding": {
    "endpoint": "https://api.openai.com/v1",
    "apiKey": "$OPENAI_API_KEY",
    "model": "text-embedding-3-large",
    "dimensions": 3072,
    "queryInstruction": "Instruct: Given a search query, retrieve relevant passages from the knowledge base\nQuery: ",
    "timeoutMs": 30000,
    "batchSize": 16
  }
}
```

## Choosing a summary model

If no summary model is configured, Pi's footer shows **·📚 NEED SUMMARIZER — /realkb config**. Passage import and search still work; no summaries are generated or used until you choose a model.

In `/realkb config`, open **Summary model** and pick a model from your Pi catalog or choose **Off**. Off clears the warning and stops summary generation and retrieval without deleting existing summaries. Your selection stays fixed when you switch Pi's chat model, and doesn't change your embedding settings. You can also use `/realkb config summary <provider/model>` or `/realkb config summary off`.

When enabled, document excerpts are sent to the selected model for summarization. Run `/realkb summaries <kb>` to generate missing keyword-searchable summaries for an existing KB, then run `/realkb rebuild-vectors <kb>` if you also want vectors for those summaries. Existing summaries are kept when you change models; the new selection is used for future generation.

## Switching embedding services

1. In `/realkb config`, set the new OpenAI-compatible endpoint, model, API key (if required), and model output dimensions. Use **Test embedding API** in the settings UI to check that the service responds.
2. Run `/realkb rebuild-vectors <kb>` for each KB you want to migrate. The command sends stored chunks, plus existing summaries if enabled, to the new embedding service. It does not contact the old service or call the summary model.
3. The index switches only once all new vectors are ready. A failed or cancelled rebuild leaves the previous index intact; keyword search remains available if the previous service is unavailable. Run the same command again to retry or to regenerate vectors without changing settings.

Rebuild covers already indexed chunks only; use the normal retry/import flow for files that never finished indexing.

## Connecting a Zotero collection

1. Open Zotero **10 or newer**. In **Settings → Advanced**, enable **Allow other applications on this computer to communicate with Zotero**. Enable it only for local use; do not expose the port to the network.
2. Create or choose a target realkb library, then run `/realkb zotero connect <kb>`. Pick a personal or group collection. Only the selected collection is included, not its subcollections.
3. Review the PDF list, including attachments that are not available on disk, then confirm. realkb stores the attachment keys, file hashes, text, and indexes, and does not make a PDF copy. No Zotero plugin, API key, or write permission is needed. Your configured embedding provider receives new indexable text; if summaries are enabled, the selected Pi model also receives document excerpts.
4. Run `/realkb zotero refresh <kb>` after changing the collection. Moves with unchanged bytes keep the same index and citations. Content changes are reindexed; the old entry is kept if its replacement fails. Missing downloads are skipped, not treated as removals. Confirmed removals affect only collection references in realkb, not Zotero files or manually imported copies.

You can also ask the agent to link or refresh a collection in chat. Whether you use the slash command or the agent tool, you review the same preview and explicitly approve changes. The agent tool requires an interactive session, even in `yolo` mode.

A KB can link to one collection. This doesn't change which KBs are connected to the Pi session. Until you refresh a moved or changed attachment, old indexed text can still be read, but realkb doesn't offer a PDF link if it cannot verify a matching file at the saved path. If you need an independent snapshot, import the PDF normally (even if already indexed via Zotero).

## Development

```bash
bun install
bun run typecheck
bun test
```
