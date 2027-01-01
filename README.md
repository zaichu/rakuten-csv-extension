# 楽天証券 CSV ダウンロード拡張機能

楽天証券の各種ページから投資データをCSV形式で簡単にダウンロードできるChrome拡張機能です。

[![Version](https://img.shields.io/github/package-json/v/zaichu/rakuten-csv-extension?filename=package.json)](https://github.com/zaichu/rakuten-csv-extension)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-100%25-blue.svg)](https://www.typescriptlang.org/)

## 🌟 主な機能

### 拡張機能の特徴
- **🖱️ ワンクリック操作**: ポップアップから簡単ダウンロード
- **🎯 カテゴリ別選択**: データ種別ごとの選択的ダウンロード
- **🔄 自動処理**: 楽天証券サイトでのCSV保存操作を自動化
- **⚡ まとめて実行**: 選択した複数データを連続でダウンロード
- **🎨 コンパクトUI**: 幅350pxの小さなポップアップ
- **📱 レスポンシブ**: 高さが足りないときは一覧をスクロールして選択できます

## 📥 インストール

### Chrome Web Store から（推奨）
*公開準備中*

### 手動インストール（開発版）
1. このリポジトリをクローン
   ```bash
   git clone https://github.com/zaichu/rakuten-csv-extension.git
   cd rakuten-csv-extension
   ```

2. Node.js 26 系の最新版（`.nvmrc`）を選択して依存関係をインストール（nvm が必要）
   ```bash
   nvm install
   nvm use
   npm ci
   ```

3. 拡張機能をビルド
   ```bash
   npm run build
   ```

4. Chromeに読み込み
   - Chrome で `chrome://extensions/` を開く
   - 「デベロッパーモード」を有効にする
   - 「パッケージ化されていない拡張機能を読み込む」をクリック
   - `dist` フォルダを選択

## 🚀 使用方法

### 基本的な使い方

1. **楽天証券にログイン**
   - 楽天証券のWebサイトにログインします

2. **拡張機能を起動**
   - ブラウザのツールバーにある拡張機能アイコンをクリック

3. **データを選択**
   - ポップアップで取得したいデータ種別にチェック
   - カテゴリごとの一括選択も可能

4. **ダウンロード実行**
   - 「CSV ダウンロード」ボタンをクリック
   - 選択した種類とCSVの見出しが一致すると、保存を開始します。見出しだけのCSVも保存します。
   - 取得中にポップアップを閉じても、同じタブで開き直すと選択と進み具合が表示され、取得を中止できます。
   - 途中で取得に失敗すると、保存を開始した種類のチェックが外れます。そのまま「CSV ダウンロード」を押すと、残りの種類だけを取得します。
   - 拡張機能の処理が中断された場合は、自動で再開しません。ダウンロード先を確認し、未取得の種類だけを選んで再度実行してください。

### 対応データ種別

| 画面の分類 | 項目 | CSVの内容 | 証券Webの種類 |
|---|---|---|---|
| ポートフォリオ | 国内株式 | 保有銘柄残高 | `assetbalance` |
| ポートフォリオ | 投資信託 | 保有残高 | `fundbalance` |
| 収益情報 | 配当金・分配金 | 受取履歴 | `dividend` |
| 取引履歴 | 国内株式 | 実現損益 | `domesticstock` |
| 取引履歴 | 投資信託 | 実現損益 | `mutualfund` |

ポップアップから保存するときは、応答の `Content-Disposition`（`filename*`、`filename` の順）、リンクの `download` 属性、応答URL末尾のCSV名の順にファイル名を探します。名前がなければ `download.csv` を使います。取得した名前の拡張子が `.csv` でなければ保存しません。

### 証券Webからの取得

公開版は、証券Web（`https://shoken-webapp.pages.dev`）からの依頼だけを受け付けます。
証券Webから取得を依頼すると、CSVは証券Webに渡り、証券Webのサーバーに保存されます。ほかの送信先はありません。

画面のコンソールから依頼する例です(拡張機能IDは `chrome://extensions/` で確認できます)。

```js
const port = chrome.runtime.connect('<拡張機能ID>');
port.onMessage.addListener((message) => {
  if (message.type === 'result') {
    // CSVの本文には資産情報が入るため、種類と文字数だけを出す
    console.table(message.csvs.map(({ kind, content }) => ({ kind, length: content.length })));
    console.log(message.failures);
  } else {
    console.log(message);
  }
});
port.postMessage({ type: 'fetchLatestCsv', kinds: ['assetbalance', 'dividend'] });
```

| 方向 | メッセージ |
|------|------------|
| 画面 → 拡張機能 | `{ type: 'fetchLatestCsv', kinds: ['assetbalance', ...] }` |
| 拡張機能 → 画面 | `{ type: 'progress', state: 'login-wait' \| 'fetching' \| 'completed' \| 'failed', kind, reason }`（ログイン待ちでは `kind` を省略し、`reason` は失敗時のみ） |
| 拡張機能 → 画面 | `{ type: 'result', csvs: [{ kind, content, fetchedAt }], failures: [{ kind, reason, code }], timings: [{ stage, durationMs }] }`（`code` は省略される場合があります） |
| 拡張機能 → 画面 | `{ type: 'error', error }`（受け付けない依頼の場合） |
| 拡張機能 → 画面 | `{ type: 'error', error: '取得を中止しました' }`（実行中の取得を中止した場合。新しい依頼によるやり直し・楽天証券タブの終了で、残っている接続先に返す。依頼元が切断済みの場合は届かない） |

- 未ログインならログイン画面を開き、ログインの完了を待ちます（`state: 'login-wait'`）
- 取得の途中でログインが切れたら、残りの種類を試さずに `code: 'login-required'` で返します
- ポップアップからの取得が同じタブで動いているときは、始めずに `code: 'already-running'` で返します
- 取得結果にはCSV本文のほか、種類や取得時刻、失敗理由、処理時間が含まれます。氏名や口座番号などの個人情報を含むログやエラーは出しません。
- 文字コードはUTF-8として解釈し、解釈できない場合のみShift_JISとして解釈します
- 種類ごとにCSV保存要求を一度だけ横取りし、その応答から本文を取得します。端末に保存済みのファイルは読み取りません。

## 🔧 技術仕様

### アーキテクチャ
```
楽天証券サイト ←→ Content Script ←→ Background Script ←→ Popup UI
                     ↓
                 CSV ダウンロード
```

### 技術スタック
- **Frontend**: React 19 + TypeScript
- **Styling**: Tailwind CSS（ローカル semantic クラス）
- **Build**: Vite + esbuild
- **Testing**: Vitest + React Testing Library + Playwright
- **Code Quality**: ESLint + TypeScript strict mode

### プロジェクト構造
```
src/
├── popup/                    # ポップアップUI (幅350px)
│   ├── RakutenCsvExtensionApp.tsx  # メインアプリケーション
│   ├── index.tsx            # エントリーポイント
│   └── index.html           # ポップアップHTML
├── components/              # 再利用可能なUIコンポーネント
│   ├── CategorySection.tsx  # カテゴリ別オプション
│   ├── ProgressDisplay.tsx  # 進捗表示
│   ├── SelectionSummary.tsx # 選択状況の表示
│   ├── downloadOptions.ts   # ダウンロードオプション定義
│   └── ui/
│       ├── Header.tsx       # コンパクトヘッダー
│       ├── Footer.tsx       # フッター
│       ├── IconLabel.tsx    # アイコン付きラベル
│       └── Message.tsx      # 通知メッセージ
├── hooks/                   # カスタムフック
│   ├── useApplicationMessage.ts # メッセージ管理
│   └── useCsvDownload.ts    # CSV ダウンロード処理
├── content/                 # コンテンツスクリプト
│   ├── rakutenContentScript.ts # 楽天証券サイト操作
│   └── rakutenInterceptCsv.ts  # CSV保存要求の横取り
├── background/              # バックグラウンドサービス
│   ├── backgroundService.ts # イベント配線・メッセージルーティング・タブ状態
│   ├── downloadStepExecutor.ts # ダウンロードステップ実行
│   └── externalRequestHandler.ts # 外部ページ(shoken-webapp)からの取得依頼
├── config/                  # 設定
│   └── csvDownloadConfigs.ts # CSVダウンロード設定
├── types/                   # TypeScript型定義
│   ├── extension.ts         # 拡張機能関連
│   ├── rakuten.ts          # 楽天証券データ
│   └── ui.ts               # UI コンポーネント
├── utils/                   # ユーティリティ
│   ├── rakutenUtils.ts     # 楽天証券固有処理
│   ├── domUtils.ts         # DOM操作ヘルパー
│   ├── asyncUtils.ts       # 非同期ヘルパー
│   └── csvDecoder.ts       # CSVの文字コード判定
├── styles/
│   └── tailwind.css        # Tailwind CSS
└── tests/
    └── setup.ts            # Vitestセットアップ(chrome APIモック)
e2e/
├── smoke.spec.ts           # Playwrightスモークテスト
├── fund-possess.spec.ts    # 投資信託の保有残高オプションのE2Eテスト
├── fetch-latest-csv.spec.ts # 画面からのCSV本文取得のE2Eテスト
└── fixtures/rakuten-mock/  # 楽天証券の疑似ページ(E2E用)
```

## 🛡️ セキュリティとプライバシー

### データの取り扱い
- ポップアップからダウンロードしたCSVは、端末のダウンロード先に保存されます。
- 証券Webから取得を依頼したときだけ、CSVが証券Webに渡り、そのサーバーに保存されます。ほかには送りません。

### 使用権限
| 権限 | 理由 |
|-----|------|
| `host_permissions` | 楽天証券（`https://*.rakuten-sec.co.jp/*`）のタブを見つけ、CSVの保存操作を行うため |
| `externally_connectable` | 証券Web（`https://shoken-webapp.pages.dev`）からCSVの取得依頼を受けるため |

詳細は [プライバシーポリシー](PRIVACY_POLICY.md) をご覧ください。

## 🔄 自動化される操作フロー

CSVファイルは楽天証券サイト自身の「CSVで保存」機能が生成し、拡張機能はその操作を自動化します。

### 保有銘柄の取得
1. 保有銘柄ページへ遷移
2. CSV保存ボタンを押下

### 投資信託の保有残高の取得
1. 投資信託の保有一覧ページへ遷移
2. CSV保存ボタンを押下

### 配当金・分配金の取得
1. 配当金・分配金ページへ遷移
2. 表示期間を「すべて」に設定
3. 「表示する」ボタンをクリック
4. CSV保存ボタンを押下

### 国内株式の実現損益の取得
1. 実現損益ページへ遷移（国内株式はデフォルトタブ）
2. 表示期間を「すべて」に設定
3. 「この条件で表示する」ボタンをクリック
4. CSV保存ボタンを押下

### 投資信託の実現損益の取得
1. 実現損益ページへ遷移
2. 「投資信託」タブを選択
3. 表示期間を「すべて」に設定
4. 「この条件で表示する」ボタンをクリック
5. CSV保存ボタンを押下

## 💻 開発

### 開発環境のセットアップ
Node.js は 26 系の最新版を使用します。`.nvmrc`・`package.json` の `engines.node`・CI を 26 系にそろえています。
undici が要求する Node.js 22.19.0 以上を満たし、Zstandard API がない旧版でのテスト起動失敗を防ぐためです。

```bash
# プロジェクトのクローン
git clone https://github.com/zaichu/rakuten-csv-extension.git
cd rakuten-csv-extension

# Node.js のインストール・選択（nvm）
nvm install
nvm use

# lockfile に沿った依存関係のインストール
npm ci

# 開発サーバーの起動
npm run dev

# ビルド（本番用）
npm run build

# 公開版（dist）に加えて、http://localhost からの依頼も受け付けるテスト版（dist-test）を作成
npm run build:test

# 公開版の ZIP を一時的に作成して接続設定と権限を確認
python3 scripts/test-public-zip.py

# テストの実行
npm run test

# リンティング
npm run lint
```

### 開発ガイドライン
- **TypeScript**: 厳密な型チェックを有効にしています
- **React 19**: 最新のReact機能を活用
- **コンポーネント設計**: 再利用可能で小さなコンポーネント
- **フック活用**: ロジックの分離とテスタビリティの向上
- **レスポンシブデザイン**: 幅350pxのポップアップに最適化

### バージョン管理
バージョンのソースは `package.json` です。`manifest.json` の `version` フィールドは `0.0.0` のプレースホルダで、`npm run build` 実行時に `scripts/build-extension.mjs` が `package.json` の version を読み取り `dist/manifest.json` へ反映します。

main への PR マージ後、GitHub Actions が `npm version patch --no-git-tag-version` で `package.json` / `package-lock.json` を更新する patch version bump PR を自動作成します。手動でバージョンを書き換える必要はありません。

### アイコンとストア掲載素材

アイコンは1ファイルを正本として、ストア掲載と拡張機能本体で共通利用します。

- [`assets/chrome-web-store/store-icon-128.png`](assets/chrome-web-store/store-icon-128.png): `manifest.json` とChrome Web Storeで共通利用する唯一のアイコン正本
- [`assets/chrome-web-store/`](assets/chrome-web-store/): Chrome Web Storeのスクリーンショット、プロモーション画像、共通アイコン
- [`release/`](release/): `main` の最新コミットから生成した拡張機能パッケージと掲載素材ZIP

ビルド時は共通アイコンだけを `dist/assets/chrome-web-store/` にコピーします。

### テスト
```bash
# 全テストの実行
npm run test

# カバレッジ付きテスト
npm run test:coverage
```

## 🔍 トラブルシューティング

### よくある問題

**Q: CSV ダウンロードが動作しない**
- A: 楽天証券にログインしているか確認してください
- A: ページが完全に読み込まれるまで待ってから実行してください

**Q: 拡張機能のアイコンが表示されない**
- A: `chrome://extensions/` で拡張機能が有効になっているか確認してください

**Q: 一部のデータが取得できない**
- A: 楽天証券のサイト仕様変更の可能性があります
- A: Issues にて報告いただければ対応いたします

### デバッグ方法
1. Chrome DevTools のコンソールでエラーログを確認
2. 拡張機能の背景ページ（chrome://extensions/ → 詳細 → 背景ページ）でログを確認
3. 楽天証券ページでコンテンツスクリプトのエラーを確認

## 🤝 貢献

### 貢献方法
1. このリポジトリをフォーク
2. フィーチャーブランチを作成 (`git checkout -b feature/AmazingFeature`)
3. 変更をコミット (`git commit -m 'Add some AmazingFeature'`)
4. ブランチにプッシュ (`git push origin feature/AmazingFeature`)
5. プルリクエストを作成

### 貢献ガイドライン
- **コード品質**: ESLint ルールに従ってください
- **型安全性**: TypeScript の型定義を必ず追加してください
- **テスト**: 新機能には必ずテストを追加してください
- **ドキュメント**: README の更新も忘れずに行ってください

## 📝 ライセンス

このプロジェクトはMITライセンスの下で公開されています。詳細は [LICENSE](LICENSE) ファイルをご覧ください。

## 🙏 謝辞

- 楽天証券のWebサービス
- React および TypeScript コミュニティ
- Chrome Extensions APIの提供

## 📞 サポート

- **バグ報告**: [GitHub Issues](https://github.com/zaichu/rakuten-csv-extension/issues)
- **機能要望**: [GitHub Discussions](https://github.com/zaichu/rakuten-csv-extension/discussions)
- 脆弱性は [GitHub の Security タブ](https://github.com/zaichu/rakuten-csv-extension/security) の「Report a vulnerability」から非公開で報告してください。ボタンがない場合も詳細は公開しないでください。

---

**⚠️ 重要な注意事項**

この拡張機能は非公式のツールです。使用にあたっては以下の点にご注意ください：

- 楽天証券の利用規約に従ってご使用ください
- 投資判断は自己責任で行ってください
- データの正確性については保証いたしません
- 楽天証券のサイト仕様変更により動作しなくなる可能性があります

**🔒 プライバシーとセキュリティ**

CSVの保存先と使用権限は [プライバシーポリシー](PRIVACY_POLICY.md) をご確認ください。
