# Local Image Compress

クラウドサービスや API を使わず、コンピューターとモバイル端末の Obsidian Vault 内で PNG と JPEG ファイルを直接圧縮します。品質を損なわずに、画像が占めるディスク容量を 30～70% 削減できます。

スマートフォンやタブレットでは、プラグインはモバイル向けの安全な制限内で動作します。圧縮ワーカーは 1 つで、入力ファイルは最大 25 MB / 5,000 万画素までです。これを超えるファイルは明確な理由とともにスキップされます。バックアップフォルダーをシステムのファイルマネージャーで開く機能はデスクトップ専用のままです。

Read in your language: [English](https://github.com/Haperone/local-image-compress/blob/main/README.md) • [العربية](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ar.md) • [Deutsch](https://github.com/Haperone/local-image-compress/blob/main/assets/README.de.md) • [Español](https://github.com/Haperone/local-image-compress/blob/main/assets/README.es.md) • [فارسی](https://github.com/Haperone/local-image-compress/blob/main/assets/README.fa.md) • [Français](https://github.com/Haperone/local-image-compress/blob/main/assets/README.fr.md) • [Bahasa Indonesia](https://github.com/Haperone/local-image-compress/blob/main/assets/README.id.md) • [Italiano](https://github.com/Haperone/local-image-compress/blob/main/assets/README.it.md) • [Nederlands](https://github.com/Haperone/local-image-compress/blob/main/assets/README.nl.md) • [Polski](https://github.com/Haperone/local-image-compress/blob/main/assets/README.pl.md) • [Português](https://github.com/Haperone/local-image-compress/blob/main/assets/README.pt.md) • [Português (Brasil)](https://github.com/Haperone/local-image-compress/blob/main/assets/README.pt-br.md) • [Русский](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ru.md) • [ไทย](https://github.com/Haperone/local-image-compress/blob/main/assets/README.th.md) • [Türkçe](https://github.com/Haperone/local-image-compress/blob/main/assets/README.tr.md) • [Українська](https://github.com/Haperone/local-image-compress/blob/main/assets/README.uk.md) • [Tiếng Việt](https://github.com/Haperone/local-image-compress/blob/main/assets/README.vi.md) • [日本語](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ja.md) • [한국어](https://github.com/Haperone/local-image-compress/blob/main/assets/README.ko.md) • [中文简体](https://github.com/Haperone/local-image-compress/blob/main/assets/README.zh-cn.md) • [中文繁體](https://github.com/Haperone/local-image-compress/blob/main/assets/README.zh-tw.md)

![Local Image Compress features](https://raw.githubusercontent.com/Haperone/local-image-compress/main/assets/Features.gif)

### 目次
- [機能](#機能)
- [対応形式](#対応形式)
- [設定](#設定)
- [仕組み](#仕組み)
- [データ保存とバックアップ](#データ保存とバックアップ)
- [自動化](#自動化)
- [Paste Image Rename との連携](#paste-image-rename-との連携)
- [プライバシーと外部動作](#プライバシーと外部動作)
- [ヒント](#ヒント)
- [よくある質問](#よくある質問)
- [ライセンス](#ライセンス)

### 機能
- **ローカル圧縮**: PNG と JPEG 画像をローカルで圧縮します。
- **コマンド**:
  - **ノート内の全画像を圧縮**: アクティブなノートから参照または使用されている画像を処理します。
  - **フォルダー内の全画像を圧縮**: 選択したフォルダー内の対応画像を、出力フォルダーを除いて圧縮します。
  - **Vault 内の全画像を圧縮**: 出力フォルダーを除く Vault 全体をスキャンします。
  - **圧縮済みファイルを移動**: 圧縮結果を元ファイルの場所へ移動します。移動前に元版と圧縮版の両方をバックアップします。
- **自動化**:
  - 新しいファイルが追加されたときに自動圧縮
  - 未圧縮画像数がしきい値に達し、ユーザーが非アクティブになった後にバックグラウンド圧縮
- **UI と利便性**:
  - ファイルとフォルダーのコンテキストメニュー
  - 詳細なツールチップ付きの削減容量表示
  - ステータスバーの進行状況表示
- **安全性と信頼性**:
  - 処理済みファイルのキャッシュとキャッシュバックアップ
  - 圧縮済みファイルを移動する前のバックアップと自動削除

### 対応形式
- PNG（`imagequant` WASM パイプライン）
- JPEG/JPG（`mozjpeg` WASM パイプライン）

WebP、GIF、BMP、HEIC/HEIF、AVIF は、このリリースにエンコーダーが含まれていないため意図的にスキップされます。

### 設定

| 設定 | 説明 | 型/範囲 | 既定値 |
|---|---|---|---|
| PNG 品質（最小-最大） | 非可逆 PNG 量子化の品質範囲 | 1-100（例: `65-80`） | `65-80` |
| JPEG 品質 | JPEG 圧縮品質 | 1-95 | `85` |
| 許可ルート | 圧縮を許可する相対パス。空 = Vault 全体 | 文字列の一覧 | 空 |
| 出力フォルダー | 圧縮済みファイルの保存先 | 文字列 | `Compressed` |
| リソースを節約 | 画像を1枚ずつ圧縮し、同時に確認するファイル数を制限します。画質は変わりません。 | 真偽値 | `false` |
| 新規ファイルを自動圧縮 | 追加された新しい画像を圧縮 | 真偽値 | `false` |
| バックグラウンド圧縮 | 非アクティブ時にバックグラウンドで圧縮 | 真偽値 | `true` |
| バックグラウンドしきい値 | 自動開始に必要な未圧縮画像数 | 10-1000 | `50` |
| 非アクティブしきい値 | 開始前にユーザー操作がない時間 | 1-60 分 | `2` |
| バックアップを自動整理 | 移動前に作られた古いバックアップを自動削除 | 真偽値 | `false` |
| バックアップ保持日数 | 自動整理が有効な場合に N 日より古い移動バックアップを削除 | 1-365 | `30` |
| 圧縮済みファイルを自動移動 | 起動時に元の画像位置へ戻して原本を置換 | 真偽値 | `false` |
| 自動移動しきい値 | 自動移動を開始する準備済みファイル数 | 1-1000 | `50` |


### 仕組み
1. 圧縮済みファイルは元のパス構造を維持して `Compressed` フォルダーに保存されます。
2. キャッシュは処理済みファイルと元のサイズを記録し、重複圧縮を防いで削減量を正しく計算します。
3. 「圧縮済みファイルを移動」は、元ファイルが許可ルート内にある場合、`Compressed` から元の場所へ戻します。移動前にバックアップを作成します。

手動で一括圧縮を始める前に、削減できる容量の目安を確認できます。処理は一時停止、再開、キャンセルが可能です。設定には、今回のセッションで最後に実行した一括処理のスキップ理由と、フォルダ別・形式別の削減量が表示されます。

手動で移動する前に、置き換えるファイルとバックアップに必要な容量を確認できます。履歴を変更せずに検査でき、復元を確定する前にバックアップと現在の履歴を比較できます。

非常に小さいファイルは通常スキップされます（PNG は `<5KB`、JPEG は `<10KB`）。

プラットフォーム契約は明示されています。デスクトップは `100 MB / 100 MP` まで、モバイルは 1 つの圧縮ワーカーで `25 MB / 50 MP` までの入力を受け付けます。より大きな入力は完全な処理の前にスキップされます。

### データ保存とバックアップ
- **メインキャッシュ:** プラグインフォルダーに保存されます。
- **キャッシュバックアップ:** `Vault/.local-image-compress/backups/cache/` に保存され、最大 50 ファイルが保持されます。
- **画像バックアップ:** `Vault/.local-image-compress/backups/originals/` に保存され、原本の置換前に作成されます。
- **キャッシュ復元 (`restore parity`):** キャッシュバックアップはデスクトップとモバイルの両方で復元できます。システムのファイルマネージャーでバックアップフォルダーを開く操作だけがデスクトップ専用です。
- **移行の復旧 (`durable migration journal`):** 旧データを隔離する前に復旧メタデータを書き込みます。起動時に中断された移行を調整し、競合するバイトを黙って削除しません。

### 自動化
- 「バックグラウンド圧縮」を有効にすると 2 つのスライダーが表示されます。
  - バックグラウンド圧縮しきい値: 10～1000 画像、既定値 50。
  - 非アクティブしきい値: 1～60 分、既定値 2。
- 「バックアップ保持日数」を有効にすると保持期間スライダーが表示されます。
- 「圧縮済みファイルを自動移動」を有効にするとファイル数しきい値が表示されます。起動時に `Compressed` 内のファイル数がしきい値以上なら移動を開始します。

### Paste Image Rename との連携

このプラグインは圧縮または移動中、サードパーティ製の `obsidian-paste-image-rename` を一時的に無効化します。この保護は解除できません。圧縮出力と原本の対応付けには、新規ファイルが別のプラグインに改名されないことが必要だからです。

<details>
<summary>この保護が必要な理由</summary>

必要な理由:

- Paste Image Rename は `vault.on("create")` ハンドラーを登録し、Vault に追加された各画像に対して作成から約 1 秒後に実行します。`Pasted image ` で始まる名前には常に作用し、「Handle all attachments」が有効なら他の全画像にも作用します。
- 出力フォルダーに圧縮コピーを書き込むと、このハンドラーが動作します。アクティブな Markdown ビューがある場合、出力を改名して移動に必要な対応付けを壊すか、ファイルごとに改名ダイアログを表示します。アクティブなビューがなければ、作成ファイルごとに `Error: No active file found` を表示し、一括処理中の画面をエラーで埋めます。
- Obsidian には、あるプラグインが別のプラグインを一時停止するための公開 API がありません。そのため、このプラグインだけを一時的に無効化する方法が唯一確実です。

安全な処理:

- 対象は既知の ID `obsidian-paste-image-rename` のみで、圧縮または移動中だけです。
- 必要なら再試行して処理後に復元しますが、状態が外部から変えられた場合は復元しません。保護機構は自ら無効化したかを記録し、そのような外部変更後には復元を試みません。
- 有効化と無効化には公開の代替手段がないため Obsidian の内部 API `app.plugins` を使います。機能の存在を確認し、エラーは適切に処理します。

</details>

### プライバシーと外部動作

- **ネットワーク**: 実行時のネットワーク要求はありません。PNG/JPEG コーデックは `main.js` に内蔵され、画像はアップロードされません。
- **テレメトリと広告**: 分析、テレメトリ、クラッシュ報告、追跡、動的広告、自動更新機構はありません。
- **アカウントと支払い**: アカウント、サブスクリプション、ライセンスキー、支払いは不要です。manifest の任意の支援リンクにはアクセスしません。
- **Vault ファイル**: コマンド、自動化、許可ルートで選ばれた対応画像を読みます。設定した Vault 相対フォルダーへ出力し、バックアップ後の文書化された移動または自動移動でのみ原本を置換します。
- **ローカル状態**: キャッシュはプラグインフォルダーに保存されます。キャッシュと移動のバックアップは `Vault/.local-image-compress/backups/` 以下に保存されます。
- **外部ファイル**: 管理対象データは現在の Vault 内に残ります。「フォルダーを開く」は OS に文書化されたバックアップフォルダーを表示させるだけで、データを送信しません。
- **他のプラグイン**: 前述のとおり `obsidian-paste-image-rename` を一時的に無効化し、変更主体を確認して復元することがあります。

### ヒント
- 妥当な品質範囲: PNG `65-80`、JPEG `75-90`。
- `files/` や `images/` など特定のフォルダーだけを圧縮する場合は「許可ルート」を設定してください。
- 未圧縮画像が多い Vault ではバックグラウンド圧縮を使用してください。

### よくある質問
**WebAssembly モジュールの初期化に失敗したと表示されます。**
プラグインを再読み込みしてください。再発する場合は、Obsidian のバージョン、プラットフォーム、コンソールエラーを不具合報告に含めてください。

**圧縮済みファイルはどこに保存されますか？**
既定では `Compressed` です。原本を置換するには「圧縮済みファイルを移動」を使用してください。

**削減量はどのように計算されますか？**
圧縮前と圧縮後の画像サイズの差を計算します。古い履歴に元のサイズが記録されていない場合は、推定値に `~` が付きます。スキップされた画像と未処理の画像は削減量に加算されません。

**更新時に設定と履歴を残すにはどうすればよいですか？**
プラグインのフォルダにある `data.json` と `tinyLocal-cache.json` はそのまま残してください。手動で更新する場合は `main.js`、`manifest.json`、`styles.css` のみを置き換えます。

### ライセンス
GPL-3.0-or-later. サードパーティのライセンスと通知: [THIRD_PARTY_NOTICES.md](https://github.com/Haperone/local-image-compress/blob/main/THIRD_PARTY_NOTICES.md).
