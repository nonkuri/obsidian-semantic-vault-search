# Semantic Vault Search

Search your notes by meaning, not just by matching words. Semantic Vault Search finds the notes and paragraphs closest to a sentence or question you type. It works with vaults that mix Japanese and English: a Japanese query can find English notes and the other way round.

[日本語の README はこちら](README.ja.md)

- **Local by default.** The built-in embedding model runs inside Obsidian. Your notes are not sent anywhere unless you choose a cloud API.
- **The index is stored outside the vault**, on each device. Cloud sync (Google Drive, Dropbox, iCloud, Obsidian Sync…) never touches it, and the only file the plugin writes inside the vault is its own settings file (`.obsidian/plugins/semantic-vault-search/data.json`).
- **Pick folders from a checkbox tree** to choose what is indexed and what is searched (checked, unchecked or partially checked).

Desktop only (Windows, macOS, Linux). See [Limitations](#limitations) before you start.

## Features

- **Search panel** in the right sidebar: results appear as you type, grouped by note, with the matching paragraphs and their heading path.
  - Click a paragraph to open the note at those lines and highlight them.
  - Ctrl/Cmd+click opens a new tab, hovering shows a page preview, and dragging a result inserts a link.
- **Search scope tree** in the panel to narrow the search to some folders, with no re-indexing.
- **Scope presets**: save a set of folders and switch between them from the panel or a command.
- **Related notes**: notes whose meaning is closest to the current note.
- **Search with the selected text**, or search from a quick modal.
- **Keeps itself up to date**: new, edited, deleted and renamed notes are picked up in the background, and only changed notes are processed. A note whose modification time changed but whose content did not (common with sync clients) is not processed again.
- **Sync-friendly reading**: retries and time-outs for slow reads, and skips Google Drive conflict copies such as `Note (1).md`.
- **Pause and resume** indexing at any time; the state survives a restart.

## Requirements

- Obsidian **1.13.0 or later**, desktop app. Version 0.1.0 of this plugin still works with Obsidian 1.5.0 or later; Obsidian offers it automatically to older versions.
- For the built-in provider: an internet connection the first time, to download the model and the runtime (from 55 MB, see below). After that, everything works offline.
- For the Ollama provider: [Ollama](https://ollama.com) installed and running.
- For the OpenAI-compatible provider: an API endpoint and, usually, an API key.

## Installation

### From Community plugins

1. Open **Settings → Community plugins** and turn off Restricted mode if needed.
2. Select **Browse**, search for "Semantic Vault Search", then select **Install** and **Enable**.

### Manually

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/nonkuri/obsidian-semantic-vault-search/releases/latest).
2. Copy them to `<your vault>/.obsidian/plugins/semantic-vault-search/`.
3. Reload Obsidian and enable "Semantic Vault Search" in **Settings → Community plugins**.

## Getting started

1. In **Settings → Semantic Vault Search → Index scope**, check the folders you want to index (all folders by default).
2. Open the panel with the search icon in the ribbon, or run the command **Open semantic search panel**.
3. The first time, select **Download model**. A dialog shows the files, their size and where they come from; nothing is downloaded until you confirm.
4. Select **Create index**. Indexing runs in the background; you can keep working, pause it, or close Obsidian and continue later.
5. Type a sentence or a question in the search box. Use the **Search scope** tree in the panel to narrow the results.

## Embedding providers

| Provider | Where text is processed | Notes |
|----------|-------------------------|-------|
| **Built-in (Transformers.js)** — default | Inside Obsidian, on this device | Nothing else to install. Runs on the CPU with WebAssembly. |
| Ollama | Your [Ollama](https://ollama.com) server (default `http://127.0.0.1:11434`, this computer) | Default model `bge-m3`. Install Ollama and run `ollama pull bge-m3` first. Fast with a supported GPU. |
| OpenAI-compatible API | The server you configure (default `https://api.openai.com/v1`) | Any `/v1/embeddings`-compatible API. **Your note text is sent to that server**, and the provider may charge for it. |

### Built-in models

| Model | Best for | Download (model + runtime) | Dimensions |
|-------|----------|----------------------------|------------|
| `sirasagi62/ruri-v3-30m-ONNX` (default) | Japanese and mixed vaults, fast | about 44 MB + 11 MB | 256 |
| `sirasagi62/ruri-v3-130m-ONNX` | Japanese, higher quality, slower | about 140 MB + 11 MB | 512 |
| `Xenova/multilingual-e5-small` | English-heavy and other languages | about 135 MB + 11 MB | 384 |
| `Xenova/multilingual-e5-base` | English-heavy, higher quality, slower | about 296 MB + 11 MB | 768 |

The Ruri v3 models are ONNX conversions of [cl-nagoya/ruri-v3](https://huggingface.co/cl-nagoya/ruri-v3-30m). You can also enter any Hugging Face model ID that provides ONNX weights (see [Limitations](#limitations)).

As a guide, the default model indexes about 16 chunks per second on long paragraphs on a Core i7 desktop CPU (see [docs/decisions.md](docs/decisions.md), D-013). A vault of 5,000 chunks takes roughly 5 minutes; slower CPUs and the larger models take longer.

### Setting up Ollama

1. Install and start Ollama from [ollama.com](https://ollama.com).
2. In a terminal, run `ollama pull bge-m3`.
3. In **Settings → Semantic Vault Search**, set the provider to **Ollama** and select **Test connection**. Then select **Create index** in the search panel.

## Commands

| Command | What it does |
|---------|--------------|
| Open semantic search panel | Opens the search panel in the right sidebar |
| Semantic search (modal) | Searches in a pop-up |
| Semantic search for selected text | Searches with the text selected in the editor |
| Update index (incremental scan) | Scans the vault and applies the differences |
| Rebuild index | Builds the index again from scratch |
| Pause/resume indexing | |
| Show index status | Location, counts, failed files and more |
| Show notes related to the current note | |
| Switch search scope: *preset name* | One command per saved preset |

No default hotkeys are assigned. You can add your own in **Settings → Hotkeys**.

## Files outside the vault

The plugin stores its index and the downloaded model files **outside the vault**, so they are never synced and every device keeps its own copy. This is the main design goal of the plugin: an index inside a synced vault would be uploaded and downloaded on every change and would conflict between devices.

| OS | Default location |
|----|------------------|
| Windows | `%LOCALAPPDATA%\ObsidianSemanticVaultSearch` |
| macOS | `~/Library/Application Support/ObsidianSemanticVaultSearch` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/obsidian-semantic-vault-search` |

Inside that folder:

- `models/` — downloaded model files and the ONNX Runtime WebAssembly file, shared by all vaults.
- `vaults/<vault name>-<hash>/` — the index of one vault: `manifest.json`, `files.json`, `chunks.json` (note paths, line numbers and the text of each chunk), `vectors.f32` and a `lock` file.

The plugin only reads and writes inside this folder. It also reads the `manifest.json` of the other vaults' indexes there, to offer to take over an index when a vault's path has changed. To remove everything, disable the plugin and delete the folder. **Show index status** and the settings show the exact path, with a button to open it.

You can change it under **Settings → Semantic Vault Search → Index location → Index folder**. A folder inside the vault, a folder that contains the vault, or a path that looks like Google Drive is refused.

## Network use

There is no telemetry, no account and no payment. The plugin connects to the network only in these cases:

| When | Host | What is sent or received | Why |
|------|------|--------------------------|-----|
| You confirm the model download (built-in provider) | `huggingface.co` | Downloads the model files | The models are too large to ship with the plugin. Preset models are pinned to a fixed revision and checked with SHA-256. |
| Same | `cdn.jsdelivr.net` | Downloads `ort-wasm-simd-threaded.wasm` (ONNX Runtime Web 1.22, about 11 MB) | The WebAssembly engine that runs the model. Pinned to a fixed version and checked with SHA-256. |
| Indexing and searching with Ollama | The Ollama URL you set (default `127.0.0.1:11434`) | Note text and search queries | To compute embeddings. |
| Indexing and searching with an OpenAI-compatible API | The API URL you set | Note text and search queries, with your API key | To compute embeddings. |
| **Test connection** | Ollama or the API URL | A short test request | To check the settings. |

With the built-in provider, nothing leaves your computer after the download. The API key and the server URLs are kept in Obsidian's local storage on each device, never in the vault.

## Limitations

### Platform and content

- **Desktop only.** The plugin uses Node.js file APIs and writes to the local disk, so it does not run on Obsidian for iOS or Android.
- **Markdown notes (`.md`) only.** PDF, Canvas, images and other attachments are not indexed. Embedded notes (`![[...]]`) are not expanded; only the text of the note itself is indexed.
- From the frontmatter, only `tags` and `aliases` are used (when **Include tags/aliases from front matter** is on). The note title is added to each chunk when **Include note title** is on.
- Obsidian's configuration folder (`.obsidian`, or the name you chose) and the `.trash` and `.git` folders are always skipped.
- Scopes are chosen **by folder**. To leave out single files, use **Exclude patterns** (globs such as `Daily/**` or `**/draft-*.md`).
- Files larger than **Maximum file size** (1,024 KB by default) are skipped.
- Files named like a Google Drive conflict copy (`Name (1).md` next to `Name.md` in the same folder) are skipped by default. Turn off **Exclude Google Drive conflict copies** if you name notes that way on purpose.

### Search

- **Semantic search only.** There is no keyword or hybrid search. Exact strings, rare proper nouns, IDs and code may rank poorly; use Obsidian's core search for those.
- No answer generation or chat: the plugin finds notes, it does not summarize them.
- Up to **Number of results** notes are shown (20 by default, 200 at most), with up to 3 paragraphs per note.
- Scores depend on the model and cannot be compared between models.
- Search compares the query with every chunk in memory (no approximate index). It is designed for up to about 100,000 chunks. The vectors take *dimensions × 4 bytes* per chunk in memory: about 100 MB for 100,000 chunks with the default model, about 400 MB with `bge-m3`.

### Index

- **Each device builds its own index.** Indexes are never shared or synced, so every computer must download the model and index the vault once.
- **Changing the provider, the model or the chunk settings makes the index invalid.** The plugin does not rebuild it automatically, because a rebuild reads every note again (which, with Google Drive streaming, downloads every note). Run **Rebuild index** when asked. Upgrading from an older chunker version also needs one manual rebuild.
- **The index of the previous model is kept when you switch models.** When you switch back, the plugin uses it again and re-embeds only the notes that changed in the meantime, provided the chunk settings are the same. Up to 3 such indexes are kept, each about as large as the active one. **Show index status** lists them and can delete them. A kept index still holds the beginning of each indexed section, including notes deleted since then, until you switch back or delete it.
- When an index is created, the plugin records the model's output for a fixed text. If the model behind the same name later answers differently (for example after `ollama pull` updated it, or the API endpoint changed), it asks for a rebuild.
- Changing the **Index scope** adds or removes notes without a rebuild. Changing the **Search scope** never needs re-indexing.
- If a section is too long for the model, it is split further. If a piece still cannot be split, the file is marked as failed and listed in **Show index status**.
- If the same vault is open in two Obsidian windows, only the first one indexes; the other can search but does not update the index.
- If the vault's path changes (for example a different Google Drive drive letter), the index is looked up by a new key. The plugin offers to take over an existing index with the same vault name.
- The check that refuses Google Drive as the index location works from the path name (`Google Drive`, `GoogleDrive`, `My Drive`, `マイドライブ`). Folders synced by other services (Dropbox, OneDrive, iCloud Drive…) are not detected; do not choose one.

### Providers

- **Built-in:** runs on the CPU (WebAssembly, up to 4 threads); GPUs are not used. Indexing a large vault the first time can take a long time; it runs in the background and can be paused.
- **Built-in, custom models:** the model must provide `config.json`, `tokenizer_config.json`, `tokenizer.json` and `onnx/model_quantized.onnx`. Custom models are not checked with SHA-256. Query and document prefixes are added only for known model families (Ruri, E5, nomic-embed, mxbai-embed-large, snowflake-arctic-embed); other models get none.
- **Ollama and OpenAI-compatible:** input length is estimated by characters (4,000 for Ollama, 8,000 for OpenAI-compatible), not tokens. When the server rejects an input as too long, the plugin splits it and retries. Whether an older or third-party server silently truncates long inputs depends on that server.
- **OpenAI-compatible:** your note text leaves your computer, and the provider may charge for it. The API key is stored as plain text in Obsidian's local storage for this vault on this device (not encrypted, not in the vault).

### Sync and stability

- The plugin settings (`data.json`) are synced with the vault. Changing settings on two devices at the same time can make your sync service create a conflict copy.
- The design targets Google Drive for desktop, and reading, retries and conflict copies have been tested on a local disk. A full test on Google Drive for desktop in streaming and mirror modes with two computers is not finished yet ([docs/drive-test-report.md](docs/drive-test-report.md)).
- The interface is available in English and Japanese. It follows Obsidian's language unless you choose one in the settings.

## Troubleshooting

- **"Index settings have changed. Rebuild the index to search."**: you changed the provider, the model or the chunk settings, or the model now gives different output ("model output changed"). Run **Rebuild index**.
- **Ollama cannot be reached**: make sure Ollama is running, that the model has been pulled (`ollama pull <model>`), and that the URL in the settings is correct. Use **Test connection**.
- **Some files failed**: open **Show index status** to see the reason and retry. Failed files are also retried on the next incremental scan.
- **Google Drive or the embedding server was unreachable**: indexing picks up again by itself once it is back (after 30 seconds, then up to every 10 minutes; at once when the computer reconnects). Notes that could not be read are retried the same way.
- **Download failed**: check your connection to `huggingface.co` and `cdn.jsdelivr.net` (a proxy or firewall may block them), then select **Download model** again.

## Development

```
npm install
npm run dev      # watch build
npm run build    # type check + production build (main.js)
npm test         # unit tests (vitest)
npm run lint     # eslint with the Community directory's rules (eslint-plugin-obsidianmd)
```

- Design documents (in Japanese): [SPEC.md](SPEC.md), [docs/decisions.md](docs/decisions.md), [docs/spike-report.md](docs/spike-report.md), [docs/manual-test.md](docs/manual-test.md)
- Releasing and submitting to the Community directory: [docs/releasing.md](docs/releasing.md)

Bug reports and suggestions are welcome in [Issues](https://github.com/nonkuri/obsidian-semantic-vault-search/issues).

## Third-party software

`main.js` bundles [Transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0) and [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (MIT). The models are downloaded from Hugging Face under their own licenses. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[MIT](LICENSE) © nonkuri
