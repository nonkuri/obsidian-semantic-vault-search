# 設計判断ログ

仕様書（SPEC.md v1.0）から外れた点、仕様書に無いものを追加した点、仕様書が実装方法を委ねていた点の判断を記録する。

---

## D-001: スループット未達でも §5.4 のフォールバックは適用せず、デフォルトは `transformers` のまま

- **状況**: M0 スパイクで Transformers.js（WASM、4 スレッド）は Obsidian 内で動作したが、デフォルト `maxChars = 800` のチャンクで 5.5 チャンク/秒（i7-13700F）。§10 の目標 10 チャンク/秒（基準は Core i5）に届かない。詳細は `docs/spike-report.md`。
- **経緯**: 当初は §5.4 の手順どおりデフォルトを `ollama` にし、`transformers` を「実験的」とした。検討の結果、これを取り消した。
- **フォールバックを適用しない理由**:
  1. **プラグイン単体で使えなくなる。** Ollama は利用者が別途インストールし、`ollama pull` でモデル（bge-m3 は約 1.2 GB）を取得し、常駐させる必要がある。プラグインからは自動化できない（別ソフトのインストーラ実行は範囲外かつ不適切）。デフォルトにすると、インストール直後は何もできない。
  2. **基準環境で速くなる保証がない。** §10 の基準は Core i5 相当で GPU を前提としない。Ollama が GPU を使えるのは NVIDIA（CUDA）、一部の AMD（ROCm）、Apple Silicon（Metal）で、Intel の内蔵 GPU は Vulkan 経由で認識されても安定性に問題の報告がある。CPU 計算になると、bge-m3（約 5.7 億パラメータ）は e5-small（約 1.2 億）より計算量が大きく、内蔵方式より速いとは言えない（未計測）。
  3. **インデックスが大きくなる。** bge-m3 は 1024 次元（e5-small は 384）。10 万チャンクでベクトルだけで約 410 MB となり §10 のメモリ目標（追加 300 MB 以下）を超え、総当たり検索も約 106 ms の見込みで目標（100 ms）をわずかに超える。
  4. **未達の影響は初回に限られる。** 以降は変更されたノートだけを処理し、検索は 10〜24 ms で目標を大きく下回る。
- **判断**:
  - `DEFAULT_SETTINGS.provider = "transformers"`（§5.2 どおり）。設定画面の表示は「内蔵（Transformers.js・完全ローカル）」／「Built-in (Transformers.js, fully local)」とし、「実験的」の表記は付けない。
  - Ollama と OpenAI 互換 API は、品質や速度を求める利用者向けの選択肢として残す。Ollama 選択時に接続できなければ、インストールと `ollama pull <model>` を案内する Notice（15 秒）を出す。
  - §10 のスループット目標は、長いチャンクでは未達のまま受け入れる（README に目安を記載）。WebGPU バックエンドでの高速化は v1 の範囲外。

## D-002: モデル供給は customCache 方式、ORT グルーはビルド時に埋め込み・パッチ

- §5.3 の 2 案から customCache 方式を採用（理由は `docs/spike-report.md` §2.1）。
- `onnxruntime-web` を `onnxruntime-web/wasm` にエイリアスし、`ort-wasm-simd-threaded.mjs`（グルー）を Worker バンドルに文字列で埋め込む。実行時に Blob URL 化して `wasmPaths.mjs` に渡す。§14-6 の「`wasmPaths` をダウンロード済みファイルの Blob URL に向ける」の変形で、グルー（JS）はバンドル、`.wasm`（バイナリ）はダウンロードとした。グルーは小さい JS のため `main.js` に同梱しても §5.3 の「モデル・`.wasm` を同梱しない」に反しない。
- Obsidian の Worker は Node 統合が有効なため、Worker バンドルでは `process` を `undefined` に define し、グルーの Node 判定もビルド時に無効化する。期待する文字列が見つからなければビルドを失敗させる。
- ORT の `.wasm` も SHA-256・サイズをピン留めして検証する（§5.3 の SHOULD をモデル以外にも適用）。

## D-003: スレッド数の判定は「SharedArrayBuffer を postMessage できるか」で行う

