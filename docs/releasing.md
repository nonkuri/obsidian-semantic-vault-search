# リリースとコミュニティディレクトリへの登録

Obsidian のコミュニティプラグインとして公開するための手順と、提出前の確認事項をまとめる。

参照した公式資料（2026-12-05 時点、[obsidianmd/obsidian-developer-docs](https://github.com/obsidianmd/obsidian-developer-docs) の内容）:

- [Submit your plugin](https://docs.obsidian.md/Plugins/Releasing/Submit+your+plugin)
- [Developer policies](https://docs.obsidian.md/Developer+policies)
- [Submission requirements for plugins](https://docs.obsidian.md/Plugins/Releasing/Submission+requirements+for+plugins)
- [Plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines)
- [Manifest](https://docs.obsidian.md/Reference/Manifest)
- [Release your plugin with GitHub Actions](https://docs.obsidian.md/Plugins/Releasing/Release+your+plugin+with+GitHub+Actions)

> 登録方法は変わっている。以前は `obsidianmd/obsidian-releases` の `community-plugins.json` に PR を出していたが、現在は [community.obsidian.md](https://community.obsidian.md) から Web で申請し、自動審査を受ける。

---

## 1. リリース手順

### 1.1 初回だけ行う設定

GitHub のリポジトリで **Settings → Actions → General → Workflow permissions** を開き、**Read and write permissions** を選んで保存する（`.github/workflows/release.yml` がリリースを作るため）。

### 1.2 毎回の手順

1. バージョンを決める（`x.y.z` 形式のみ。`v` を付けない）。
2. 次の 3 ファイルを更新する。
   - `manifest.json` の `version`
   - `package.json` の `version`
   - `versions.json` に `"<新バージョン>": "<minAppVersion>"` を追加
3. `minAppVersion` を見直す。新しく使い始めた Obsidian API があれば、その API が入ったバージョン以上にする（`versions.json` の値も合わせる）。
4. ローカルで確認する（`npm run lint` はエラー 0 件であること）。

   ```
   npm test
   npm run lint
   npm run build
   ```

5. コミットして `main` に push する。**コミュニティディレクトリは既定ブランチの HEAD にある `manifest.json` を読む**ため、タグより先に push しておく。
6. バージョンと同じ名前の注釈付きタグを作って push する。

   ```
   git tag -a 0.1.0 -m "0.1.0"
   git push origin 0.1.0
   ```

7. GitHub Actions の「Release Obsidian plugin」が、タグと `manifest.json`・`versions.json` の一致を確認し、lint・テスト・ビルドのあと、`main.js`・`manifest.json`・`styles.css` を添付した**下書きリリース**を作る（ビルド来歴の attestation 付き）。
   - 依存の `onnxruntime-node`（プラグインには含まれない）がインストール時に CUDA 用バイナリを取りに行って失敗するため、ワークフローでは `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` を指定している。
   - attestation はリポジトリが private の間は実行しない設定にしている。
8. GitHub の Releases で下書きを開き、リリースノートを書いて **Publish release** を押す。

タグ名・リリースのタグは `manifest.json` の `version` と完全に一致している必要がある（Obsidian はこのタグのリリースからファイルを取得する）。`minAppVersion` を上げた場合、古い Obsidian の利用者には `versions.json` をもとに対応する旧バージョンが配布される。

---

## 2. コミュニティディレクトリへの申請（初回のみ）

1. 上記の手順で `0.1.0` のリリースを公開しておく。
2. [community.obsidian.md](https://community.obsidian.md) に Obsidian アカウントでサインインする。
3. プロフィールに GitHub アカウントを連携する（リポジトリの所有者確認に使われる）。
4. 「Add your plugin」からこのリポジトリを追加する。
5. 自動審査の結果が表示される。エラーが残っている間は Obsidian からインストールできない。修正したら**バージョンを上げて新しいリリースを作る**（同じバージョンのリリースを差し替えない）。
6. 公開後は、フォーラムの Share & showcase や Discord の `#updates` で告知できる。

2 回目以降のリリースは申請不要。GitHub でリリースを公開すれば、利用者の Obsidian に更新が届く。

---

## 3. 提出前チェックリスト

### リポジトリ

- [x] ルートに `README.md`・`LICENSE`・`manifest.json` がある
- [x] `versions.json` がある
- [x] リリース用ワークフロー（`.github/workflows/release.yml`）がある
- [x] `main.js` はリポジトリに含めず、リリースに添付する（`.gitignore` 済み）
- [x] サンプルプラグインのコード・名前（`MyPlugin` など）が残っていない
- [x] GitHub リポジトリが public になっている（審査はソースを GitHub で読むため必須）
- [x] Issues が有効になっている
- [x] `0.1.0` のリリースが公開されている（2026-12-05）

### manifest.json

- [x] `id`（`semantic-vault-search`）：小文字とハイフンのみ、`obsidian` を含まず、`plugin` で終わらない
- [x] `name`（`Semantic Vault Search`）：「Obsidian」「Plugin」を含まず、ASCII のみ
- [x] `description`：250 文字以内（194 文字）、動詞で始まり、ピリオドで終わり、絵文字・特殊文字なし（以前の版にあった en dash「–」は削除した）
- [x] `isDesktopOnly: true`（Node.js の `fs`・`path`・`os`・`crypto` と Electron を使うため必須）
- [x] `fundingUrl` なし（寄付を受け付けないため）
- [x] `minAppVersion: 1.13.0`（0.1.1 から。設定画面の `getSettingDefinitions()` と `setDestructive()` のため。0.1.0 は 1.5.0）。`npm run lint` の `no-unsupported-api` で、これより新しい API の使用は検出されない。1.13.1 以降の機能（設定グループの検索、スライダーの `displayFormat`）や 1.14.0 以降の `id` は使わない
- [ ] 申請前に、`id` が既存のプラグインと重複していないことを [community.obsidian.md/plugins](https://community.obsidian.md/plugins) で確認する

### 開発者ポリシー

| 項目 | 状況 |
|------|------|
| コードの難読化をしない | OK。`main.js` は esbuild で minify しているがソースは公開。minify は難読化に当たらない |
| 広告・クライアント側テレメトリなし | OK |
| 自分自身や依存関係をインストール・更新しない | **要注意**（下記 4.1） |
| 有料・アカウント必須 | なし（README に明記） |
| ネットワーク利用の開示 | README「Network use」「通信」に接続先・内容・理由を表で記載 |
| Vault 外のファイルへのアクセスの開示 | README「Files outside the vault」「Vault 外のファイル」に場所・中身・理由を記載 |
| LICENSE と同梱物のライセンス表示 | `LICENSE`（MIT）と `THIRD_PARTY_NOTICES.md`（Transformers.js の Apache-2.0 全文など） |
| 「Obsidian」商標を公式と誤解させない | OK（名前・説明に使っていない） |
| フォークではない | OK |

---

## 4. 審査で指摘されうる点

### 4.1 実行時の WebAssembly ダウンロード（ポリシー上のリスク）

開発者ポリシーは「Install or update themselves or their dependencies」を禁止している。内蔵プロバイダは、初回に ONNX Runtime Web の実行ファイル `ort-wasm-simd-threaded.wasm`（約 11 MB）を `cdn.jsdelivr.net` から取得する（SPEC §5.3、D-002）。モデルの重み（データ）と違い、これは実行コードなので、依存関係のインストールと判断される可能性がある。

現状の対策：

- ダウンロード前にファイル・サイズ・取得元を示して確認を取る
- バージョンを固定し、SHA-256 を照合する（`src/embedding/modelStore.ts` の `ORT_WASM_SHA256`）
- 自動更新はしない（バージョンはプラグインのリリースでのみ変わる）
- README に取得元と理由を明記

指摘を受けた場合の代替案：`.wasm` を `main.js` に埋め込む（esbuild の `binary` ローダー）。`main.js` は約 0.7 MB から約 15 MB（base64 化のため）に増えるが、モデル以外の実行コードはすべてリリースに含まれる。Obsidian が配布するのは `main.js`・`manifest.json`・`styles.css` の 3 ファイルだけなので、`.wasm` を別ファイルとしてリリースに添付する方法は使えない。

### 4.2 自動審査（eslint-plugin-obsidianmd）

自動審査は Obsidian 公式の [`eslint-plugin-obsidianmd`](https://www.npmjs.com/package/eslint-plugin-obsidianmd) に基づくと考えられる。このリポジトリの `npm run lint` は同じ `recommended` 設定でプロジェクトルート全体（`manifest.json`・`package.json`・`LICENSE`・`tests/` を含む）を検査する。**エラーは 0 件にしてから提出すること。**

2026-12-05 時点（`eslint-plugin-obsidianmd` 0.6.0）で、エラー・警告とも 0 件。

0.1.0 では `minAppVersion` が 1.5.0 だったため、1.13.0 の API が必要な警告（`setWarning` の非推奨、`getSettingDefinitions()` 未実装）を残していた。0.1.1 で `minAppVersion` を 1.13.0 に上げて対応した。

- 設定画面は `getSettingDefinitions()` で定義し、`display()` は実装しない。値の読み書きは `getControlValue` / `setControlValue` で `data.json` と端末ごとの設定（`LocalSettings`）に振り分ける
- 標準のコントロールにない行（フォルダツリー、モデルファイルの状態、接続テスト、API キーの伏せ字入力、チャンクサイズ、保存先）は `render` で描く
- 重い処理（プロバイダの再初期化、対象の追加の確認など）は、これまでどおり設定を閉じたとき（`hide()`）にまとめて行う。比較の基準は「最後に適用した設定」で、起動時に作る。Obsidian は起動時（設定検索の索引作り）にも `getSettingDefinitions()` を呼び、タブを開くときには呼ばないことがあるため、そこでは基準を作らない
- 確認ダイアログの危険な操作のボタンは `setWarning()` から `setDestructive()` に置き換えた
- `getLanguage()`（1.8.7 以降）で Obsidian の UI 言語を取得する
- `revealLeaf()` は 1.7.2 以降 Promise を返すので、そのまま `await` する

注意：審査ボットの実際の設定はこの `recommended` と異なる可能性がある。TypeScript 7 では `typescript-eslint` が動かないため、TypeScript は 5 系のままにする。

### 4.3 0.1.0 の自動審査結果（2026-12-05）

コミュニティディレクトリの自動審査は、手元の `npm run lint` より厳しい判定をすることがある。結果と対応：

| 区分 | 指摘 | 対応 |
|------|------|------|
| **Error** | `obsidianmd/no-unsupported-api`：`src/main.ts` の `await workspace.revealLeaf(leaf)`（Promise を返すのは 1.7.2 以降） | 手元の lint では検出されなかった。0.1.1 で `minAppVersion` を 1.13.0 に上げたので、そのまま `await` する |
| Warning | CSS `css-masks` が Obsidian 1.4.5 で一部非対応（`styles.css` の `mask-image: none`） | 削除。Obsidian のチェック記号のマスクは `:checked::after` にしか付かず、「一部選択」は `checked = false` なので不要だった |
| Warning | 依存の脆弱性（`sharp`、`tar`） | `package.json` の `overrides` で修正版に上げた。どちらも Transformers.js の Node 用機能が使うもので、`main.js` には含まれない |
| Warning / Recommendation | `getSettingDefinitions()` 未実装、`display` と `setWarning` が非推奨 | 0.1.1 で `minAppVersion` を 1.13.0 に上げて対応（4.2 参照） |
| Warning | Direct Filesystem Access（Node.js `fs`） | 設計上必要（インデックスを Vault 外に置くため）。README の「Files outside the vault」で開示済み |
| Recommendation | Vault Enumeration、Local Storage | 前者はインデックス対象の列挙に必要。後者は端末ごとの設定（保存先・API キーなど）を同期させないため。README で説明済み |

修正後は、ディレクトリの **Review branch** で `main` を事前に審査してから、新しいバージョンをリリースする。

### 4.4 その他のガイドライン

- コマンド ID にプラグイン ID を含めない：OK（`open-search-view` など）
- コマンド名にプラグイン名・「command」を含めない：OK
- デフォルトのホットキーなし：OK
- UI はセンテンスケース：英語の UI 文字列は概ね OK
- 設定の見出しに「settings」を含めない：英語は OK（「Advanced」）
- `innerHTML` 不使用、外部通信は `requestUrl`：OK
- `onunload` でリーフを detach しない：OK
- `console.log` なし（`console.warn` のみ）：OK
- タイマーは `window.setTimeout` などを使う（ポップアウトウィンドウ対応）：OK。テストでは `tests/setup.ts` が Node のグローバルを `window` として使えるようにしている
- 設定フォルダ名を `.obsidian` に固定しない（`Vault#configDir` を使う）：OK
