# Semantic Vault Search

by nonkuri — [日本語](#日本語) | [English](#english)

---

## 日本語

Obsidian の Vault を**意味（セマンティック）検索**するプラグインです。キーワードが一致しなくても、意味の近いノート・段落を見つけます。日本語と英語が混在した Vault にも対応します（日本語で検索して英語のノートがヒットする、など）。

Google Drive などで同期している Vault でも安全に使えるよう設計しています。

- **インデックスは Vault の外**（端末ローカル）に保存します。Drive に同期されず、端末ごとに独立したインデックスを持ちます。
- Vault 内に書き込むのはプラグイン設定（`data.json`）だけです。
- **フォルダツリーのチェックボックス**で、インデックス対象と検索範囲をフォルダ単位で選べます（親・子・一部選択の 3 状態）。

デスクトップ版専用です（モバイル非対応）。

### 主な機能

- 右サイドバーの検索パネル：入力しながら検索、検索範囲のフォルダツリー、ノートごとに一致した段落（見出しパス付き）を表示
  - 段落をクリックすると該当行へジャンプしてハイライト
  - Ctrl/Cmd+クリックで新しいタブ、ホバーでページプレビュー、ドラッグでリンク挿入
- 検索範囲のプリセット（保存して切り替え。コマンドからも切替可）
- 関連ノート：現在のノートと意味の近いノートを表示
- 選択テキストで検索、モーダルでのクイック検索
- 分割ルール v2 への更新後は、旧インデックスを一度手動で再構築してください。内蔵モデルはタイトルなどを含む入力全体のトークン数を確認し、必要に応じて本文を再分割します。
- 変更の自動追従：編集・作成・削除・リネームを検知して差分のみ更新（mtime だけの変更は再計算しません。タイトルを含める場合は改名時に再計算します）
- Google Drive の競合コピー（`ノート (1).md`）の除外、読み込みの再試行とタイムアウト

### 埋め込みプロバイダ

| プロバイダ | 説明 |
|------------|------|
| **内蔵（Transformers.js）**（デフォルト） | プラグイン内で完全ローカルに計算します。追加のソフトは不要です。初回にモデル（約 44 MB）と実行環境（約 11 MB）を、確認のうえダウンロードします。デフォルトのモデルは日本語に強い [Ruri v3](https://huggingface.co/cl-nagoya/ruri-v3-30m)（30m）です。設定で Ruri v3 130m（品質重視）や multilingual-e5（英語中心の Vault 向け）に変えられます。インデックス作成の目安は、長い段落で毎秒 16 チャンク前後（Core i7 での実測。[docs/decisions.md](docs/decisions.md) D-013）。 |
| Ollama | ローカルの [Ollama](https://ollama.com) で埋め込みを計算します。デフォルトのモデルは `bge-m3`。Ollama のインストールが別途必要です。対応 GPU があれば高速です。 |
| OpenAI 互換 API | `/v1/embeddings` 互換の API を使います。**ノートの本文が外部のサーバーに送信されます。** |

#### Ollama のセットアップ

1. [ollama.com](https://ollama.com) から Ollama をインストールして起動します。
2. ターミナルでモデルを取得します。

   ```
   ollama pull bge-m3
   ```

3. 設定 → Semantic Vault Search でプロバイダを「Ollama」に切り替え、「接続テスト」を押します。成功したら検索パネルの「インデックスを作成」を押します。

### 使い方

1. 設定の「インデックス対象範囲」で、インデックスするフォルダにチェックを付けます（デフォルトは全フォルダ）。
2. リボンの検索アイコン、またはコマンド「意味検索パネルを開く」でパネルを開きます。初回は「モデルをダウンロード」でモデルを取得し、続けて「インデックスを作成」を押します。作成中も Obsidian は普通に使えます。
3. 検索欄に文章や質問を入力します。パネルの「検索範囲」でフォルダを絞り込めます（再インデックスは不要です）。

#### コマンド

| コマンド | 内容 |
|----------|------|
| 意味検索パネルを開く | 右サイドバーに検索パネルを開く |
| 意味検索（モーダル） | ポップアップで検索 |
| 選択テキストで意味検索 | エディタで選択した文章で検索 |
| インデックスを更新（差分スキャン） | Vault 全体を走査して差分を反映 |
| インデックスを再構築 | インデックスを作り直す |
| インデックス作成を一時停止/再開 | |
| インデックスの状態を表示 | 保存先・件数・失敗ファイルなど |
| 現在のノートの関連ノートを表示 | |

### インデックスの保存先

| OS | 場所 |
|----|------|
| Windows | `%LOCALAPPDATA%\ObsidianSemanticVaultSearch` |
| macOS | `~/Library/Application Support/ObsidianSemanticVaultSearch` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/obsidian-semantic-vault-search` |

設定の「インデックス保存先」で変更できます。Vault の中、Google Drive の中は指定できません。保存先・API キー・サーバー URL・一時停止状態は端末ごとの設定で、Drive では同期されません。

### プライバシーと通信

- テレメトリ（利用状況の送信）は一切ありません。
- 通信が発生するのは次の場合だけです。
  - 内蔵プロバイダのモデルのダウンロード（`huggingface.co`、`cdn.jsdelivr.net`）。ダウンロード前にサイズと取得元を表示して確認します。ファイルは SHA-256 で検証します。
  - Ollama（既定ではこの PC 上の `127.0.0.1:11434`）への送信。
  - OpenAI 互換 API を選んだ場合の、設定した API への送信。
- OpenAI 互換 API のキーは Vault 内に保存しません。

### インストール

Community plugins に登録されるまでは手動でインストールします。

1. リリースから `main.js`・`manifest.json`・`styles.css` を取得します。
2. `<Vault>/.obsidian/plugins/semantic-vault-search/` に置きます。
3. 設定 → コミュニティプラグインで「Semantic Vault Search」を有効にします。

### 開発

```
npm install
npm run dev      # ウォッチビルド
npm run build    # 型チェック + 本番ビルド（main.js）
npm test         # 単体テスト（vitest）
npm run lint     # eslint
```

設計資料: [SPEC.md](SPEC.md)、[docs/decisions.md](docs/decisions.md)、[docs/spike-report.md](docs/spike-report.md)、[docs/manual-test.md](docs/manual-test.md)

### ライセンス

MIT © nonkuri

---

## English

**Semantic search** for your Obsidian vault. Find notes and paragraphs by meaning, even when the words don't match. Works with vaults that mix Japanese and English (for example, a Japanese query can find English notes).

Designed to be safe with vaults synced through Google Drive and similar services:

- **The index lives outside the vault**, on each device. It is never synced, and every device has its own index.
- The only thing written inside the vault is the plugin's settings (`data.json`).
- Choose which folders are indexed and searched with a **folder tree of checkboxes** (checked, unchecked or partially checked).

Desktop only.

### Features

- Search panel in the right sidebar: search as you type, a folder tree to narrow the search, and the matching paragraphs of each note with their heading path
  - Click a paragraph to jump to its lines and highlight them
  - Ctrl/Cmd+click opens a new tab; hover for a page preview; drag to insert a link
- Search scope presets (save and switch, also from commands)
- Related notes: notes similar to the current one
- Search with the selected text; quick search in a modal
- After upgrading to chunker v2, rebuild existing indexes once manually. Built-in models count tokens including metadata and split the body further when necessary. Renaming a note triggers re-embedding when titles are included.
- Keeps itself up to date: edits, new files, deletions and renames are picked up and only the changed notes are processed (a changed mtime with the same content does not trigger re-embedding)
- Skips Google Drive conflict copies (`Note (1).md`); retries and times out slow reads

### Embedding providers

| Provider | Description |
|----------|-------------|
| **Built-in (Transformers.js)** (default) | Runs fully inside the plugin; nothing else to install. The model (about 44 MB) and runtime (about 11 MB) are downloaded on first use, after you confirm. The default model is [Ruri v3](https://huggingface.co/cl-nagoya/ruri-v3-30m) (30m), which is strong on Japanese; in the settings you can switch to Ruri v3 130m (higher quality) or multilingual-e5 (better for English-heavy vaults). Indexing runs at roughly 16 chunks per second on long paragraphs (measured on a Core i7; see [docs/decisions.md](docs/decisions.md) D-013). |
| Ollama | Embeddings are computed by a local [Ollama](https://ollama.com) server. The default model is `bge-m3`. Ollama must be installed separately; fast with a supported GPU. |
| OpenAI-compatible API | Any API compatible with `/v1/embeddings`. **Your note text is sent to that server.** |

#### Setting up Ollama

1. Install and start Ollama from [ollama.com](https://ollama.com).
2. Pull the model in a terminal:

   ```
   ollama pull bge-m3
   ```

3. In Settings → Semantic Vault Search, switch the provider to "Ollama" and click "Test connection", then click "Create index" in the search panel.

### Usage

1. In the settings, under "Index scope", check the folders to index (all folders by default).
2. Open the panel with the search icon in the ribbon or the command "Open semantic search panel". The first time, click "Download model", then click "Create index". You can keep working while it runs.
3. Type a sentence or a question. Narrow the search with the "Search scope" tree in the panel (no re-indexing needed).

#### Commands

| Command | What it does |
|---------|--------------|
| Open semantic search panel | Opens the search panel in the right sidebar |
| Semantic search (modal) | Search in a pop-up |
| Semantic search for selected text | Search with the text selected in the editor |
| Update index (incremental scan) | Scans the vault and applies the differences |
| Rebuild index | Builds the index again from scratch |
| Pause/resume indexing | |
| Show index status | Location, counts, failed files and more |
| Show notes related to the current note | |

### Where the index is stored

| OS | Location |
|----|----------|
| Windows | `%LOCALAPPDATA%\ObsidianSemanticVaultSearch` |
| macOS | `~/Library/Application Support/ObsidianSemanticVaultSearch` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/obsidian-semantic-vault-search` |

You can change it under "Index location" in the settings. A folder inside the vault or inside Google Drive is not accepted. The index location, API key, server URLs and the paused state are per-device settings and are not synced.

### Privacy and network use

- No telemetry.
- The plugin only connects to the network:
  - to download the built-in provider's model (`huggingface.co`, `cdn.jsdelivr.net`). You are asked first, with the size and source; files are verified with SHA-256.
  - to send text to Ollama (by default `127.0.0.1:11434` on this computer).
  - to send text to the OpenAI-compatible API you configured, if you choose that provider.
- The OpenAI-compatible API key is never stored inside the vault.

### Installation

Until the plugin is listed in Community plugins, install it manually:

1. Get `main.js`, `manifest.json` and `styles.css` from a release.
2. Put them in `<Vault>/.obsidian/plugins/semantic-vault-search/`.
3. Enable "Semantic Vault Search" in Settings → Community plugins.

### Development

```
npm install
npm run dev      # watch build
npm run build    # type check + production build (main.js)
npm test         # unit tests (vitest)
npm run lint     # eslint
```

Design documents (in Japanese): [SPEC.md](SPEC.md), [docs/decisions.md](docs/decisions.md), [docs/spike-report.md](docs/spike-report.md), [docs/manual-test.md](docs/manual-test.md)

### License

MIT © nonkuri