- §5.3 は「`SharedArrayBuffer` が使えない場合は 1」とだけ規定。Obsidian では `crossOriginIsolated === false` だが SAB は feature flag で使えるため、`crossOriginIsolated` で判定すると常に 1 スレッドになってしまう。
- 実際に `MessageChannel` で SAB を送れるかを試して判定する。マルチスレッドでの初期化に失敗した場合は 1 スレッドで再試行する。

## D-004: Transformers.js は v3 系（3.8.1）を使用

- 仕様書（§5.2）が「Transformers.js v3」と指定しているため、新しいメジャーバージョンではなく v3 系の最新を固定した。ORT は transformers が依存する版をそのまま使い、`.wasm` の SHA-256 をこの版に合わせてピン留めしている。

## D-005: `chunks.json` は `{ nextId, chunks }` 形式で保存

- §4.3 は `ChunkRecord` の形のみ規定。「id は単調増加・再利用しない」を再起動後も保証するため、最大 id ではなく次に払い出す id（`nextId`）を一緒に保存する（全チャンク削除後でも id が巻き戻らない）。
- `chunks` は `ChunkRecord[]`。`vectors.f32`・`files.json`・`manifest.json` は仕様どおり。

## D-006: manifest の `chunkerParams` に `minChars` を含める

- §4.3 の `chunkerParams` は `maxChars / overlapChars / includeFrontmatter / includeTitle` の 4 項目だが、`minChars` もチャンク分割結果を変えるため、不一致判定（再構築の促し）の対象に含めた。

## D-007: 設定 `showScores` を追加

- §9.4 が「スコア（0.00 形式、設定で非表示可）」と要求している一方、§9.2 の `PluginSettings` に該当項目が無いため `showScores: boolean`（デフォルト `true`）を追加した。

## D-008: インデックス対象範囲の追加確認は設定画面を閉じたときに行う

- §8.6「範囲に加わったファイルは確認後キューに追加」。ツリーのチェックを付けるたびにダイアログを出すと操作できないため、設定タブを閉じた時点（`hide()`）でまとめて「N 件のノートをインデックスに追加します（推定 M 分）」と確認する。範囲から外れたファイルの削除はチェックを外した時点で即時に行う。
- 同様に、プロバイダ・モデル変更による再評価、除外パターン変更の反映、`maxFileSizeKB` 変更時のスキップ済みファイルの再試行も、設定を閉じたときに 1 回だけ行う（`data.json` の保存は 500ms デバウンス、§14-3）。

## D-009: 文分割で `.` は直後が空白・改行の場合のみ区切りとする

- §8.2-4 の文区切り「`。．.!?！？` + 改行」をそのまま適用すると `3.14`、`v1.0`、`example.com` などが分割されるため、半角 `.` は直後が空白／改行／末尾のときのみ文末とみなす。全角記号は従来どおり。

## D-010: 仕様書のディレクトリ構成に無い補助ファイル

責務を分けてテストしやすくするために追加した（いずれも仕様書の機能の範囲内）:

| ファイル | 内容 |
|----------|------|
| `src/indexing/filters.ts` | §8.1 の対象判定（glob 除外、隠しフォルダ、Drive 競合コピー）。純粋関数 |
| `src/embedding/workerProtocol.ts` | Worker とメインスレッド間のメッセージ型 |
| `src/ui/dialogs.ts` | 確認ダイアログ・テキスト入力ダイアログ（ダウンロード確認、再構築確認、プリセット名入力） |
| `src/virtual.d.ts` | esbuild の仮想モジュール（Worker 文字列、ORT グルー）の型宣言 |
| `tests/IndexQueue.test.ts`, `tests/filters-paths.test.ts` | 追加の単体テスト（キュー、glob、パス・Vault キー、設定マイグレーション、i18n キー一致、ORT ピン） |
| `vitest.config.ts`, `eslint.config.mjs`, `LICENSE` | ツール設定・ライセンス表記（MIT, nonkuri） |
| `docs/manual-test.md`, `docs/drive-test-report.md` | §13.2・M4 が要求する文書 |

## D-011: Vault キーの sanitize は仕様書の文字クラスどおり

