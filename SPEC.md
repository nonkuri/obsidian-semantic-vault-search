# Semantic Vault Search — 実装仕様書

> 対象読者: 本プラグインを実装する AI エージェント / 開発者
> 版: v1.0（2026-12-04）
> 本書だけで実装に着手できることを目標とする。判断に迷う箇所は「12. 未決事項」を参照し、記載のデフォルトで進めること。

---

## 0. 実装エージェントへの指示（最初に読むこと）

1. 本書の **MUST / SHOULD / MAY** は RFC 2119 の意味で用いる。MUST はすべて満たすこと。
2. マイルストーン（§11）の順に実装し、各マイルストーンの受け入れ基準を満たしてから次へ進むこと。
3. **M0（技術検証スパイク）を最初に必ず行う。** ローカル埋め込みモデルが Obsidian 内で動くかを検証し、結果を `docs/spike-report.md` に残すこと。失敗した場合のフォールバックは §5.4 に従う。
4. 純粋ロジック（スコープ解決・チャンク分割・ベクトルストア・検索）は Obsidian API に依存しないモジュールとして書き、`vitest` で単体テストすること。
5. コード中の識別子・コメントは英語、UI 文言は日本語と英語の両対応（§9.6）。
6. 本書に無い機能を勝手に追加しないこと。必要と判断した場合は `docs/decisions.md` に理由を記録すること。

---

## 1. 概要

### 1.1 目的
Google Drive 上に置かれた Obsidian Vault に対して、ノート内容の**意味検索（セマンティック検索）**を提供する Obsidian プラグインを作る。

### 1.2 主要要件（ユーザー要求）
| # | 要件 |
|---|------|
| R1 | 意味（埋め込みベクトル）に基づいてノートを検索できる |
| R2 | Google Drive 内の Vault（Google Drive for desktop で同期されたフォルダ）で問題なく動作する |
| R3 | インデックスは**ローカル（Vault 外のデバイス内ディレクトリ）**に作成する。Drive には同期させない |
| R4 | 検索対象フォルダを**ツリー状 UI + チェックボックス**で自由に選択できる |

### 1.3 スコープ外（v1 ではやらない）
- モバイル版 Obsidian 対応（`isDesktopOnly: true` とする）
- Markdown 以外（PDF、画像、Canvas）のインデックス
- インデックスのデバイス間共有
- LLM による回答生成（RAG チャット）
- キーワード検索とのハイブリッド検索（§12 で将来検討）

### 1.4 用語
| 用語 | 意味 |
|------|------|
| Vault | Obsidian のノート保管フォルダ。本書では Google Drive for desktop 配下にある想定 |
| チャンク | ノートを分割した、埋め込みの単位となるテキスト片 |
| インデックス | チャンクのメタデータと埋め込みベクトルの集合。デバイスローカルに保存 |
| インデックス対象範囲（Index Scope） | どのフォルダをインデックス化するか（設定画面で指定） |
| 検索対象範囲（Search Scope） | 検索時にどのフォルダの結果を返すか（検索パネルで指定） |
| スコープルール | フォルダパス → include/exclude の明示的指定の集合（§6） |

---

## 2. 動作環境・技術スタック

| 項目 | 指定 |
|------|------|
| Obsidian | デスクトップ版（Windows / macOS / Linux）, `minAppVersion` は `1.13.0` 以上（設定画面の宣言的 API `getSettingDefinitions()` を使うため。0.1.0 は `1.5.0`） |
| 言語 | TypeScript（strict） |
| ビルド | esbuild（公式 `obsidian-sample-plugin` テンプレート準拠） |
| UI | Obsidian API の DOM ヘルパー（`createEl`, `setIcon` 等）。React/Svelte 等の UI フレームワークは使わない |
| テスト | vitest（純粋ロジックのみ）。Obsidian API はモックする |
| Node API | `fs/promises`, `path`, `os`, `crypto` を使用可（デスクトップ専用のため） |
| 埋め込み | §5 のプロバイダ抽象。デフォルトは Transformers.js（ONNX / WASM）によるローカル推論 |
| ネイティブモジュール | **使用禁止**（better-sqlite3 等）。配布物は `main.js` / `manifest.json` / `styles.css` のみ |

### 2.1 manifest.json
```json
{
  "id": "semantic-vault-search",
  "name": "Semantic Vault Search",
  "version": "0.2.1",
  "minAppVersion": "1.13.0",
  "description": "Search notes by meaning with a local embedding model. Choose the folders to index and search from a checkbox tree. The index is stored on each device outside the vault, so sync never touches it.",
  "author": "nonkuri",
  "authorUrl": "https://github.com/nonkuri",
  "isDesktopOnly": true
}
```
- プラグイン表示名は **「Semantic Vault Search」**、作者は **「nonkuri」** とする（MUST）。`package.json` の `name` は `semantic-vault-search`、`author` は `nonkuri`。README・設定画面の見出し・LICENSE の著作権表記にもこの名前を使う。

---

## 3. アーキテクチャ

### 3.1 全体構成
```
┌──────────────────────── Obsidian (renderer) ────────────────────────┐
│  UI 層                                                               │
│   SearchView(サイドパネル) / SearchModal / SettingTab / StatusBar     │
│   FolderTreeSelector(共通コンポーネント)                              │
│        │                         │                                   │
│  アプリ層                                                            │
│   SearchEngine ◄── ScopeResolver ──► Indexer ◄── VaultWatcher        │
│        │                               │  └─ IndexQueue(デバウンス/直列化) │
│        │                               ├─ Chunker                     │
│        │                               └─ EmbeddingProvider ──► Worker │
│  永続化層                                                            │
│   VectorStore (メモリ) ◄──► IndexStorage (fs: デバイスローカル)        │
└──────────────────────────────────────────────────────────────────────┘
          │ vault.cachedRead                    │ fs (Vault外)
   [Google Drive 同期フォルダ]          [%LOCALAPPDATA%/... インデックス]
```

