# M0 技術検証スパイク報告

- 日付: 2026-12-04
- 対象: Transformers.js（Web Worker 内）+ `Xenova/multilingual-e5-small`（q8）を Obsidian 内で動かし、日本語文の埋め込みを取得できるか
- 結論: **動作する（customCache 方式を採用）。デフォルトのチャンク長（maxChars 800）では §10 のスループット目標（10 チャンク/秒）に届かないが、§5.4 のフォールバック（デフォルトを Ollama にする）は適用せず、Transformers をデフォルトのまま採用した**（`docs/decisions.md` D-001）。

## 1. 計測環境

| 項目 | 値 |
|------|----|
| CPU / RAM | Intel Core i7-13700F（16C/24T）/ Windows 11 Home |
| Obsidian | 1.14.5（インストーラ版 Electron、別プロファイル `--user-data-dir` で起動） |
| ライブラリ | `@huggingface/transformers` 3.8.1、`onnxruntime-web` 1.22.0-dev.20250409-89f8206ba4（transformers の依存）|
| バックエンド | ORT WASM（SIMD + threads）。WebGPU は使わない |
| モデル | `Xenova/multilingual-e5-small` revision `761b726dd34fb83930e26aab4e9ac3899aa1fa78`、`onnx/model_quantized.onnx`（約 118 MB） |

基準環境（§10: Core i5 相当）より速い CPU での値である点に注意。

## 2. 方式

### 2.1 モデルファイルの供給: customCache 方式（採用）

§5.3 の 2 案のうち **`env.useCustomCache = true` + `env.customCache`** を採用した。

- Worker 内の `customCache.match(key)` が `postMessage` でメインスレッドへ問い合わせる。メイン側は `INDEX_ROOT/models/<repo>/<file>` を Node `fs` で読み、`ArrayBuffer` を Transferable で返す。Worker 側は `new Response(buffer)` を返す。
- `put()` は何もしない（ダウンロードはメイン側の `ModelStore` が `requestUrl` で行い、Worker からのネットワークアクセスは発生しない）。
- `env.allowRemoteModels = false`。`allowLocalModels = true` + `localModelPath = "/models/"` としているが、すべてのキーは customCache が先に応答するため実際の fetch は発生しない（両方 false にすると Transformers.js が初期化時にエラーを出すため）。
- ローカル URL 供給方式（Blob URL や `app://` URL を `localModelPath` に向ける）は、ファイルごとに URL を作る必要があり、Transformers.js のパス組み立てと噛み合わせるのが煩雑なため不採用。

### 2.2 ORT の WASM 供給

- `onnxruntime-web` を **`onnxruntime-web/wasm`**（WASM 専用ビルド）にエイリアスした。
- この dev ビルドの WASM 版はグルーコード（`ort-wasm-simd-threaded.mjs`）を内包せず、既定では jsDelivr から動的 import しようとする。そこで esbuild プラグインでグルーを文字列として Worker バンドルに埋め込み、実行時に Blob URL 化して `env.backends.onnx.wasm.wasmPaths = { mjs: <blobURL> }` に渡す。
- `.wasm` 本体（約 11 MB、SHA-256 ピン留め）は `main.js` に同梱せず、初回にモデルと一緒に jsDelivr からダウンロードし、`wasmBinary`（ArrayBuffer）として渡す。

### 2.3 Obsidian 固有のハマりどころと対処

| 症状 | 原因 | 対処 |
|------|------|------|
| `Invalid URL` で Worker 初期化失敗 | グルーが `new URL("ort-wasm-simd-threaded.wasm", import.meta.url)` を即時評価し、`import.meta.url` が Blob URL のため失敗 | ビルド時に該当式を定数文字列へ置換（`wasmBinary` を渡すので URL は使われない） |
| Obsidian 内でだけ `env.backends.onnx` が undefined | **Obsidian の Worker は Node 統合が有効**（`process.release.name === "node"`）。Transformers.js が Node 環境と判定し `onnxruntime-node` を探す | Worker バンドルのみ esbuild `define: { process: "undefined" }` |
| グルーが `worker_threads` を import しようとする | グルー内の `typeof globalThis.process?.versions?.node == 'string'` 判定 | ビルド時に判定式を `false` に置換し、先頭に `const process = undefined;` を挿入 |
| `crossOriginIsolated === false` なのにスレッドが使える | Obsidian は `SharedArrayBuffer` を feature flag で有効化している | スレッド数判定は `crossOriginIsolated` ではなく「SAB を `postMessage` できるか」で行う |