- §4.2 の `[^A-Za-z0-9_\-ぁ-んァ-ヶ一-龠]` には長音符「ー」や「々」が含まれないため、これらも `_` に置換される（例: `ノート` → `ノ_ト`）。Vault キーはディレクトリ名に使うだけで表示されないため、仕様書の正規表現を変えずにそのまま実装した（変えると既存インデックスのキーが変わるため、後からの変更は避けるべき）。

## D-012: ステータスモーダルのノート数

- 「ノート数」はインデックス済み（`status: "indexed"`）の件数とし、サイズ超過でスキップしたファイルがあれば「（サイズ超過でスキップ N 件）」と併記する。ステータスバーの表示（`SVS: 準備完了 (N notes)`）と数字を一致させるため。

## D-013: 内蔵方式のデフォルトモデルを Ruri v3 30m に変更（§12 Q1）

- **状況**: §12 Q1 のデフォルト `Xenova/multilingual-e5-small` は、日本語の評価（JMTEB）で日本語特化の Ruri v3 に大きく劣る。Q1 の備考「ruri 系の ONNX 版が利用可能ならプリセット追加を検討」の条件が満たされた。
- **公開ベンチマーク**（JMTEB 平均 / 検索。出典: [cl-nagoya/ruri-v3-30m](https://huggingface.co/cl-nagoya/ruri-v3-30m) のモデルカード）:

  | モデル | パラメータ | 次元 | 平均 | 検索 | q8 ONNX |
  |---|---|---|---|---|---|
  | multilingual-e5-small | 118M | 384 | 69.52 | 67.27 | 約 118 MB |
  | multilingual-e5-base | 278M | 768 | 70.12 | 68.21 | 約 279 MB |
  | ruri-v3-30m | 37M | 256 | 74.51 | 78.08 | 約 37 MB |
  | ruri-v3-130m | 132M | 512 | 76.55 | 81.89 | 約 133 MB |

- **Obsidian 内での実測**（2026-12-04、i7-13700F、Obsidian 1.14.5、WASM 4 スレッド、日本語・英語混在のテスト Vault 52 ノート）:

  | | e5-small | ruri-v3-30m |
  |---|---|---|
  | 800 文字チャンクの埋め込み（バッチ 8） | 約 3 チャンク/秒 | **約 16 チャンク/秒** |
  | クエリ埋め込み p50 | 11 ms | 3 ms |
  | 自作の検索テスト（日英 13 問、上位 1 件が正解か） | 10/13 | 13/13 |
  | 初回ダウンロード（モデル + ORT） | 約 135 MB | 約 55 MB |

  §10 のスループット目標（10 チャンク/秒）を本機では満たすようになった（D-001 の未達が解消）。基準の Core i5 での値は未計測。
- **ONNX 版の選定**: 公式の ONNX 版は無い。`onnx-community/ruri-v3-30m-ONNX` はトークナイザのファイルが無く読み込めないため、`sirasagi62/ruri-v3-{30m,130m}-ONNX` をリビジョンと SHA-256 でピン留めした（Apache-2.0、元モデルと同じ）。元モデル（sentence-transformers、fp32）との出力のコサイン類似度は、30m の fp32 版で平均 0.9996、q8 版で平均 0.994、130m の q8 版で平均 0.978（6 文で確認）。130m は量子化の劣化がやや大きく、JMTEB 上の差がそのまま出るとは限らない。
- **判断**:
  - `DEFAULT_SETTINGS.transformersModelId = "sirasagi62/ruri-v3-30m-ONNX"`。プリセットは ruri-v3-30m / ruri-v3-130m / multilingual-e5-small / multilingual-e5-base の 4 つ。
  - Ruri v3 は日本語向けのモデルで、英語のみの文書の検索では e5 の方が安定する可能性がある。英語中心の Vault 向けに e5 はプリセットとして残す。
  - プレフィックスは Ruri v3 の検索用（クエリ `検索クエリ: `、文書 `検索文書: `）。v1/v2 用（`クエリ: ` / `文章: `）とは別の行を、より先に照合されるよう置いた。
  - 既存の利用者の `data.json` に保存済みのモデル ID はそのまま使う（自動で切り替えて再構築を強いることはしない）。モデルを変えると既存の仕組み（manifest の不一致判定）で再構築を促す。