### 3.2 ディレクトリ構成（MUST）
```
/
├─ manifest.json
├─ package.json
├─ esbuild.config.mjs
├─ tsconfig.json
├─ styles.css
├─ SPEC.md                    # 本書
├─ docs/
│   ├─ spike-report.md        # M0 の結果
│   └─ decisions.md           # 設計判断ログ
├─ src/
│   ├─ main.ts                # Plugin エントリ。ライフサイクル管理のみ
│   ├─ settings/
│   │   ├─ settings.ts        # 型定義・デフォルト値・マイグレーション
│   │   ├─ localSettings.ts   # デバイスローカル設定（localStorage）
│   │   └─ SettingTab.ts
│   ├─ scope/
│   │   ├─ ScopeRules.ts      # 純粋ロジック（§6）
│   │   ├─ FolderTreeModel.ts # Vault のフォルダ構造 → ツリーモデル
│   │   └─ FolderTreeSelector.ts  # UI コンポーネント（§7）
│   ├─ indexing/
│   │   ├─ Chunker.ts         # 純粋ロジック（§8.2）
│   │   ├─ hash.ts
│   │   ├─ IndexQueue.ts
│   │   ├─ Indexer.ts
│   │   ├─ Reconciler.ts      # 起動時差分検出
│   │   └─ VaultWatcher.ts
│   ├─ embedding/
│   │   ├─ EmbeddingProvider.ts   # インターフェース
│   │   ├─ TransformersProvider.ts
│   │   ├─ transformers.worker.ts
│   │   ├─ OllamaProvider.ts
│   │   ├─ OpenAICompatibleProvider.ts
│   │   └─ modelStore.ts      # モデルファイルのダウンロード・キャッシュ
│   ├─ store/
│   │   ├─ VectorStore.ts     # 純粋ロジック（§4.3）
│   │   ├─ IndexStorage.ts    # ファイル入出力（§4）
│   │   └─ paths.ts           # インデックス保存先の解決
│   ├─ search/
│   │   └─ SearchEngine.ts
│   ├─ ui/
│   │   ├─ SearchView.ts
│   │   ├─ SearchModal.ts
│   │   ├─ StatusBar.ts
│   │   └─ IndexStatusModal.ts
│   └─ i18n/
│       ├─ index.ts
│       ├─ en.ts
│       └─ ja.ts
└─ tests/
    ├─ ScopeRules.test.ts
    ├─ Chunker.test.ts
    ├─ VectorStore.test.ts
    ├─ SearchEngine.test.ts
    └─ Reconciler.test.ts
```

---

## 4. インデックスの保存（R3）

### 4.1 保存場所（MUST）
インデックスは **Vault の外**（Drive 同期対象外）に保存する。`.obsidian/` 配下も Drive で同期されるため**使用禁止**。

デフォルトのルートディレクトリ `INDEX_ROOT`:
| OS | パス |
|----|------|
| Windows | `%LOCALAPPDATA%\ObsidianSemanticVaultSearch` |
| macOS | `~/Library/Application Support/ObsidianSemanticVaultSearch` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/obsidian-semantic-vault-search` |

- ユーザーは設定画面で `INDEX_ROOT` を上書きできる（デバイスローカル設定。§9.3）。
- 上書き先が Vault 内部、または Google Drive 配下と推定されるパス（パスに `Google Drive`, `GoogleDrive`, `My Drive`, `マイドライブ` を含む、または Vault ルートの祖先/子孫）である場合は警告を表示し、保存を拒否する（SHOULD: 拒否、MUST: 警告）。

### 4.2 Vault キー
同一 PC で複数 Vault を扱えるよう、Vault ごとにサブディレクトリを分ける。

```
vaultKey = sanitize(vaultName) + "-" + sha256(normalize(vaultBasePath)).slice(0, 12)
```
- `vaultBasePath` は `(app.vault.adapter as FileSystemAdapter).getBasePath()`。
- `normalize`: 区切りを `/` に統一、Windows ではドライブレター小文字化、末尾 `/` 除去。
- `sanitize`: `[^A-Za-z0-9_\-ぁ-んァ-ヶ一-龠]` を `_` に置換し 40 文字に切詰め。
- Google Drive のマウントパスが変わる（ドライブレター変更等）と別キーになる。この場合、起動時に `INDEX_ROOT` 内の他ディレクトリの `manifest.json` を走査し、`vaultName` が一致するものがあれば「既存インデックスを引き継ぎますか？」と確認する（SHOULD）。

### 4.3 ファイル構成とフォーマット
```
INDEX_ROOT/
├─ models/                     # 埋め込みモデル・WASM のキャッシュ（全 Vault で共有）
└─ vaults/<vaultKey>/
    ├─ manifest.json           # 使用中のインデックス（0.1.0 と同じ場所・形式）
    ├─ files.json
    ├─ chunks.json
    ├─ vectors.f32
    ├─ lock
    └─ saved/<savedKey>/       # 使っていないモデルのインデックス（§4.6）。0.1.0 は無視する