置換対象の文字列が見つからない場合はビルドを失敗させ、ORT のバージョン更新時に気付けるようにしている（`esbuild.config.mjs`）。

## 3. 計測値

### 3.1 Obsidian 内（4 スレッド、SAB 使用可）

| 項目 | 値 |
|------|----|
| モデルロード時間（Worker 起動〜セッション作成） | 1.7 秒 |
| プラグイン有効化〜インデックス読込・モデルロード完了 | 2.5 秒（`onload` 同期部分を含む有効化自体は 30 ms） |
| クエリ埋め込み（短文 1 件） | p50 11 ms |
| 検索レイテンシ（クエリ埋め込み + 総当たり、2,114 チャンク） | 10〜24 ms |
| メインスレッド JS ヒープ（スパイク時点） | 約 35 MB（ORT の WASM 線形メモリは Worker 側で別） |

文書埋め込みのスループット（バッチ 8、チャンク長ごと）:

| チャンク長（文字） | チャンク/秒 |
|------|------|
| 150 | 37.8 |
| 300 | 18.9 |
| 500 | 10.4 |
| 800 | 5.5 |

### 3.2 参考: ブラウザ（Chromium、crossOriginIsolated あり）

| チャンク長 | 1 スレッド | 4 スレッド |
|------|------|------|
| 150 | 約 20 | 56〜66 |
| 300 | 約 10 | 17〜22 |
| 800 | 約 3 | 約 5 |

### 3.3 実 Vault 規模での確認（M2 実施時）

1,006 ノート（短めの日本語・英語混在ノート、平均チャンク長は短い）のテスト Vault で、初回インデックスは 1,005 ノート / 2,114 チャンクを **115 秒（19.5 チャンク/秒）** で完了した。チャンクが短いため 800 文字のときより速い。

総当たり検索のみ（10 万チャンク × 384 次元、vitest 上）: 39.8 ms。

## 4. 判断

- 機能面: Worker 内で日本語文の埋め込みが取得でき、検索品質（日英クロスリンガル含む）も実用的。**Transformers プロバイダは採用（実装済み）**。
- 性能面: §10 の目標「10 チャンク/秒以上」に対し、デフォルト `maxChars = 800` の長いチャンクでは本機（基準より高速な i7）でも **5.5 チャンク/秒** で未達。基準の Core i5 ではさらに遅くなる見込み。
- 当初は §5.4 に従いデフォルトを `ollama` に変更したが、検討の結果これを取り消し、**`transformers` をデフォルトのまま採用**した。理由は `docs/decisions.md` D-001 に記録した（要旨: Ollama は別途インストールが必要でプラグイン単体では使えず、GPU の無い基準環境では速くなる保証もない）。
- スループット未達はインデックス作成の初回にのみ効く（以降は変更されたノートだけを処理し、検索は 10〜24 ms）。改善の余地として WebGPU バックエンドの利用が考えられるが、v1 の範囲外とした。

## 5. 追記（2026-12-04）: デフォルトモデルの変更

その後、デフォルトモデルを `sirasagi62/ruri-v3-30m-ONNX`（Ruri v3 30m、q8）に変更した。同じ環境の Obsidian 内で、800 文字チャンクの埋め込みは約 16 チャンク/秒（e5-small は同条件で約 3 チャンク/秒）となり、本機では §10 の目標を満たす。customCache 方式・ORT の供給方法はそのまま使える。詳細は `docs/decisions.md` D-013。
