# Lumiere Launcher

今まで作ったサイト（クイズ・タイピング・ゲーム・ツールなど）を、ゲームランチャーのように **ダウンロード・アップデート** して遊べる Windows アプリです。

- 初めて開いたときにパスコードを決めると、**自分専用の部屋** ができます（アカウント登録はありません）。
- 部屋のデータ（ダウンロードしたアプリ・メモやスコアなどの保存データ）は **このPCの中だけ** に保存されます。
- ダウンロードしたアプリはオフラインでも動きます。
- 起動するたびに各アプリの最新版を確認し、更新があれば「アップデート」ボタンが出ます。
- ランチャー本体も自動でアップデートされます。

## ダウンロード

[最新版のインストーラー（Releases）](https://github.com/Lumiere2110/launcher/releases/latest) から `LumiereLauncher-Setup-x.y.z.exe` をダウンロードして実行します。

> 署名していないアプリなので、初回は「WindowsによってPCが保護されました」と出ます。「詳細情報」→「実行」で進めてください。

## しくみ

| 部分 | 内容 |
| --- | --- |
| `catalog.json` | ランチャーに並ぶアプリの一覧。起動時にこのリポジトリの最新版を読むので、**ここに1行足すだけで新しいアプリが増えます**（アプリ本体の更新は不要）。 |
| ダウンロード | `https://codeload.github.com/<repo>/zip/<commit>` から zip を取り、`path` のフォルダだけを取り出します。 |
| 更新チェック | `https://github.com/<repo>/commits/<branch>.atom` で最新コミットを調べます（API の回数制限なし）。コミットメッセージが「アップデート内容」になります。 |
| 起動 | `lumi://<id>/` という専用アドレスで開きます。アプリごとに保存データが分かれます。 |
| パスコード | scrypt でハッシュにして `%APPDATA%\Lumiere Launcher\room.json` に保存。5回間違えると待ち時間が入ります。 |

### catalog.json の書き方

```json
{ "id": "remember", "name": "remember", "sub": "用語クイズ", "repo": "Lumiere2110/remember",
  "branch": "main", "path": "", "category": "study", "icon": "🧠", "color": "#7c5cff",
  "description": "説明文" }
```

- `id` は英小文字・数字・ハイフンのみ（`lumi://<id>/` になる）
- `path` はサイトがリポジトリのサブフォルダにあるとき（例：freedom-land は `docs`）
- ビルドが必要なサイト（情報ゲーム）は Actions でビルド結果を `build` ブランチに置き、`branch: "build"` にしています

## 開発

```powershell
npm install
npm start
```

- `npm run dist` … インストーラーを `dist/` に作る
- `$env:GH_TOKEN = (gh auth token); npm run release` … GitHub Releases に公開（ランチャーの自動アップデート用 `latest.yml` も一緒に上がる）
  - アップロードが途中で失敗したら `gh release upload v<版> dist/LumiereLauncher-Setup-<版>.exe dist/*.blockmap dist/latest.yml --clobber`（latest.yml の sha512・size が exe と合っているか確認）
- 自動テスト：`$env:LAUNCHER_DATA="<一時フォルダ>"; .\node_modules\electron\dist\electron.exe . --selftest`（`SELFTEST_APPS=id1,id2` でダウンロードするアプリを指定）

※ Node 26 では electron の postinstall が動かないことがあります。そのときは `%LOCALAPPDATA%\electron\Cache` の zip を `node_modules\electron\dist` に展開し、`node_modules\electron\path.txt` に `electron.exe` と書きます。