```

**manifest.json**
```ts
interface IndexManifest {
  formatVersion: 1;
  vaultName: string;
  vaultBasePath: string;
  provider: string;          // "transformers" | "ollama" | "openai-compatible"
  modelId: string;           // 例 "sirasagi62/ruri-v3-30m-ONNX"
  dimensions: number;        // 例 256
  chunkerVersion: number;    // Chunker のロジック変更時にインクリメント
  chunkerParams: { maxChars: number; overlapChars: number; minChars: number; includeFrontmatter: boolean; includeTitle: boolean };
  createdAt: string;         // ISO8601
  updatedAt: string;
  slotCount: number;         // vectors.f32 の総スロット数
  liveCount: number;         // 有効チャンク数
  probe?: number[];          // 作成時に固定文を埋め込んだ結果の先頭 64 成分（モデル照合用）
}
```
`formatVersion` は上げない。0.1.0 は `formatVersion !== 1` の manifest を破損とみなして退避するため、項目の追加は省略可能な項目に限る（0.1.0 は未知の項目を無視する）。
作成時に実際のプロバイダー、モデル、次元数、分割ルールと設定値を manifest に固定する。差分更新はその分割設定を使い、自動保存・終了時の保存で現在の設定値に置き換えない。分割ルール v2 への更新時は旧索引の手動再構築が必要。

`provider / modelId / dimensions / chunkerVersion / chunkerParams` のいずれかが現在設定と不一致なら、インデックスは**無効**とみなし、ユーザーに再構築を促す（自動再構築はしない。理由: Drive 上の大量ファイル読み込みが発生するため）。ただし設定のモデル用に保存したインデックスがあれば、先にそれへ切り替える（§8.8）。

**モデル照合**: 同じモデル名のまま中身が変わる場合（Ollama のタグの取り直し、カスタムモデルの更新、API の接続先の変更）に備え、作成時に固定文の埋め込み（`embedQuery`）の先頭 64 成分を `probe` に記録する。読み込み時に同じ固定文を埋め込み、コサイン類似度が 0.98 未満なら「モデルの出力の変化」を理由に再構築を促す。`probe` のない manifest（0.1.0 で作成）は従来どおり信用し、そのとき記録する。照合中にプロバイダーが失敗しても、インデックスの利用は止めない。

**files.json** — Vault 相対パス → ファイルレコード
```ts
interface FileRecord {
  path: string;              // Vault 相対パス（"/" 区切り）
  mtime: number;
  size: number;
  hash: string;              // 本文の SHA-256 (hex)
  chunkIds: number[];        // chunks.json のキー
  status: "indexed" | "failed" | "skipped";
  error?: string;
  indexedAt: number;
}
```

**chunks.json**
```ts
interface ChunkRecord {
  id: number;                // 単調増加。再利用しない
  path: string;
  slot: number;              // vectors.f32 内の位置
  headingPath: string[];     // 例 ["設計", "データモデル"]
  startLine: number;         // 0-based, 含む
  endLine: number;           // 0-based, 含む
  preview: string;           // 本文先頭 200 文字（スニペット表示用）
}
```

**vectors.f32** — ヘッダなしの Float32 リトルエンディアン配列。スロット `i` は `[i*dim, (i+1)*dim)`。ベクトルは L2 正規化済みで保存する（内積 = コサイン類似度）。

### 4.4 書き込み規則（MUST）
- インデックスの 4 ファイルは**まとめて**置き換える。個々のファイルのアトミック置換だけでは、途中で終了したときに `vectors.f32` と `manifest.json` が食い違い、インデックス全体が破損扱いになるため。
  1. 4 ファイルを `.save-staging/` に書き込む。
  2. `.save-staging/` を `.save-commit/` に `rename` する（この時点で保存は完了扱い）。
  3. `.save-commit/` のファイルを本来の場所へ移す（`manifest.json` は最後）。終わったら `.save-commit/` を消す。
  - 起動時（読み取り専用でなければ）・保存・退避（`*.bak`）・別モデル用への切り替えの前に復旧する: `.save-commit/` があれば 3 を最後まで行い、`.save-staging/` は削除する（書きかけの保存は捨て、直前に保存されたインデックスが残る）。
  - 読み込みは `.save-commit/` にあるファイルを優先する（移動の途中でも新しい保存を一貫して読める）。
- その他のファイル（`lock` など）は **一時ファイル書き込み → `rename`** でアトミックに置換する。
- 保存は変更発生後 5 秒デバウンス、加えて初回インデックス中は 200 ファイルごと、および `onunload` 時に行う。
- `vectors.f32` は追記中心。チャンク削除時はスロットをフリーリストに戻し再利用する。`liveCount / slotCount < 0.7` になったら次回保存時にコンパクション（スロット詰め直し + chunks の slot 更新）を行う。
- `lock` ファイルに PID とタイムスタンプを書き込む。起動時に有効な lock（PID 生存 & 10 分以内）が存在すれば読み取り専用モードで起動し、Notice で知らせる（同一 Vault を別プロセスで開いた場合の保護）。

### 4.5 読み込み
- プラグインロード時（`onLayoutReady` 後）に非同期で読み込む。読み込み完了までは検索 UI に「インデックス読込中」を表示。
- JSON パース失敗・ファイルサイズ不整合（`vectors.f32` のバイト数 ≠ `slotCount*dim*4`）は破損とみなし、破損ファイルを `*.corrupt-<timestamp>` にリネームして再構築を促す。

### 4.6 他のモデル用に保存したインデックス
- 使っていないモデルのインデックスは `saved/<savedKey>/` に置く。`savedKey = provider + "-" + sha256(provider + "\n" + modelId).slice(0, 16)`。使用中のインデックスは常に Vault ディレクトリ直下に置き、0.1.0 との間で上げ下げしても読めるようにする。
- 退避（stash）: `saved/.<key>.incoming/` へ `manifest.json` を最初に移し、残りのファイルと、未完了の再構築の `*.bak` を移してから `saved/<key>/` に改名する。
- 復元（restore）: `saved/<key>/` を `saved/.<key>.outgoing/` に改名し、`manifest.json` 以外を移してから `manifest.json` を最後に移す。
- 起動時、`.incoming` / `.outgoing` が残っていれば完了させる。直下に `manifest.json` がある場合は、途中の複製を捨てる。
- 保存数は最終更新の新しい順に 3 件まで。状態画面に一覧（モデル、チャンク数、サイズ、最終更新）と個別の削除ボタンを表示する。
- Vault のパス変更で引き継ぐとき（§4.2）は、`saved/` も複製する。

---

## 5. 埋め込み（Embedding）

### 5.1 インターフェース（MUST）
```ts
interface EmbeddingProvider {
  readonly id: string;                 // "transformers" など
  readonly modelId: string;
  readonly dimensions: number;         // init() 後に確定
  readonly maxInputChars: number;      // トークン数を取得できない場合の入力文字数の目安
  fitDocuments?(chunks: ChunkOutput[]): Promise<ChunkOutput[]>;
  init(onProgress?: (p: { phase: "download" | "load"; loaded: number; total: number }) => void): Promise<void>;
  embedDocuments(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
  embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array>;
  dispose(): Promise<void>;
}
```
- 返すベクトルは**必ず L2 正規化済み**。
- `embedDocuments` のバッチサイズはプロバイダ内部で決める（Transformers: 8、Ollama: 16、OpenAI互換: 64）。
- モデル固有のプレフィックス（e5 系の `"passage: "` / `"query: "`、Ruri v3 の `"検索文書: "` / `"検索クエリ: "`）はプロバイダ内で付与し、呼び出し側は意識しない。モデルごとのプレフィックス定義はテーブルで持つ。

### 5.2 プロバイダ一覧
| id | 説明 | デフォルトモデル | 次元 | 備考 |
|----|------|------------------|------|------|
| `transformers` **（デフォルト）** | Transformers.js v3 + onnxruntime-web (WASM) によるプラグイン内推論。完全ローカル | `sirasagi62/ruri-v3-30m-ONNX`（Ruri v3 30m の ONNX 版、量子化 q8） | 256 | 日本語特化。初回にモデル（約 44MB）をダウンロード。選定理由は `docs/decisions.md` D-013 |
| `ollama` | ローカルの Ollama サーバー (`/api/embed`) | `bge-m3` | 1024 | 高品質。Ollama の別途インストールが必要 |
| `openai-compatible` | OpenAI 互換 `/v1/embeddings` | `text-embedding-3-small` | 1536 | クラウド送信が発生する旨を設定画面で明示 |

`transformers` の選択可能モデル（プリセット）: `sirasagi62/ruri-v3-30m-ONNX`, `sirasagi62/ruri-v3-130m-ONNX`, `Xenova/multilingual-e5-small`, `Xenova/multilingual-e5-base`（英語中心の Vault 向け）。任意の HF モデル ID の手入力も許可する（MAY）。

### 5.3 Transformers プロバイダの実装要件
- 推論は **Web Worker** 上で行い、UI スレッドをブロックしない（MUST）。Worker は esbuild でバンドルした文字列を `Blob` URL から生成する。
- モデルファイル・ORT の `.wasm` は `main.js` に同梱しない。初回 `init()` 時に Hugging Face / jsDelivr から **Obsidian の `requestUrl`** でダウンロードし、`INDEX_ROOT/models/` に保存する。
  - ダウンロード前に、サイズとダウンロード元を示す確認ダイアログを出す（MUST）。
  - 取得したファイルの SHA-256 をプリセットモデルについてはピン留めした値と照合する（SHOULD）。
- Worker には本体側でファイルを読み込んで `ArrayBuffer` として渡す（Worker から Node fs は使えないため）。Transformers.js の `env.useCustomCache = true` + `env.customCache`（`match`/`put` を持つオブジェクト）でメイン側のファイルキャッシュと橋渡しする方式、または `env.allowRemoteModels = false` + ローカル URL 供給方式のいずれかを M0 で検証して採用する。
- スレッド数: `numThreads = min(4, navigator.hardwareConcurrency / 2)`。`SharedArrayBuffer` が使えない場合は 1。
- インデックス中に検索クエリが来た場合、クエリ埋め込みを**優先**する（Worker 内に優先キュー）。

### 5.4 M0 スパイクの失敗時フォールバック
Transformers.js が Obsidian 内で実用速度（§10 の目標値）で動かない場合:
1. デフォルトプロバイダを `ollama` に変更し、初回起動時に Ollama 未検出なら設定手順を案内する Notice を出す。
2. `transformers` は「実験的」ラベル付きで残す。
3. 判断内容を `docs/decisions.md` に記録する。

### 5.5 API キーの扱い
`openai-compatible` の API キーは **Vault 内（data.json）に保存しない**（Drive 経由で漏洩・同期されるため）。デバイスローカル設定（§9.3）に保存する。Obsidian の SecretStorage API が利用可能なバージョンならそちらを優先する（MAY）。

---

## 6. スコープルール（R4 のロジック部分）

インデックス対象範囲と検索対象範囲は、同じデータ構造・同じ解決ロジックを使う。

### 6.1 データ構造
```ts
type ScopeState = "include" | "exclude";

interface ScopeRules {
  // キー: フォルダの Vault 相対パス。ルートは ""。区切りは "/"、末尾 "/" なし
  // 値: そのフォルダ以下に適用される明示的状態
  rules: Record<string, ScopeState>;
}
```
- ルート `""` は常にルールを持つ（デフォルト `"include"`）。
- 対象は **フォルダ単位**。ルート直下のファイルはルート `""` の状態に従う。

### 6.2 解決（MUST）
```
effective(folderPath) = rules[最も近い祖先(自身含む)でルールを持つもの]
isFileInScope(filePath) = effective(parentFolder(filePath)) === "include"
```
この「継承」方式により、**後から作成されたサブフォルダは親の状態を自動的に引き継ぐ**。

### 6.3 チェックボックスの表示状態
```ts
type CheckState = "checked" | "unchecked" | "indeterminate";
displayState(X) =
  if 子孫(X自身を除く)のいずれかに effective(X) と異なるルールがある → "indeterminate"
  else if effective(X) === "include" → "checked"
  else → "unchecked"
```

### 6.4 トグル操作（MUST）
フォルダ X のチェックボックスをクリックした時:
```
newState = displayState(X) === "checked" ? "exclude" : "include"
   // indeterminate → include（全選択）とする
1. X の子孫(X自身を除く)のルールを全削除
2. rules[X] = newState
3. 正規化: X ≠ "" かつ newState === effective(parent(X)) なら rules[X] を削除
```
その他の一括操作:
- **すべて選択**: `rules = { "": "include" }`
- **すべて解除**: `rules = { "": "exclude" }`
- **選択のみ（Only this）**: コンテキストメニューから。`rules = { "": "exclude", [X]: "include" }`

### 6.5 フォルダのリネーム・削除への追従（MUST）
- `vault.on("rename")` でフォルダの場合、`oldPath` と `oldPath + "/"` で始まるキーを新パスに置換する。
- フォルダ削除時、該当キーとその子孫キーを削除する。
- いずれも変更後に設定を保存する。

### 6.6 純粋関数 API（`ScopeRules.ts`）
```ts
export function effectiveState(rules: ScopeRules, folderPath: string): ScopeState;
export function isFileInScope(rules: ScopeRules, filePath: string): boolean;
export function displayState(rules: ScopeRules, folderPath: string): CheckState;
export function toggle(rules: ScopeRules, folderPath: string): ScopeRules;     // 新オブジェクトを返す
export function selectAll(): ScopeRules;
export function selectNone(): ScopeRules;
export function selectOnly(folderPath: string): ScopeRules;
export function renamePath(rules: ScopeRules, oldPath: string, newPath: string): ScopeRules;
export function removePath(rules: ScopeRules, path: string): ScopeRules;
export function normalize(rules: ScopeRules): ScopeRules;                     // 冗長なルール除去
export function compileMatcher(rules: ScopeRules): (filePath: string) => boolean; // 検索時の高速判定用（結果をフォルダ単位でメモ化）
```

### 6.7 2 つのスコープの関係
| | インデックス対象範囲 | 検索対象範囲 |
|-|----------------------|--------------|
| 編集場所 | 設定画面 | 検索パネル（サイドバー）上部 |
| 意味 | どのファイルを読んで埋め込むか | インデックス済みチャンクのうちどれを結果に含めるか |
| 変更時の処理 | 外れたフォルダのチャンクを削除。加わったフォルダはインデックスキューへ | 即時に再検索（再インデックス不要） |
| 永続化 | `settings.indexScope` | `settings.searchScope`（最後の状態）＋ `settings.searchScopePresets` |

検索パネルのツリーでは、インデックス対象外のフォルダはグレーアウト・チェック不可で表示し、ツールチップ「インデックス対象外（設定で変更できます）」を出す。

---

## 7. フォルダツリー UI（`FolderTreeSelector`）（R4 の UI 部分）

設定画面と検索パネルの両方で使う共通コンポーネント。

### 7.1 インターフェース
```ts
interface FolderTreeSelectorOptions {
  container: HTMLElement;
  app: App;
  getRules: () => ScopeRules;
  onChange: (rules: ScopeRules) => void;
  isDisabled?: (folderPath: string) => boolean;     // 検索パネルでインデックス対象外を無効化
  getCount?: (folderPath: string) => { indexed: number; total: number } | undefined; // 件数バッジ
  initiallyExpanded?: string[];
  persistExpandedKey?: string;                      // 展開状態を localStorage に保存するキー
}
class FolderTreeSelector {
  constructor(opts: FolderTreeSelectorOptions);
  render(): void;
  refresh(): void;              // Vault のフォルダ構造変化時
  destroy(): void;
}
```

### 7.2 表示要件（MUST）
```
[🔍 フォルダを絞り込み...        ] [すべて選択][すべて解除]
▾ ☑ (Vault ルート)                      1,234
  ▾ ◩ Projects                            320
    ▸ ☑ ClientA                           120
    ▸ ☐ Archive                            80   ← 除外
  ▸ ☑ Daily                               700
  ▸ ☑ Notes                               214
    ☐ Templates                             0   ← 子フォルダなしは ▸ を出さない
```
- 各行: 展開トグル（子フォルダがある場合のみ）・トライステートチェックボックス（`indeterminate` は `input.indeterminate = true`）・フォルダ名・件数バッジ（`getCount` 指定時。表示は `indexed` 件数、ツールチップで `indexed / total`）。
- フォルダは名前の自然順（`localeCompare(..., { numeric: true })`）で並べる。
- `.obsidian`、`.trash`、`.git` および設定の除外パターン（§9.2 `excludePatterns`）に一致するフォルダは表示しない。
- 子ノードは**展開時に遅延描画**する（数千フォルダでも初期描画 100ms 以内）。
- 絞り込み入力: 部分一致（大文字小文字無視）するフォルダとその祖先のみ表示し、祖先は自動展開。絞り込み中もチェック操作可能。
- 行の右クリックで コンテキストメニュー（Obsidian `Menu`）: 「このフォルダのみ選択」「このフォルダ以下を展開」「このフォルダ以下を折りたたむ」。
- キーボード: ↑↓ で移動、→/← で展開/折りたたみ、Space でトグル。`role="tree"` / `role="treeitem"` / `aria-checked`（`true`/`false`/`mixed`）/ `aria-expanded` を付与する。

### 7.3 動作要件
- チェック操作 → `ScopeRules.toggle` → `onChange` → 自分自身の該当サブツリーと祖先の表示状態のみ再描画（全再描画しない）。
- Vault のフォルダ作成・削除・リネームイベントで `refresh()` を呼ぶ（200ms デバウンス）。展開状態・スクロール位置は保持。

### 7.4 検索スコーププリセット（SHOULD）
検索パネルのツリー上部にプリセット選択ドロップダウンを置く。
- 「現在の選択を保存…」→ 名前入力モーダル → `searchScopePresets` に追加
- プリセット選択で `searchScope` を置換
- プリセットの削除・名前変更
- コマンドパレットから「検索スコープを切替: <プリセット名>」を動的登録（MAY）

---

## 8. インデックス処理

### 8.1 対象ファイル
- 拡張子 `.md` のみ。
- インデックス対象範囲（§6）に含まれ、かつ `excludePatterns`（glob）に一致しないもの。
- サイズ上限 `maxFileSizeKB`（デフォルト 1024KB）超過は `status: "skipped"`。
- Google Drive の競合コピーと推定されるファイル（`/ \(\d+\)\.md$/` かつ同名のオリジナルが存在）はデフォルトで除外（設定で無効化可）。

### 8.2 チャンク分割（`Chunker.ts`、純粋関数）
```ts
interface ChunkInput { path: string; content: string; title: string }
interface ChunkOutput { text: string; embedText: string; headingPath: string[]; startLine: number; endLine: number }
export const CHUNKER_VERSION = 1;
export function chunkMarkdown(input: ChunkInput, params: ChunkerParams): ChunkOutput[];
```
アルゴリズム（MUST）:
1. YAML フロントマターを分離。`includeFrontmatter=true` の場合は `tags` と `aliases` のみを「`tags: a, b`」形式で各チャンクの `embedText` 先頭に付与。
2. コードブロック（```` ``` ````/`~~~`）内の見出し記号は見出しとして扱わない。
3. 見出し（`#`〜`######`）でセクション分割。各セクションは `headingPath`（祖先見出しの配列）を持つ。
4. セクションが `maxChars`（デフォルト 800 文字）を超える場合、段落（空行）→ 文（`。．.!?！？` + 改行）→ 文字数の順で分割し、`overlapChars`（デフォルト 100 文字）を上限として前のチャンク末尾を重ねる。
5. `minChars`（既定 20 文字）は結合の目安とする。隣接区画のどちらかが短い場合、間の改行・空白を含めた本文が `maxChars` 以下のときだけ結合する。収まらない区画は短くても残す。設定画面では入力中の値も保持し、編集の確定時・設定画面を閉じる時・読み込み時に整数へ補正し、最大は 100〜8000、最小は 0〜min(1000, 最大)、重複は 0〜min(2000, 最大の半分の切り捨て) に収める。
6. `embedText = [title, headingPath.join(" > "), tagsLine, text].filter(Boolean).join("\n")`（`includeTitle=true` の場合のみ title を含む）。
7. 本文が空なら有効なタイトル・タグ・別名だけを使う。何も残らなければファイル記録だけを保持し、埋め込みは作成しない。
8. `startLine` / `endLine` は元ファイル（フロントマター含む）の行番号。

文字数は UTF-16 コードユニットではなく `Array.from(str).length`（コードポイント）で数える。

埋め込みの前に、本文とメタデータにモデルの文書接頭辞を加えた入力全体を検査する。

- 内蔵モデルは Worker のトークナイザーで特殊トークンも含めて数える。トークナイザーとモデルが宣言する有効な上限の小さい方を適用する。上限不明はエラーとする。長すぎる検索クエリは切り詰めず、検索画面に「検索テキストが長すぎる」旨を表示する（外部 API も同様）。
- 超過した本文はコードポイント単位で二分し、各片に同じメタデータを付けて再検査する。この追加分割では重複を足さず、行番号・プレビュー・ベクトルを各片に対応させる。本文をこれ以上分けられない場合は理由を記録してファイルを失敗扱いにする。
- 外部 API は文書全体の文字数を目安とする（Ollama 4000、OpenAI 互換 8000）。Ollama の `/api/embed` には `truncate: false` を指定する。目安を下回っても、サーバーが入力超過（context length など）を返したら失敗したリクエストのバッチだけを二分して該当区画を特定し、その本文を二分して再送する。本文をこれ以上分けられなければファイルを失敗扱いにする。旧 API・互換サーバーによる切り捨ての有無はサーバーに依存する。

### 8.3 ファイル読み込み（Google Drive 対策、MUST）
- 読み込みは `app.vault.cachedRead(file)` を使う。
- 読み込みエラー（`EBUSY`, `EPERM`, `ENOENT`, `ETIMEDOUT` 等）は指数バックオフ（1s, 4s, 16s）で 3 回まで再試行し、失敗したら `status: "failed"` + `error` を記録して次へ進む。失敗ファイルは自動で再試行し（§8.9）、次回の差分スキャンでも再試行する。
- ファイル読み込みの並列度は `readConcurrency`（デフォルト 2）。Drive のストリーミングモードでは読み込みがダウンロードを誘発するため、上げすぎない。
- 1 ファイルの読み込みが 30 秒を超えたらタイムアウト扱い。

### 8.4 変更検知とキュー
**VaultWatcher** は以下のイベントを購読する（`onLayoutReady` 後に登録。起動直後の大量 create イベントを拾わないため）:
| イベント | 処理 |
|----------|------|
| `create` (TFile .md) | キューに `upsert(path)` |
| `modify` | キューに `upsert(path)` |
| `delete` | キューに `remove(path)` |
| `rename` | キューに `rename(oldPath, newPath)` |
| フォルダの `rename`/`delete` | スコープルール追従（§6.5）＋配下ファイルに上記処理 |

**IndexQueue**:
- 同一パスへの操作はデバウンス（`debounceMs` デフォルト 3000ms）し、最後の操作のみ実行する。Drive 同期では短時間に modify が連続するため。
- 処理は直列（埋め込みは 1 系統）。ファイル読み込みのみ `readConcurrency` で先読み。
- `pause()` / `resume()` / `clear()` / `onProgress` を提供。
- 一時停止状態はデバイスローカル設定に保存し、再起動後も維持する。

**upsert(path) の処理**:
1. サイズ上限の変更時と差分スキャン時は、上限超過と skipped 状態が一致しないファイルを再判定する。失敗・改名による無効化・サイズ判定の変更がなく、更新日時とサイズが一致すればスキップする。
2. 読み込み → SHA-256 計算 → `hash` が一致 → `mtime/size` のみ更新してスキップ（**Drive 同期で mtime だけが変わるケースで再埋め込みしない**）。
3. チャンク分割 → 埋め込み → 旧チャンク削除 → 新チャンク登録 → `FileRecord` 更新。

**rename(old, new)** では対象内のパスを更新する。タイトルを含める場合にファイル名が変わったら旧記録を無効化し（理由を記録する）、本文のハッシュが同じでも再埋め込みする。同名の移動だけならベクトルを再利用する。対象外への移動は削除、対象内への移動は upsert とする。

### 8.5 起動時の差分スキャン（Reconciler）
`onLayoutReady` 後、インデックス読み込み完了してから実行:
1. 対象ファイル一覧（§8.1）を列挙。
2. `files.json` にないもの → upsert。`mtime/size` が異なるもの → upsert（ハッシュで最終判定）。
3. `files.json` にあって Vault に存在しない、または範囲外になったもの → remove。
4. `status: "failed"` のもの → upsert（再試行）。
5. 処理順は「最近更新されたファイルから」（`mtime` 降順）。

純粋部分（一覧の差分計算）は `diff(current: FileStat[], records: FileRecord[], inScope: (p) => boolean): Operation[]` として切り出し、テストする。

### 8.6 インデックス対象範囲の変更時
- 範囲から外れたファイルのチャンクは即時削除。
- 範囲に加わったファイルは「N 件のノートをインデックスに追加します（推定 M 分）」と確認後キューに追加。

### 8.7 フル再構築
コマンド「インデックスを再構築」: 確認ダイアログ → 既存インデックスを `*.bak` に退避 → 空から構築 → 最終保存の成功後に `*.bak` を削除。途中で中断（Obsidian 終了）しても、処理済み分は保存されており次回起動時の差分スキャンで続きから再開される。再開時にも最終保存の成功を確認してからバックアップを削除する。最終保存に失敗した場合はバックアップを保持し、完了通知の代わりに保存失敗を通知する。

- 作成・再構築の前に、実行中のプロバイダーとモデルが設定と一致するか確かめ、違えば初期化し直す。新しい manifest が設定と一致しない場合は、退避も書き込みもせずに状態を再評価する。
- 退避または空インデックスの書き込みに失敗したら通知し、メモリ上の旧インデックスを書き戻してから状態を再評価する（`loading` のまま止まらない）。
- 既存インデックスのモデルが新しいインデックスと異なる場合は、`*.bak` ではなく `saved/` に退避し（§4.6）、完了後も削除しない。新しいモデル用に保存していた古いインデックスは削除する。

### 8.8 モデルの切り替え
- 状態の評価時、設定のモデルが使用中のインデックスと異なり、そのモデル用に保存したインデックスが設定と一致すれば（§4.3 の不一致なし）、確認なしで使用中のものを退避して入れ替え、通知する。続く差分スキャン（§8.5）で削除・対象外を反映し、変更されたノートだけ再埋め込みする。
- 入れ替えの前に保留中の保存を書き出し、キューを空にする（残りは差分スキャンが拾い直す）。埋め込み中にプロバイダーが替わった場合、その結果は書き込まない。
- 使用中のインデックスを読み込めなかった場合は、上書きしないよう入れ替えない。読み取り専用モードでも入れ替えない。

### 8.9 自動再試行（Drive・ネットワークの一時的な障害）
Google Drive がオフラインになった、埋め込みサーバーに届かなくなったなど、時間が経てば直る失敗は、Obsidian を開いたまま自動で再試行する。
- 待ち時間は 30 秒 → 1 分 → 2 分 → 5 分 → 以後 10 分ごと。うまくいったら次の失敗では 30 秒から数え直す。
- 次の 3 つを再試行する。
  1. **キューの停止**（プロバイダーの確認にも失敗して止まった状態、§8.4）: プロバイダーが確認用の埋め込みに応答したらキューを再開する。
  2. **読み込めなかったノート**（§8.3 の `failed`）: このセッションで読み込みに失敗したノートのうち、最大 3 件を試しに読む。1 件でも読めたらすべてを再びキューに入れる。読めない間はキューに入れない（全件を 30 秒のタイムアウトで読み直すと、キューが長く塞がるため）。埋め込みサーバーが返したエラーで `failed` になったノートは対象外とし、従来どおり次回の差分スキャンか手動の「再試行」で処理する。
  3. **起動時のプロバイダーの初期化**（Ollama・OpenAI 互換で `provider-error` になった場合）: 初期化をやり直す。
- 一時停止中・読み取り専用モード・停止後は再試行しない。
- OS がネットワークへの再接続を通知したら（`window` の `online` イベント）、待っている再試行をすぐに行う。

---

## 9. 検索と UI

### 9.1 検索アルゴリズム（`SearchEngine.ts`）
```ts
interface SearchOptions {
  topK: number;                 // ノート単位の件数、デフォルト 20
  minScore: number;             // デフォルト 0.0（モデル依存のため 0 = 無効）
  scope: ScopeRules;            // 検索対象範囲
  excludePaths?: string[];      // 関連ノート検索で自分自身を除く等
  groupByNote: boolean;         // デフォルト true
  maxChunksPerNote: number;     // デフォルト 3
}
interface SearchHit {
  path: string;
  score: number;                // ノートスコア = 最上位チャンクのスコア
  chunks: { chunkId: number; score: number; headingPath: string[]; startLine: number; endLine: number; preview: string }[];
}
search(queryVector: Float32Array, opts: SearchOptions): SearchHit[];
```
- 全有効チャンクに対する総当たり内積（Float32Array 上のループ）。スコープ外チャンクはループ内で `compileMatcher` により早期スキップ。
- ノート単位では条件に合う全区画から各ノートの最高スコアを求め、上位 `topK` ノートを選ぶ。選択したノートごとに上位 `maxChunksPerNote` 区画を返す。区画単位では全体の上位 `topK` 件を返す。
- 10 万チャンク以下では ANN インデックスは不要。

### 9.2 設定（`data.json`、Drive 経由でデバイス間同期される）
```ts
interface PluginSettings {
  settingsVersion: 1;
  provider: "transformers" | "ollama" | "openai-compatible";
  transformersModelId: string;          // "sirasagi62/ruri-v3-30m-ONNX"
  ollamaModelId: string;                // "bge-m3"
  openaiModelId: string;                // "text-embedding-3-small"
  chunker: { maxChars: 800; overlapChars: 100; minChars: 20; includeFrontmatter: true; includeTitle: true };
  indexScope: ScopeRules;               // { rules: { "": "include" } }
  searchScope: ScopeRules;              // { rules: { "": "include" } }
  searchScopePresets: { name: string; scope: ScopeRules }[];
  excludePatterns: string[];            // glob。デフォルト ["**/.trash/**", "**/node_modules/**"]
  excludeDriveConflictCopies: boolean;  // true
  maxFileSizeKB: number;                // 1024
  debounceMs: number;                   // 3000
  readConcurrency: number;              // 2
  topK: number;                         // 20
  minScore: number;                     // 0
  maxChunksPerNote: number;             // 3
  searchAsYouType: boolean;             // true
  searchDebounceMs: number;             // 400
  language: "auto" | "ja" | "en";       // "auto" = Obsidian の言語設定に従う
}
```
- `loadData()` 時に `settingsVersion` を見てマイグレーションする。
- `data.json` は Drive 経由で他デバイスと同期されるため、**デバイス固有の値（パス、API キー、URL、一時停止状態）を入れてはならない**（MUST）。

### 9.3 デバイスローカル設定（`localSettings.ts`）
`app.saveLocalStorage` / `app.loadLocalStorage`（Vault ごとに分離される localStorage）に保存:
```ts
interface LocalSettings {
  indexRootOverride?: string;
  ollamaBaseUrl: string;          // "http://127.0.0.1:11434"
  openaiBaseUrl: string;          // "https://api.openai.com/v1"
  openaiApiKey?: string;
  indexingPaused: boolean;
  treeExpanded: Record<string, string[]>;   // persistExpandedKey → 展開パス
}
```

### 9.4 検索パネル（`SearchView`、`ItemView`、右サイドバー）
レイアウト（上から）:
1. **検索入力欄**（Enter または入力停止 `searchDebounceMs` 後に検索）
2. **検索範囲**（折りたたみ可能セクション、見出しに「検索範囲: 3/12 フォルダ」のような要約を表示）
   - プリセットドロップダウン（§7.4）
   - `FolderTreeSelector`（`isDisabled` = インデックス対象外、`getCount` あり）
3. **結果リスト**
   - 各ノート: タイトル（ファイル名）、親フォルダパス（薄字）、スコア（0.00 形式、設定で非表示可）
   - その下に最大 `maxChunksPerNote` 件のチャンク: 見出しパス + preview（2 行で省略）
   - ノートクリック → そのノートを開く。チャンククリック → ノートを開き `startLine` へスクロールし該当行範囲をハイライト（`editor.setSelection` + `scrollIntoView`）
   - Ctrl/Cmd+クリックで新規タブで開く。ドラッグでリンク挿入（Obsidian の `dragManager` を使う、MAY）
   - ホバーで Obsidian 標準のページプレビュー（`hover-link` イベント発火）
4. **状態表示**: インデックス未構築／モデル未ダウンロード／読込中／インデックス中（n/N）の場合、結果リスト位置に説明とアクションボタン（「モデルをダウンロード」「インデックスを作成」）を表示

### 9.5 検索モーダル（`SearchModal`、`SuggestModal<SearchHit>`）
- コマンド「意味検索（モーダル）」で開く。検索範囲は `settings.searchScope` をそのまま使う。
- 候補: タイトル + preview 1 行。選択でノートを開き該当チャンク位置へ。

### 9.6 その他 UI
- **ステータスバー**: `SVS: 準備完了 (1,234 notes)` / `SVS: インデックス中 120/560` / `SVS: 一時停止` / `SVS: エラー 3`。クリックで `IndexStatusModal`。
- **IndexStatusModal**: インデックス保存先パス、モデル、ノート数・チャンク数、インデックスサイズ、最終更新、失敗ファイル一覧（クリックで開く、「再試行」ボタン）、一時停止/再開、再構築ボタン。
- **設定画面**: 埋め込みプロバイダとモデル / 接続テストボタン（ollama, openai-compatible）/ モデルダウンロード状態 / インデックス対象範囲（`FolderTreeSelector`）/ 除外パターン / チャンク設定（変更時「再構築が必要です」と表示）/ 詳細設定（並列度・デバウンス等）/ インデックス保存先（現在値表示・変更・エクスプローラーで開く）。
- **i18n**: `t(key, vars?)` 関数。キーは `en.ts` を正とし、`ja.ts` は同じキー集合を持つ（型で強制）。

### 9.7 コマンド（MUST）
| ID | 名前（ja） |
|----|------------|
| `open-search-view` | 意味検索パネルを開く |
| `open-search-modal` | 意味検索（モーダル） |
| `search-selection` | 選択テキストで意味検索 |
| `update-index` | インデックスを更新（差分スキャン） |
| `rebuild-index` | インデックスを再構築 |
| `toggle-pause-indexing` | インデックス作成を一時停止/再開 |
| `show-index-status` | インデックスの状態を表示 |
| `find-related-notes` | 現在のノートの関連ノートを表示（SHOULD。現在のノートの全チャンク平均ベクトルで検索、自身を除外） |

リボンアイコン: 検索パネルを開く（アイコン `search`）。

---

## 10. 非機能要件

| 項目 | 目標値（基準: Core i5 相当 / 16GB RAM / Transformers + ruri-v3-30m q8） |
|------|------|
| 検索レイテンシ（クエリ埋め込み込み、5 万チャンク） | p50 300ms 以下 |
| 総当たり検索のみ（10 万チャンク × 384 次元） | 100ms 以下 |
| インデックス作成スループット | 10 チャンク/秒 以上（ファイル読込が律速でない場合） |
| プラグインロード時間（`onload` の同期部分） | 50ms 以下。重い処理はすべて `onLayoutReady` 後に非同期 |
| UI ブロック | インデックス中も 1 フレーム 50ms を超える連続ブロックを起こさない（埋め込みは Worker、メイン側ループは 1000 件ごとに `await` で譲る） |
| メモリ | 10 万チャンクで追加 300MB 以下 |
| データ安全性 | Obsidian 強制終了時もインデックス破損なし（アトミック書き込み）。**Vault 内のファイルを一切書き換えない**（MUST） |
| ネットワーク | モデルダウンロードと、ユーザーが選んだ API プロバイダへの送信以外の通信をしない。テレメトリなし（MUST） |

---

## 11. マイルストーンと受け入れ基準

### M0: 技術検証スパイク
- 最小プラグインで Transformers.js（Worker 内）+ `multilingual-e5-small` を動かし、日本語文の埋め込みを取得する。
- 計測: モデルロード時間、1 チャンクあたりの埋め込み時間、メモリ。
- **受け入れ**: `docs/spike-report.md` に方式（customCache 方式 or ローカル URL 方式）・計測値・採否を記載。§10 のスループット未達なら §5.4 のフォールバックを適用。

### M1: 基盤（ロジック層）
- `ScopeRules`, `Chunker`, `VectorStore`, `IndexStorage`, `SearchEngine`, `Reconciler.diff` を実装。
- **受け入れ**: §13 の単体テストがすべて通る。

### M2: インデックス作成
- EmbeddingProvider（transformers + ollama）、Indexer、IndexQueue、VaultWatcher、Reconciler、ステータスバー、IndexStatusModal。
- **受け入れ**:
  - 1,000 ノートのテスト Vault で初回インデックスが完了し、再起動後に再埋め込みが発生しない。
  - ノートを編集 → 3 秒後に該当ノートのみ再インデックスされる。
  - タイトルを含める場合だけ改名で再埋め込みが発生する。同名の移動では発生しない。
  - `touch` で mtime のみ変更しても再埋め込みされない。
  - インデックス中に Obsidian を終了 → 再起動で続きから再開する。
  - Vault 内に新規ファイルが一切作成されていない（`.obsidian/plugins/semantic-vault-search/data.json` を除く）。

### M3: 検索 UI とフォルダツリー
- SearchView, SearchModal, FolderTreeSelector, 設定画面（インデックス対象範囲含む）, コマンド。
- **受け入れ**:
  - 検索パネルのツリーでフォルダのチェックを外すと、そのフォルダのノートが結果から即座に消える（再インデックスなし）。
  - 親を外して子を 1 つだけ選び直すと、親は indeterminate 表示になり、その子のノートだけが結果に出る。
  - 選択済みフォルダの下に新規フォルダを作ると、そのフォルダは自動的にチェック状態で表示される。
  - フォルダをリネームしてもチェック状態が保たれる。
  - 1,000 フォルダの Vault でツリーの初期描画が 100ms 以内。
  - 設定画面でインデックス対象範囲からフォルダを外すと該当チャンクが削除され、検索パネルではグレーアウト表示される。
  - チャンククリックで該当行にスクロール・ハイライトされる。

### M4: Google Drive 環境での堅牢化
- 競合コピー除外、リトライ、読み込みタイムアウト、lock、Vault キー引き継ぎ、保存先バリデーション。
- **受け入れ**（実際の Google Drive for desktop 環境で手動確認。結果を `docs/drive-test-report.md` に記録）:
  - ストリーミングモード・ミラーモード両方で初回インデックスが完了する。
  - 他デバイスで編集→同期されたノートが自動で再インデックスされる。
  - 同期中の大量 modify イベントでも UI が固まらない。
  - 2 台目の PC で同じ Vault を開くと、その PC 用のインデックスが別途作られ、1 台目のインデックスに影響しない。

### M5: 仕上げ
- `openai-compatible` プロバイダ、検索スコーププリセット、関連ノート、i18n 完備、README（日本語・英語）。
- **受け入れ**: §9.7 の全コマンドが動作。`npm run build` で警告なし、`npm test` 全通過、`eslint` エラーなし。

---

## 12. 未決事項（デフォルトで進めてよい）

| # | 論点 | デフォルト | 備考 |
|---|------|-----------|------|
| Q1 | デフォルト埋め込みモデル | `sirasagi62/ruri-v3-30m-ONNX`（当初は `Xenova/multilingual-e5-small`） | Ruri v3 の ONNX 版が利用可能になったため変更（`docs/decisions.md` D-013）。品質重視なら ruri-v3-130m や Ollama `bge-m3`、英語中心なら e5 |
| Q2 | ベクトル量子化（int8） | しない | 10 万チャンク超の需要が出たら検討 |
| Q3 | キーワード検索とのハイブリッド | v1 ではしない | 固有名詞検索に弱い場合の改善策として v2 で BM25 併用を検討 |
| Q4 | Markdown 以外（PDF・Canvas） | 対象外 | |
| Q5 | ファイル単位のスコープ指定 | しない（フォルダ単位のみ） | 個別除外は `excludePatterns` で対応 |
| Q6 | モバイル対応 | しない | インデックス保存とモデル実行の制約が大きい |

---

## 13. テスト要件

### 13.1 単体テスト（vitest、MUST）
**ScopeRules**
- ルートのみ include → 全ファイル in scope
- `{ "": include, "A": exclude }` → `A/x.md` out、`A/B/y.md` out、`C/z.md` in、`root.md` in
- `{ "": include, "A": exclude, "A/B": include }` → `A/B/y.md` in、`A/x.md` out、`displayState("A") === "indeterminate"`、`displayState("") === "indeterminate"`
- `toggle` を同じフォルダに 2 回 → 元のルールに戻る（正規化後）
- indeterminate のフォルダを toggle → 子孫ルールが消え checked になる
- 親と同じ状態のルールは `normalize` で除去される
- `renamePath("A", "X")` で `A`・`A/B` のキーが `X`・`X/B` に変わり、`AB`（前方一致だが別フォルダ）は変わらない
- 新規フォルダ `A/B/New` は `A/B` の状態を継承する

**Chunker**
- 見出しで分割され `headingPath` が正しい
- コードブロック内の `#` を見出しとみなさない
- 長いセクションが `maxChars` 以下に分割され、overlap が付与される
- 日本語の文境界（`。`）で分割される
- 800 文字の本文に短い節を 1,000 個続けても、結合後の本文が上限を超えず末尾まで残る
- 設定変更後の保存・再読込でも旧索引との不一致を検出する
- 1 ノートが上位 120 区画を占めても、条件に合う 20 ノートを取得できる
- フロントマターの tags/aliases が `embedText` に入り、`text` には入らない
- `startLine`/`endLine` が元ファイルの行番号と一致する
- 絵文字・サロゲートペアを含むテキストで文字数が正しい

**VectorStore**
- 追加・削除・フリースロット再利用
- コンパクション後も検索結果が同一
- 保存→読込のラウンドトリップで内容が一致
- サイズ不整合を破損として検出

**SearchEngine**
- 既知ベクトルで上位順序が正しい
- スコープ外チャンクが結果に含まれない
- ノート単位の集約と `maxChunksPerNote`
- `excludePaths` が効く

**Reconciler.diff**
- 新規・変更・削除・範囲外化・失敗再試行のそれぞれで正しい Operation を返す

### 13.2 手動テストチェックリスト
`docs/manual-test.md` にチェックリストを作成し、M2〜M4 の受け入れ基準をすべて項目化すること。

---

## 14. 実装上の注意（ハマりどころ）

1. **Vault への書き込み禁止**: インデックス・モデル・ログを Vault 内に書かない。`data.json` 以外は Vault 外。
2. **`onload` を重くしない**: インデックス読込・モデル初期化・差分スキャンは `app.workspace.onLayoutReady` 後に非同期で。起動直後の Vault `create` イベントは既存ファイル分が大量に飛ぶので、それより後に購読する。
3. **`data.json` の同期競合**: 2 台で同時に設定を変えると Drive が競合コピーを作る可能性がある。設定の保存は変更時のみ・500ms デバウンスで行い、頻繁に書かない（検索スコープのトグル連打で毎回保存しない）。
4. **パス区切り**: Vault 相対パスは常に `/`。インデックス保存先の絶対パスのみ `path` モジュールで OS ネイティブに扱う。
5. **Drive のストリーミングモード**: 未キャッシュのファイルを読むとダウンロードが発生し遅い。進捗表示で「ファイル読込中」と「埋め込み計算中」を区別して表示する。
6. **Worker と CSP**: Obsidian では Blob URL の Worker は動作する。WASM のロードに失敗する場合は `wasmPaths` をダウンロード済みファイルの Blob URL に向ける。
7. **アンロード**: `onunload` で Worker 終了、キュー停止、保留中の保存のフラッシュ、lock 削除を行う。イベント登録は `registerEvent` / `register` を使い、リークさせない。
8. **大きな Float32Array の保存**: `Buffer.from(float32.buffer, byteOffset, byteLength)` で直接書き込み、JSON 化しない。

---

## 付録 A: 主要シーケンス

### A.1 初回セットアップ
```
ユーザー: プラグイン有効化
  → onLayoutReady → IndexStorage.load() → インデックスなし
  → SearchView に「モデルをダウンロード（約55MB）」ボタン表示
ユーザー: ダウンロード承認
  → modelStore がダウンロード（進捗表示）→ Provider.init()
  → 「インデックスを作成（対象: N ノート）」ボタン表示
ユーザー: 作成
  → Reconciler → IndexQueue（mtime 降順）→ Indexer
  → 200 ファイルごとに保存 → 完了 Notice
```

### A.2 検索
```
入力 → 400ms デバウンス → Provider.embedQuery()（Worker 優先キュー）
  → SearchEngine.search(vec, { scope: settings.searchScope, ... })
  → 結果描画（前回の未完了クエリは AbortSignal でキャンセル）
```

### A.3 検索範囲の変更
```
ツリーのチェック操作 → ScopeRules.toggle → settings.searchScope 更新（保存は 500ms デバウンス）
  → 直前のクエリベクトルを再利用して SearchEngine.search() を再実行（再埋め込みしない）
```
