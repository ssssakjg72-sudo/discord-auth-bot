# Discord認証ロール付与Bot

Web認証（Discord公式OAuthで本人確認）を通ったメンバーに、指定ロールを自動で付与するBotです。
サブアカウント対策として「アカウント作成日チェック」「本人専用の署名付き認証コード」「認証ログ」を入れています。

あなたがやるのは **Bot作成 → Renderに置く → 環境変数を入れる → サーバーに招待 → コマンド2つ** だけです。

---

## 仕組み（ざっくり）

1. メンバーが認証パネルの「Web認証ページを開く」を押す
2. Discord公式の認証画面で本人確認 → 認証コードが表示される（有効期限10分）
3. メンバーが「認証コードを入力」にコードを貼る
4. Botがコードを照合（本人かどうか・期限・改ざん）＋アカウント作成日チェック → ロール付与
5. 成否が管理用ログチャンネルに届く

### 認証コードの形式

```
AUTH1.<payload>.<signature>
payload   = base64url(JSON { uid: ユーザーID, iat: 発行時刻, exp: 有効期限, nonce: ランダム値 })
signature = base64url(HMAC-SHA256(payload, AUTH_SECRET))
```

- `AUTH_SECRET` は秘密鍵です。**Bot（Renderの環境変数）と、コードを発行するサーバー側だけ**が知っていればOKです。
- 静的なWebページのJavaScriptに `AUTH_SECRET` を埋め込むと、誰でもページの中身を見てコードを偽造できてしまうので、**絶対に入れないでください**。
- このBotは同梱のHTTPサーバーが `/auth`（認証ページ）と `/api/issue`（コード発行）を持っているので、Webページ側に秘密鍵は不要です。そのまま使えます。
- 別の静的Web認証ページから使いたい場合は、そのページで取得したアクセストークンを `POST https://あなたのRenderのURL/api/issue` に `{ "access_token": "..." }` で送ると、同じ形式のコードが返ります。

---

## 導入手順（スマホでもOK）

### 1. Discord Developer PortalでBotを作る

1. https://discord.com/developers/applications を開く（スマホはブラウザでOK）
2. 右上の **New Application** → 名前を入れて作成
3. 左メニュー **Bot** → **Add Bot** → **Reset Token** でトークンを表示してコピー
   - これが環境変数 `BOT_TOKEN` です。**誰にも教えない**こと
4. 同じBot画面で **Server Members Intent** をONにする
5. 左メニュー **General Information** の **Application ID** をコピー
   - これが環境変数 `CLIENT_ID` です
6. 左メニュー **OAuth2** → **Redirects** に、RenderのURLが決まったら
   `https://あなたのRenderのURL/auth` を追加して保存（手順3のあとでOK）

### 2. コードをGitHubに置く

1. GitHubで新しいリポジトリを作る（PrivateでOK）
2. このフォルダの中身（`index.js` / `src/` / `package.json` / `README.md`）をアップロードする
   - スマホなら GitHubアプリ、またはブラウザの「Add file → Upload files」から

### 3. Renderにデプロイする

1. https://render.com にログイン → **New +** → **Web Service**
2. 手順2のリポジトリを選ぶ
3. 設定はこれだけ：
   - **Runtime**: Node
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Instance Type**: Free
4. **Create Web Service** を押すとデプロイが始まります
5. できあがったURL（例: `https://discord-auth-bot-xxxx.onrender.com`）をメモ
6. 手順1-6に戻って、Developer Portalの Redirects に `https://そのURL/auth` を追加

### 4. 環境変数を入れる

Renderのサービスの **Environment** タブで、以下を追加して保存（保存すると自動で再デプロイされます）。

| 変数名 | 値 | 必須 |
|---|---|---|
| `BOT_TOKEN` | 手順1-3のBotトークン | ✅ |
| `CLIENT_ID` | 手順1-5のApplication ID | ✅ |
| `AUTH_SECRET` | 長いランダム文字列（自分で決める。例: パスワード生成ツールで32文字） | ✅ |
| `GUILD_ID` | 自分のサーバーID（Discordでサーバー名長押し→「サーバーIDをコピー」。開発者モードONが必要） | おすすめ（コマンドが即反映） |
| `PUBLIC_URL` | 手順3-5のRenderのURL | おすすめ |
| `AUTH_ROLE_ID` | 認証ロールのID（ロール長押し→「ロールIDをコピー」） | 任意（/認証設定でも可） |
| `AUTH_LOG_CHANNEL_ID` | 認証ログ用チャンネルのID | 任意（/認証設定でも可） |
| `MIN_ACCOUNT_AGE_DAYS` | アカウント作成から何日以上で認証OKか（既定 `7`） | 任意 |

> Render無料枠は再起動でファイルが消えることがあるので、ロールIDなどは環境変数にも入れておくと安心です。

### 5. Botをサーバーに招待する

下のURLの `あなたのCLIENT_ID` を置き換えて開き、自分のサーバーを選んで認証します。

```
https://discord.com/oauth2/authorize?client_id=あなたのCLIENT_ID&scope=bot%20applications.commands&permissions=268435456
```

（権限は「ロールの管理」のみです）

招待したら、サーバー設定 → ロール で、**Botのロールを認証ロールより上に**ドラッグしてください。
（下にあるとロールを付けられません）

### 6. サーバーでコマンドを実行する

1. 任意のチャンネルで `/認証設定` を実行
   - ロール: 認証後に付けるロール
   - ログチャンネル: 認証ログを送る管理用チャンネル（任意）
   - 作成日しきい値: サブ垢対策の日数（任意・既定7日）
2. 認証用チャンネルで `/認証パネル` を実行 → 認証ボタン付きパネルが投稿されます

これで完了です。あとはメンバーがパネルから認証するだけです。

### 7. （任意）UptimeRobotで寝落ち防止

Render無料枠はアクセスがないとスリープします。
UptimeRobot（無料）で `https://あなたのRenderのURL/` を5分間隔で監視すると起き続けます。

---

## サブ垢対策の内容

- **アカウント作成日チェック**: 作成からしきい値日数（既定7日）未満のアカウントは、コード発行時とロール付与時の両方で拒否
- **本人専用コード**: コードにはユーザーIDが署名付きで入っているので、他人のコードは使えない／改ざんできない
- **有効期限10分＋使い切り**: 期限切れ・使用済みコードは拒否
- **再付与防止**: すでに認証ロールを持っている人は再認証できない
- **認証ログ**: 成功・失敗（理由付き）を管理チャンネルへ送信

## ファイル構成

```
discord-auth-bot/
├── index.js            Bot本体（コマンド・ボタン・モーダル・ロール付与）
├── src/
│   ├── auth-code.js    認証コードの発行・検証、アカウント作成日計算
│   ├── http-server.js  認証ページ（/auth）とコード発行API（/api/issue）、ヘルスチェック
│   └── settings.js     サーバーごとの設定（環境変数＋ファイル）
├── package.json
└── README.md
```

## ローカルで動かす場合

```bash
npm install
BOT_TOKEN=... CLIENT_ID=... AUTH_SECRET=... npm start
```

## トラブルシューティング

- **コマンドが出ない**: `GUILD_ID` を入れて再デプロイすると即反映されます。入れない場合は反映まで最大1時間かかります。
- **ロールが付かない**: Botのロールが認証ロールより上にあるか確認してください。
- **認証ページでエラー**: Developer Portalの Redirects に `https://あなたのRenderのURL/auth` が入っているか確認してください。
- **Botがオフライン**: RenderのLogsを確認。環境変数の入れ忘れが多いです。UptimeRobot監視も確認してください。
