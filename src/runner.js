'use strict';

/**
 * コードファイル起動の専用ページ /runner（オーナー専用）。
 * Discord公式OAuthでログインし、オーナーIDと一致した場合だけ使える。
 * それ以外のアカウントは一切使えない（API側でもオーナー判定を必須にしている）。
 * ログインは既存の /auth を経由し、state=runner.<nonce> で戻す。
 * セッションは管理ページと共通（AUTH_SECRET署名・30分・HttpOnly Cookie）。
 */

let runnerPageCache = null;
function runnerPageHtml() {
  if (runnerPageCache) return runnerPageCache;
  runnerPageCache = buildRunnerPageHtml();
  return runnerPageCache;
}

function buildRunnerPageHtml() {
  const clientId = process.env.CLIENT_ID || '';
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>コードランナー（オーナー専用）</title>
<style>
  :root{--bg:#0b1226;--bg2:#111c3f;--card:rgba(27,38,76,.88);--card2:#16224a;--surface:#0e1734;--text:#f4f7ff;--muted:#aebadd;--border:rgba(147,170,255,.28);--accent:#5865f2;--accent2:#00a8fc;--pink:#ff8fb5;--ok:#57f287;--err:#ff7b7b;--warn:#f0b232;--shadow:0 18px 45px rgba(2,6,24,.45);--input:#0b1430}
  @media (prefers-color-scheme: light){:root:not([data-theme="dark"]){--bg:#eef3ff;--bg2:#dce9ff;--card:rgba(255,255,255,.92);--card2:#f2f6ff;--surface:#e8efff;--text:#16224a;--muted:#52608a;--border:rgba(88,101,242,.25);--shadow:0 16px 38px rgba(54,78,160,.18);--input:#fff;--ok:#12805c;--err:#c92a2a}}
  :root[data-theme="light"]{--bg:#eef3ff;--bg2:#dce9ff;--card:rgba(255,255,255,.92);--card2:#f2f6ff;--surface:#e8efff;--text:#16224a;--muted:#52608a;--border:rgba(88,101,242,.25);--shadow:0 16px 38px rgba(54,78,160,.18);--input:#fff;--ok:#12805c;--err:#c92a2a}
  *{box-sizing:border-box} [hidden]{display:none!important} html,body{max-width:100%;overflow-x:hidden}
  body{font-family:"Hiragino Maru Gothic ProN","Hiragino Sans",system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--text);margin:0;padding:28px 16px 48px;background:radial-gradient(900px 500px at 15% -10%,rgba(0,168,252,.35),transparent 60%),radial-gradient(800px 500px at 95% 0%,rgba(255,143,181,.28),transparent 55%),linear-gradient(160deg,var(--bg),var(--bg2));min-height:100vh}
  .wrap{width:100%;max-width:880px;margin:0 auto;min-width:0}
  .card{background:var(--card);border:1px solid var(--border);border-radius:24px;padding:22px;margin-bottom:18px;min-width:0;overflow-wrap:anywhere;box-shadow:var(--shadow);backdrop-filter:blur(10px)}
  .hero{position:relative;overflow:hidden;background:linear-gradient(135deg,#1b2a6b,#5865f2 55%,#00a8fc);color:#fff;border:0}
  .hero::after{content:"✦ ✧ ✦";position:absolute;right:18px;top:12px;opacity:.55;letter-spacing:8px}
  .hero .muted{color:#dbe4ff} .hero h1{font-size:26px;letter-spacing:.02em}
  .alert{background:color-mix(in srgb,var(--warn) 16%,var(--card));border:1px solid var(--warn);border-radius:16px;padding:16px;margin:16px 0;line-height:1.7;font-size:14px}
  .alert a{color:var(--accent2);font-weight:700;word-break:break-all}
  h1{font-size:21px;margin:0 0 8px} h2{font-size:17px;margin:0 0 12px}
  .muted{color:var(--muted);font-size:13px;line-height:1.7}
  label{display:block;font-size:13px;color:var(--muted);margin:14px 0 6px;font-weight:600}
  select,input[type="text"],input[type="file"],textarea{display:block;width:100%;max-width:100%;min-width:0;padding:12px 14px;border-radius:14px;border:1.5px solid var(--border);background:var(--input);color:var(--text);font-size:16px;text-overflow:ellipsis;transition:border-color .15s,box-shadow .15s}
  select:focus,input:focus,textarea:focus{outline:none;border-color:var(--accent2);box-shadow:0 0 0 4px rgba(0,168,252,.22)}
  textarea{resize:vertical;min-height:120px;line-height:1.6}
  button,a.btn{display:inline-block;background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;border:0;border-radius:999px;padding:13px 22px;font-size:16px;font-weight:700;cursor:pointer;text-decoration:none;white-space:nowrap;box-shadow:0 8px 20px rgba(88,101,242,.35);transition:transform .12s,filter .12s}
  button:hover,a.btn:hover{filter:brightness(1.1);transform:translateY(-1px)} button:active{transform:translateY(0)}
  button:disabled{opacity:.5;cursor:not-allowed;transform:none}
  button.sub,a.btn.sub{background:var(--surface);color:var(--text);border:1px solid var(--border);box-shadow:none;font-size:14px;padding:10px 16px}
  button.danger{background:linear-gradient(135deg,#da373c,#ff6b81);font-size:13px;padding:8px 14px}
  button.start{background:linear-gradient(135deg,#248046,#2ecc71);font-size:14px;padding:10px 16px}
  .row{display:flex;gap:10px;flex-wrap:wrap;align-items:center} .grow{flex:1 1 auto;min-width:0}
  .entry{display:flex;gap:10px;align-items:center;background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:12px 14px;margin-bottom:10px;flex-wrap:wrap}
  .entry .meta{flex:1;min-width:160px;word-break:break-all;font-size:14px}
  .entry .type{color:var(--muted);font-size:12px;margin-top:3px;line-height:1.6}
  .badge{display:inline-block;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:700;color:#fff;background:#64709e;vertical-align:middle}
  .badge.on{background:linear-gradient(135deg,#248046,#2ecc71)} .badge.public{background:linear-gradient(135deg,#b25e09,#f0b232)}
  .badge.delete{background:#da373c}.badge.edit{background:#b58900}.badge.bot{background:var(--accent)}
  .tts{margin-top:8px;border:1.5px solid var(--border);border-radius:14px;padding:10px 12px;background:color-mix(in srgb,var(--accent2) 10%,transparent);font-size:14px;line-height:1.7}
  .tts.speaking{border-color:var(--ok)} .tts.waiting{border-color:var(--accent2)} .tts.starting{border-color:var(--warn)}
  .tts .head{font-weight:800;font-size:15px} .tts .sub{color:var(--muted);font-size:13px}
  .ok{color:var(--ok)} .err{color:var(--err)}
  #msg,#msg2,#msg3,#msg4,#msg5,#sampleMsg{white-space:pre-wrap;font-size:14px;line-height:1.6}
  .statgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin:12px 0}
  .stat{background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:14px;min-width:0}
  .stat .label{color:var(--muted);font-size:12px}.stat .value{font-size:20px;font-weight:800;margin-top:2px;overflow-wrap:anywhere}.stat .sub{color:var(--muted);font-size:12px;margin-top:2px}
  .dot{display:inline-block;width:12px;height:12px;border-radius:50%;background:#f04747;vertical-align:middle;box-shadow:0 0 0 4px rgba(240,71,71,.18)}
  .dot.on{background:var(--ok);box-shadow:0 0 0 4px rgba(87,242,135,.2)}
  pre.logs{background:#0a0f24;color:#d7e3ff;border:1px solid var(--border);border-radius:16px;padding:14px;max-height:440px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.65;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
  a{color:var(--accent2)} img.avatar{width:40px;height:40px;border-radius:50%;vertical-align:middle}
  .check{display:flex;gap:8px;align-items:flex-start;font-size:14px;margin:14px 0}.check input{width:20px;height:20px;margin-top:1px;flex:0 0 auto;accent-color:var(--accent)}
  .tabs{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0 10px}.tabs button{background:var(--surface);color:var(--text);border:1px solid var(--border);box-shadow:none;font-size:14px;padding:10px 16px}.tabs button.active{background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff}
  .loglist{max-height:560px;overflow-y:auto;padding-right:2px}
  .logmsg{display:flex;gap:10px;background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:12px 14px;margin-bottom:10px;min-width:0}
  .logmsg img.avatar{width:36px;height:36px;flex:0 0 auto}.logmsg .body{flex:1;min-width:0}
  .logmsg .head{font-size:13px;color:var(--muted);word-break:break-all}.logmsg .head strong{color:var(--text);font-size:14px}
  .logmsg .content{white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;line-height:1.6;margin-top:2px}
  .logmsg .attach{font-size:13px;margin-top:4px;word-break:break-all}.logmsg .actions{margin-top:8px}.replyForm{margin-top:10px}.replyForm textarea{min-height:70px}
  .guildrow{display:flex;gap:10px;align-items:center;background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:12px 14px;margin-bottom:10px;min-width:0}
  .guildrow img.avatar{width:36px;height:36px;flex:0 0 auto}.guildrow .meta{flex:1;min-width:0;word-break:break-all;font-size:14px}
  .dropzone{border:2.5px dashed var(--accent2);border-radius:20px;padding:26px 16px;text-align:center;background:color-mix(in srgb,var(--accent2) 8%,transparent);cursor:pointer;transition:background .15s,transform .15s}
  .dropzone:hover,.dropzone.drag{background:color-mix(in srgb,var(--accent2) 20%,transparent);transform:scale(1.01)}
  .dropzone .big{font-size:34px;line-height:1}.dropzone input[type="file"]{display:none}
  .preview{margin-top:12px}.preview iframe{width:100%;height:320px;border:1px solid var(--border);border-radius:16px;background:#fff}
  .preview pre{background:#0a0f24;color:#d7e3ff;border-radius:16px;padding:14px;max-height:280px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.6}
  .themebar{display:flex;justify-content:flex-end;margin-bottom:12px}
  @media (max-width:520px){body{padding:14px 10px 36px}.card{padding:16px;border-radius:18px}button,a.btn{max-width:100%}.hero h1{font-size:22px}}

  textarea{font-family:ui-monospace,monospace;font-size:14px;min-height:140px}
  @media(min-width:900px){.wrap{max-width:980px}}
</style>

<script>
(function(){try{var t=localStorage.getItem('tubasa-theme');if(t)document.documentElement.dataset.theme=t;}catch(e){}
document.addEventListener('DOMContentLoaded',function(){var b=document.getElementById('themeToggle');if(!b)return;
function label(){b.textContent=document.documentElement.dataset.theme==='light'?'🌙 ダーク':'☀️ ライト';}
b.onclick=function(){var cur=document.documentElement.dataset.theme;if(!cur)cur=matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';
var next=cur==='light'?'dark':'light';document.documentElement.dataset.theme=next;try{localStorage.setItem('tubasa-theme',next);}catch(e){}label();};label();});})();
</script>
</head>
<body>
<div class="wrap">
  <div class="themebar"><button class="sub" id="themeToggle" type="button">☀️ ライト</button></div>
  <div class="card hero" id="loginCard">
    <h1>▶️ コードランナー（オーナー専用）</h1>
    <p class="muted">JavaScript / TypeScript / Python / PHP / Ruby / Go / React・Vue等のビルドサイト / HTML・CSS・JSON等の静的ファイル / Zipプロジェクトをアップロードして、このサーバー上で起動・停止できます。Webアプリや静的サイトはURLで開けて、選べば公開もできます。<br>
    使えるのはBotオーナーだけです。Discord公式の認証画面でオーナー本人確認をしてから使えます（セッションは30分）。</p>
    <p><a class="btn" id="login" href="#">Discordでログイン（オーナーのみ）</a></p>
    <p id="msg"></p>
  </div>

  <div id="main" hidden>
    <div class="card hero">
      <div class="row">
        <div class="grow"><h1 style="margin:0">▶️ コードランナー</h1>
        <div class="muted" id="who"></div></div>
        <a class="btn sub" href="/admin" style="background:#3f4147;font-size:14px;padding:10px 14px">管理ページ</a>
        <button class="sub" id="logout">ログアウト</button>
      </div>
      <h2 style="margin-top:16px">📊 Bot稼働状況</h2>
      <p id="statusLine" class="muted">読み込み中…</p>
      <div class="statgrid" id="statusGrid"></div>
      <p class="muted">稼働状況は30秒ごと、スクリプトとログは5秒ごとに自動更新します。</p>
    </div>

    <div class="card">
      <h2>📁 コードファイルをアップロード</h2>
      <div class="alert">⚠️ アップロードしたコードは別プロセスで実行されます。Botのトークン等の秘密情報は渡されず、作業フォルダも分離され、ファイル削除や子プロセス実行などの危険な操作はブロックされます。実行時間・メモリにも上限があり、自動停止します。<br>
      ただしネットワーク通信までは制限できません。<strong>信頼できる自分のコードだけ</strong>をアップロードしてください。<br>
      Webアプリは環境変数 <strong>PORT</strong>（HOST=127.0.0.1）で待ち受けてください（JS: process.env.PORT、Python: os.getenv("PORT")）。起動すると「Webで開く」ボタンが出ます。<strong>公開は既定OFF</strong>で、「公開する」を押したときだけ誰でも見られる公開URLが有効になります。個人情報や管理機能を含むものは公開しないでください。</div>
      <h2 style="margin-top:16px">対応形式</h2>
      <div id="formats"><p class="muted">JavaScript（.js/.mjs/.cjs）/ TypeScript（.ts/.mts/.cts/.tsx）/ Python（.py）/ HTML（.html/.htm）/ CSS・JSON・テキスト等（.css/.json/.txt/.md/.xml/.svg/.csv）/ Zipプロジェクト（.zip・複数ファイル構成）</p></div>
      <label for="kindSelect">用途（同時実行枠は別々です）</label>
      <select id="kindSelect">
        <option value="web">🌐 Webサイト用（公開URL付き）</option>
        <option value="bot">🤖 Bot用・常駐（長時間稼働・自動再起動可・公開URLなし）</option>
      </select>
      <label for="nodeSelect">Node.jsバージョン（JS/TS用。環境にある範囲で最新〜過去まで選択可）</label>
      <select id="nodeSelect"><option value="auto">自動（現在のNode）</option></select>
      <label for="pythonSelect">Pythonバージョン（Python用。環境にある範囲で最新〜過去まで選択可）</label>
      <select id="pythonSelect"><option value="auto">自動（最新のPython）</option></select>
      <p class="muted" id="runtimeNote">ランタイム一覧を読み込み中…（未インストールのバージョンは選んでも起動時にエラー表示になります）</p>
      <label class="check"><input type="checkbox" id="autoRestart"> 🤖 Bot用: クラッシュしたら自動再起動する（手動停止時は再起動しません）</label>
      <label class="check"><input type="checkbox" id="autoInstall" checked> 📦 依存パッケージを起動前に自動インストールする（Zip内の package.json / requirements.txt）</label>
      <p class="muted">インストールと前提ツール: Botを動かすときは、Zipのルートに <strong>package.json</strong>（dependenciesに discord.js 等）または <strong>requirements.txt</strong>（discord.py 等）を入れてアップロードしてください。一覧に依存パッケージと前提ツール（選択したNode/Python・npm・pip/venv）が表示され、「📦 インストール」ボタン、または自動インストールONなら起動前に自動で入れてから起動します。インストール先はそのプロジェクトフォルダ内（node_modules / .venv）だけです。安全のため npm はライフサイクルスクリプト無効（--ignore-scripts、devDependenciesは入りません）、pip はwheelのみ（--only-binary、ソースビルドが必要なものは入りません）。file:/git:/URL指定は使えません。Node/Pythonバージョンは上の選択欄で合わせてください（engines / requires-python を満たさない場合は警告が出ます）。</p>
      <label for="file">コードファイル（複数選択可: main.py＋requirements.txt等をまとめて1プロジェクトに。単体コード256KB・静的ファイル1MB・Zip 2MB・複数合計5MBまで）</label>
      <div class="dropzone" id="dropzone" role="button" tabindex="0" aria-label="ファイルをドラッグ＆ドロップ、またはクリックして選択">
        <div class="big">🪽</div>
        <p style="margin:8px 0 2px;font-weight:700">ここにファイルをドラッグ＆ドロップ</p>
        <p class="muted" style="margin:0">またはクリックして選択（複数ファイルまとめて可。JS / TS / Python / PHP / Ruby / Go / HTML / CSS / JSON / Zip。React・Vue等はpackage.json入りZipでビルド対応。MacのZip内 __MACOSX・.DS_Store・._ファイルは自動で無視します）</p>
        <p class="muted" id="fileName" style="margin:8px 0 0"></p>
        <input type="file" id="file" multiple accept=".js,.mjs,.cjs,.ts,.mts,.cts,.tsx,.jsx,.vue,.svelte,.astro,.py,.php,.rb,.go,.html,.htm,.css,.scss,.json,.txt,.md,.xml,.svg,.csv,.toml,.yaml,.yml,.zip">
      </div>
      <div class="preview" id="preview" hidden>
        <label>プレビュー</label>
        <div id="previewBody"></div>
      </div>
      <p class="muted">Zipは展開して入口（package.jsonのmain / index.js / server.js / main.py / app.py / index.html等）を自動検出します。Zip内は200ファイル・展開後5MBまで。実行ファイル（.exe等）や .env を含むZipはアップロードできません。</p>
      <p class="muted">またはコードを貼り付け:</p>
      <label for="pasteName">ファイル名</label>
      <input type="text" id="pasteName" placeholder="例: my-bot.js / app.ts / main.py / page.html / data.json" autocomplete="off">
      <label for="pasteCode">コード（JS/TSはrequire('discord.js')等のBot同梱ライブラリ可。依存パッケージが要るBotはpackage.json/requirements.txt入りZipで。Zipはファイル選択から）</label>
      <textarea id="pasteCode" placeholder="console.log('hello');"></textarea>
      <label for="envToken">環境変数 DISCORD_TOKEN（Bot用・任意。コードに直書きせずここから渡せます）</label>
      <input type="password" id="envToken" placeholder="Botトークン（入力した場合だけそのスクリプトに渡します）" autocomplete="off">
      <label for="envVoicevox">環境変数 VOICEVOX_URL（読み上げBot用・任意）</label>
      <input type="text" id="envVoicevox" placeholder="例: http://127.0.0.1:50021（VOICEVOXエンジンが別途動いている場合のみ）" autocomplete="off">
      <p><button id="upload">アップロード</button></p>
      <p id="msg2"></p>
      <h2 style="margin-top:20px">✨ サンプルサイト集（ワンタップ作成）</h2>
      <p class="muted">押すだけで作成して起動します。作成後はコード編集で書き換えて、そのまま公開もできます。</p>
      <div id="sampleSites"><p class="muted">読み込み中…</p></div>
      <p id="sampleSiteMsg"></p>
      <h2 style="margin-top:20px">🔊 読み上げBot（トークンを貼るだけ）</h2>
      <p class="muted"><strong>Botトークンを貼ってボタンを押すだけ</strong>で、トークン確認 → 作成 → 依存パッケージの自動インストール → 自動起動まで進み、招待リンクも出ます。トークンは環境変数として渡し、コードには書きません。</p>
      <div class="alert">先にDeveloper Portalで準備してください（1回だけ）:<br>
      1. <a href="https://discord.com/developers/applications" target="_blank" rel="noopener">Developer Portal</a> → 自分のアプリ → <strong>Bot</strong> タブ<br>
      2. <strong>Privileged Gateway Intents</strong> の <strong>Message Content Intent</strong> をONにして保存（自動読み上げに必須。Voice Statesは追加設定不要です）<br>
      3. <strong>Reset Token</strong> でトークンをコピーして下に貼る（Application IDやClient Secretではありません）</div>
      <label for="sampleToken">Botトークン（貼るだけ。確認してから作成します）</label>
      <input type="password" id="sampleToken" placeholder="Discord Botトークンを貼ってください" autocomplete="off">
      <label for="sampleEngine">声の種類</label>
      <select id="sampleEngine">
        <option value="auto">自動（VOICEVOX_URLがあればVOICEVOX、無ければgTTS）</option>
        <option value="gtts">gTTS（無料・設定不要）</option>
        <option value="voicevox">VOICEVOX（エンジンURLが必要）</option>
      </select>
      <label for="sampleVoicevox">VOICEVOX_URL（VOICEVOXを使う場合のみ。空ならgTTS）</label>
      <input type="text" id="sampleVoicevox" placeholder="例: https://your-voicevox.example.com" autocomplete="off">
      <label for="sampleSpeaker">VOICEVOX話者ID（任意。Discordで /voice でも変更できます）</label>
      <input type="text" id="sampleSpeaker" inputmode="numeric" placeholder="例: 1" autocomplete="off">
      <p class="muted">音声再生には <strong>ffmpeg</strong> と <strong>davey</strong>（DAVE/E2EE用）が必要です（ffmpegはシステムに無くても同梱版 imageio-ffmpeg で再生できます。davey 0.2系は発言マークだけ出て無音になるため、自動で0.1系に固定して入れます。一覧の状態パネルに ffmpeg・DAVE・バージョン・パケット数・合成成功/失敗が出ます。音が出ない場合は Discord で <strong>/beep</strong>（診断ビープ音）→ <strong>/test</strong> → <strong>/status</strong> の順に確認してください）。<strong>VOICEVOX</strong> はエンジンが外部サーバーで別途動いている必要があります（このサーバー内では起動しません）。空なら無料TTSの <strong>gTTS</strong> で読み上げます。<br>
      Discordでの使い方: ボイスチャンネルに入って <strong>/join</strong>（参加・診断ビープ音とテスト読み上げが流れます）／<strong>/leave</strong>（退出）／<strong>/status</strong>（動いているか確認）／<strong>/help</strong>（コマンド一覧）。自動読み上げ・辞書（/dict add 草 わら）・声の切替（/voice）・速度（/speed）・音量（/volume）も使えます（!join等の旧コマンドも可）。<br>動いているかは、下の一覧の読み上げBotパネル（⏳起動中→✅待機中→🔊読み上げ中）と、Discord上のBotステータス表示でも分かります。同じトークンで再度押すと最新版に更新して依存を入れ直し、再起動します（コードを編集していた場合は上書きされます）。</p>
      <p><button id="sampleTts" type="button">🔊 トークンで作成して起動</button></p>
      <p id="sampleMsg"></p>
      <div id="sampleResult"></div>
    </div>

    <div class="card">
      <div class="row"><h2 class="grow" style="margin:0">スクリプト一覧</h2>
      <button class="sub" id="reload">更新</button></div>
      <p class="muted" id="limits"></p>
      <div id="list"></div>
      <h2 style="margin-top:16px">ログ <span class="muted" id="logTitle"></span></h2>
      <div class="row" style="margin-bottom:8px"><button class="sub" id="logCopy" type="button">📋 ログをコピー</button><button class="sub" id="logBottom" type="button">⬇️ 最新へ</button></div>
      <pre class="logs" id="logs">スクリプトを選ぶとログが表示されます。</pre>
    </div>

    <div class="card" id="editorCard" hidden>
      <div class="row"><h2 class="grow" style="margin:0">✏️ コード編集 <span class="muted" id="editorTitle"></span></h2>
      <button class="sub" id="editorClose" type="button">閉じる</button></div>
      <p class="muted">ブラウザ上でコードだけを変更して保存できます。起動中でも保存でき、再起動で反映されます（静的ファイルは表示にすぐ反映）。危険な操作を含むコードは保存できません。</p>
      <label for="editorFile">編集するファイル（Zipプロジェクトは中のファイルを選べます）</label>
      <select id="editorFile"></select>
      <label for="editorCode">コード</label>
      <textarea id="editorCode" spellcheck="false" style="min-height:320px"></textarea>
      <p class="row">
        <button id="editorSave" type="button">保存する</button>
        <button class="start" id="editorSaveRestart" type="button">保存して再起動</button>
      </p>
      <p id="editorMsg"></p>
    </div>
    <input type="file" id="replaceFile" hidden accept=".js,.mjs,.cjs,.ts,.mts,.cts,.tsx,.jsx,.vue,.svelte,.astro,.py,.php,.rb,.go,.html,.htm,.css,.scss,.json,.txt,.md,.xml,.svg,.csv,.toml,.yaml,.yml,.zip">
  </div>
</div>
<script>
(function () {
  var CLIENT_ID = ${JSON.stringify(clientId)};
  var msg = document.getElementById('msg');
  var msg2 = document.getElementById('msg2');
  var selectedId = null;
  var scriptsData = null;
  var replaceTargetId = null;
  var editorId = null;
  var editorDirty = false;
  var logMode = 'run'; // 'run' | 'install'

  function show(el, text, ok) {
    el.textContent = text || '';
    el.className = ok ? 'ok' : 'err';
  }
  function api(path, options) {
    options = options || {};
    options.headers = Object.assign({ 'Content-Type': 'application/json', 'X-Admin-Request': '1' }, options.headers || {});
    return fetch(path, options).then(function (r) {
      return r.text().then(function (text) {
        var data = null;
        try { data = JSON.parse(text); } catch (e) { data = null; }
        if (!data) data = { ok: false, error: 'サーバーから正しい応答がありませんでした（HTTP ' + r.status + '）。' };
        return { status: r.status, data: data };
      });
    });
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // ---- ログイン（オーナーID一致時のみ利用可） ----
  var loginBtn = document.getElementById('login');
  if (!CLIENT_ID) {
    show(msg, '設定が未完了です。管理者へ: Renderの環境変数 CLIENT_ID を設定してください。', false);
    loginBtn.style.display = 'none';
  } else {
    loginBtn.onclick = function (ev) {
      ev.preventDefault();
      var nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
      sessionStorage.setItem('runner_oauth_nonce', nonce);
      var redirect = location.origin + '/auth';
      location.href = 'https://discord.com/oauth2/authorize?client_id=' + encodeURIComponent(CLIENT_ID)
        + '&response_type=token&scope=identify&redirect_uri=' + encodeURIComponent(redirect)
        + '&state=' + encodeURIComponent('runner.' + nonce);
    };
  }

  function denyNotOwner() {
    document.getElementById('main').hidden = true;
    document.getElementById('loginCard').hidden = false;
    show(msg, 'このページはBotオーナー専用です。オーナーのDiscordアカウントでログインしてください。', false);
  }

  function enterMain(username) {
    document.getElementById('loginCard').hidden = true;
    document.getElementById('main').hidden = false;
    if (username) document.getElementById('who').textContent = username + ' さん（オーナー）';
    loadStatus();
    loadScripts();
    // タブが見えていない間は更新を止め、戻ったらすぐ更新する。
    // 一覧は起動中があるときだけ5秒、それ以外は15秒間隔にする。
    setInterval(function () { if (!document.hidden) loadStatus(); }, 30000);
    (function pollScripts() {
      setTimeout(function () {
        if (!document.hidden) loadScripts();
        pollScripts();
      }, window.__runnerBusy ? 5000 : 15000);
    })();
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { loadStatus(); loadScripts(); }
    });
  }

  var params = new URLSearchParams(location.hash.slice(1));
  var token = params.get('access_token');
  var oauthState = params.get('state') || '';
  if (token) {
    history.replaceState(null, '', location.pathname);
    var expected = sessionStorage.getItem('runner_oauth_nonce');
    sessionStorage.removeItem('runner_oauth_nonce');
    if (!expected || oauthState !== 'runner.' + expected) {
      show(msg, 'ログイン確認に失敗しました。もう一度ログインしてください。', false);
    } else {
      show(msg, '確認中…', true);
      api('/api/admin/login', { method: 'POST', body: JSON.stringify({ access_token: token }) })
        .then(function (r) {
          if (!r.data.ok) { show(msg, r.data.error || 'ログインできませんでした', false); return; }
          if (!r.data.isOwner) { denyNotOwner(); return; }
          enterMain(r.data.username);
        })
        .catch(function () { show(msg, '通信エラー。時間をおいてもう一度お試しください。', false); });
    }
  } else {
    // セッションが残っていれば、オーナーかどうか確認してから入る
    api('/api/admin/status').then(function (r) {
      if (r.data.ok && r.data.isOwner) enterMain('');
      else if (r.data.ok && !r.data.isOwner) denyNotOwner();
      else if (r.status !== 401) show(msg, r.data.error || '状態を読み込めませんでした', false);
    }).catch(function () { show(msg, '通信エラー。Botが起動中か確認して再読み込みしてください。', false); });
  }

  document.getElementById('logout').onclick = function () {
    api('/api/admin/logout', { method: 'POST', body: '{}' }).then(function () { location.reload(); });
  };

  // ---- Bot稼働状況 ----
  function fmtDuration(ms) {
    if (ms == null || !isFinite(ms)) return '不明';
    var sec = Math.floor(ms / 1000);
    var d = Math.floor(sec / 86400);
    var h = Math.floor((sec % 86400) / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    if (d > 0) return d + '日' + h + '時間' + m + '分';
    if (h > 0) return h + '時間' + m + '分' + s + '秒';
    if (m > 0) return m + '分' + s + '秒';
    return s + '秒';
  }
  function statHtml(label, value, sub) {
    return '<div class="stat"><div class="label">' + esc(label) + '</div>'
      + '<div class="value">' + esc(value) + '</div>'
      + (sub ? '<div class="sub">' + esc(sub) + '</div>' : '') + '</div>';
  }
  function loadStatus() {
    api('/api/admin/status').then(function (r) {
      var data = r.data;
      var line = document.getElementById('statusLine');
      if (!data.ok) { line.textContent = data.error || '稼働状況を読み込めませんでした'; return; }
      if (!data.isOwner) { denyNotOwner(); return; }
      var st = data.stats || {};
      var maint = data.maintenance || {};
      line.innerHTML = '<span class="dot' + (data.online ? ' on' : '') + '"></span> '
        + esc(data.online ? '稼働中' : '停止中（Discord未接続）')
        + (data.botTag ? '（' + esc(data.botTag) + '）' : '')
        + ' ／ 最終更新 ' + esc(new Date(data.serverTime).toLocaleTimeString('ja-JP'));
      document.getElementById('statusGrid').innerHTML =
        statHtml('起動からの経過時間', fmtDuration(st.botUptimeMs != null ? st.botUptimeMs : st.uptimeMs), '')
        + statHtml('参加サーバー数', data.guildCount + '件', '')
        + statHtml('合計メンバー数', data.memberCount + '人', '')
        + statHtml('Ping', data.pingMs == null ? '不明' : data.pingMs + 'ms', '')
        + statHtml('メンテナンス', maint.enabled ? '🛠️ 実施中' : '✅ 通常運転',
          maint.enabled ? '停止中: ' + ((maint.stoppedNames || []).join('、') || 'なし') : '')
        + statHtml('直近エラー', (st.errorsLastHour || 0) + '件 / 1時間',
          '24時間: ' + (st.errorsLastDay || 0) + '件 ／ 累計: ' + (st.errorTotal || 0) + '件')
        + statHtml('認証成功数', (st.authSuccess || 0) + '件', '失敗: ' + (st.authFailure || 0) + '件');
    }).catch(function () {
      document.getElementById('statusLine').textContent = '通信エラー（Botが停止している可能性があります）';
    });
  }

  // ---- ランタイムバージョン選択 ----
  function runtimeOptionsHtml(catalog, autoLabel) {
    var html = '<option value="auto">' + esc(autoLabel) + '</option>';
    if (!catalog) return html;
    (catalog.available || []).forEach(function (r) {
      html += '<option value="' + esc(r.id) + '">✅ ' + esc(r.label) + '</option>';
    });
    (catalog.known || []).forEach(function (k) {
      if (!k.available) {
        html += '<option value="' + esc(k.id) + '">⚠️ ' + esc(k.label) + '（未インストール）</option>';
      }
    });
    return html;
  }
  function fillRuntimeSelects() {
    if (!scriptsData || !scriptsData.runtimes) return;
    var rt = scriptsData.runtimes;
    [['nodeSelect', rt.node, '自動（現在のNode ' + (rt.node.current || '') + '）'],
     ['pythonSelect', rt.python, '自動（最新のPython' + (rt.python.current ? ' ' + rt.python.current : '') + '）']]
      .forEach(function (pair) {
        var el = document.getElementById(pair[0]);
        if (!el) return;
        var current = el.value || 'auto';
        el.innerHTML = runtimeOptionsHtml(pair[1], pair[2]);
        el.value = current;
        if (!el.value) el.value = 'auto';
      });
    var note = document.getElementById('runtimeNote');
    if (note) {
      var nodeList = (rt.node.available || []).map(function (r) { return r.label; }).join(' / ') || 'なし';
      var pyList = (rt.python.available || []).map(function (r) { return r.label; }).join(' / ') || 'なし（Pythonは実行できません）';
      var extra = scriptsData.extraRuntimes || {};
      var extraList = ['php', 'ruby', 'go'].map(function (kind) {
        var info = extra[kind];
        if (!info) return '';
        return info.label + (info.available ? ' ' + info.version + ' ✅' : ' ⚠️未インストール');
      }).filter(Boolean).join(' ／ ');
      note.textContent = 'この環境で使えるNode.js: ' + nodeList + ' ／ Python: ' + pyList
        + (extraList ? ' ／ ' + extraList : '')
        + '。⚠️未インストールのものは選んでも起動時にエラー表示になります。';
    }
  }
  function uploadOptions() {
    var envVars = {};
    var token = document.getElementById('envToken').value.trim();
    var voicevox = document.getElementById('envVoicevox').value.trim();
    if (token) envVars.DISCORD_TOKEN = token;
    if (voicevox) envVars.VOICEVOX_URL = voicevox;
    return {
      kind: document.getElementById('kindSelect').value,
      nodeVersion: document.getElementById('nodeSelect').value,
      pythonVersion: document.getElementById('pythonSelect').value,
      autoRestart: document.getElementById('autoRestart').checked,
      autoInstall: document.getElementById('autoInstall').checked,
      envVars: envVars,
    };
  }
  function isMacMeta(name) {
    var parts = String(name || '').split('/');
    var base = parts[parts.length - 1] || '';
    return parts.indexOf('__MACOSX') >= 0 || base === '.DS_Store' || base.indexOf('._') === 0;
  }

  // ---- スクリプト一覧・ログ ----
  function renderScripts() {
    if (!scriptsData) return;
    var limits = scriptsData.limits || {};
    if (scriptsData.formats) {
      document.getElementById('formats').innerHTML = scriptsData.formats.map(function (f) {
        return '<div class="entry"><div class="meta"><strong>' + esc(f.label) + '</strong> '
          + '<span class="badge">' + esc(f.exts) + '</span>'
          + '<div class="type">' + esc(f.note) + '</div></div></div>';
      }).join('');
    }
    if (scriptsData.samples) {
      document.getElementById('sampleSites').innerHTML = scriptsData.samples.map(function (sample) {
        return '<div class="entry"><div class="meta"><strong>' + esc(sample.label) + '</strong>'
          + '<div class="type">' + esc(sample.description) + '</div></div>'
          + '<button class="start" data-sample="' + esc(sample.id) + '">作成して起動</button></div>';
      }).join('');
      document.querySelectorAll('[data-sample]').forEach(function (btn) {
        btn.onclick = function () {
          btn.disabled = true;
          btn.textContent = '作成中…';
          api('/api/admin/scripts/create-sample', {
            method: 'POST',
            body: JSON.stringify({ sampleId: btn.getAttribute('data-sample') }),
          }).then(function (r) {
            btn.disabled = false;
            btn.textContent = '作成して起動';
            if (!r.data.ok) { show(msg2, r.data.error || '作成できませんでした', false); return; }
            scriptsData = r.data;
            if (r.data.script) selectedId = r.data.script.id;
            logMode = r.data.installing ? 'install' : 'run';
            window.__runnerBusy = true;
            renderScripts();
            show(msg2, (r.data.warning ? '⚠️ ' : '✅ ') + (r.data.message || '作成しました'), !r.data.warning);
          }).catch(function () {
            btn.disabled = false;
            btn.textContent = '作成して起動';
            show(msg2, '通信エラー', false);
          });
        };
      });
    }
    fillRuntimeSelects();
    document.getElementById('limits').textContent =
      '保存 ' + scriptsData.scripts.length + '/' + limits.maxScripts + '件 ／ 起動中 '
      + '🌐Webサイト用 ' + (scriptsData.runningWeb || 0) + '/' + limits.maxRunningWeb + '件・'
      + '🤖Bot用 ' + (scriptsData.runningBot || 0) + '/' + limits.maxRunningBot + '件（別枠）'
      + ' ／ 自動停止まで Webサイト用 最大' + limits.maxRuntimeMinutes + '分・Bot用 最大'
      + Math.round((limits.botMaxRuntimeMinutes || 1440) / 60) + '時間'
      + ' ／ メモリ上限' + limits.memoryMb + 'MB'
      + (limits.permissionModel ? ' ／ 権限モデル有効' : ' ／ ⚠️このNodeでは権限モデルが使えません')
      + ' ／ 依存インストール上限 ' + (limits.installTimeoutMinutes || 5) + '分・'
      + (limits.depsMaxMb || 200) + 'MB'
      + (limits.pythonAvailable
        ? ' ／ Python ' + limits.pythonVersion + ' 利用可'
        : ' ／ ⚠️この環境ではPython（python3）が見つかりません');
    var list = document.getElementById('list');
    if (!scriptsData.scripts.length) {
      list.innerHTML = '<p class="muted">まだファイルがありません。上のフォームからアップロードしてください。</p>';
      return;
    }
    function pingHtml(s) {
      if (!s.running) return '';
      var parts = [];
      if (s.ping) {
        if (s.ping.ms != null) parts.push('🏓 ' + s.ping.ms + 'ms');
        parts.push(s.ping.message || '');
        if (s.ping.checkedAt) parts.push('確認 ' + new Date(s.ping.checkedAt).toLocaleTimeString('ja-JP'));
      } else {
        parts.push('🏓 ピング未確認（「ピング」ボタンで確認できます）');
      }
      if (s.kind === 'bot') {
        parts.push('最終ログ: ' + (s.lastLogAt ? new Date(s.lastLogAt).toLocaleString('ja-JP') : 'まだなし'));
      }
      if (s.uptimeMs != null) parts.push('稼働 ' + fmtDuration(s.uptimeMs));
      return '<div class="type">' + esc(parts.filter(Boolean).join(' ／ ')) + '</div>';
    }
    function depsHtml(s) {
      var d = s.deps;
      if (!d) return '';
      var html = '<div class="type" style="margin-top:6px">';
      if (d.installing) {
        html += '<span class="badge" style="background:#b58900">📦 インストール中…</span> ';
      } else if (d.error) {
        html += '<span class="badge" style="background:#da373c">📦 依存エラー</span> ';
      } else if (d.needsInstall) {
        html += '<span class="badge" style="background:#b25e09">📦 要インストール</span> ';
      } else if (d.present) {
        html += '<span class="badge on">📦 インストール済み</span> ';
      }
      html += d.autoInstall ? '自動インストールON' : '自動インストールOFF';
      html += '</div>';
      [['npm', '📦 npm（package.json）'], ['pip', '🐍 pip（requirements.txt）']].forEach(function (pair) {
        var part = d[pair[0]];
        if (!part || !part.count) return;
        var pkgs = (part.packages || []).map(function (pkg) {
          return pkg.name + (pair[0] === 'npm' ? '@' + pkg.spec : (pkg.spec === '(指定なし)' ? '' : pkg.spec));
        }).join(', ');
        html += '<div class="type">' + esc(pair[1] + ': ' + pkgs) + '</div>';
        html += '<div class="type">前提ツール: ' + esc(part.runtimeLabel || '⚠️ランタイム未インストール')
          + (part.tool ? ' / ' + esc(part.tool.label) : '')
          + (part.installed ? ' ／ インストール済み' : ' ／ 未インストール') + '</div>';
        if (part.runtimeError) html += '<div class="type err">⚠️ ' + esc(part.runtimeError) + '</div>';
        if (part.tool && !part.tool.available && part.tool.message) {
          html += '<div class="type err">⚠️ ' + esc(part.tool.message) + '</div>';
        }
        (part.warnings || []).forEach(function (w) {
          html += '<div class="type">⚠️ ' + esc(w) + '</div>';
        });
      });
      if (d.build) {
        html += '<div class="type">🏗️ ' + esc(d.build.framework || 'ビルド対象サイト')
          + ': npm run build（' + esc(d.build.command) + ' → ' + esc(d.build.output) + '/）'
          + (d.build.built ? ' ／ ビルド済み' : ' ／ 要ビルド（インストール時に自動実行）') + '</div>';
        if (d.build.error) html += '<div class="type err">⚠️ ' + esc(d.build.error) + '</div>';
      }
      if (d.mediaTools) {
        html += '<div class="type">前提ツール: ffmpeg '
          + (d.mediaTools.ffmpeg.available ? '✅利用可' : '⚠️見つかりません')
          + ' ／ ffprobe ' + (d.mediaTools.ffprobe.available ? '✅利用可' : '⚠️見つかりません')
          + '（読み上げBot等のボイス再生に必要）</div>';
        if (d.mediaTools.message) html += '<div class="type err">⚠️ ' + esc(d.mediaTools.message) + '</div>';
      }
      if (s.envVarNames && s.envVarNames.length) {
        html += '<div class="type">環境変数: ' + esc(s.envVarNames.join(', ')) + '（値は表示しません）</div>';
      }
      if (d.error) html += '<div class="type err">⚠️ ' + esc(d.error) + '</div>';
      if (d.lastInstall && d.lastInstall.message && !d.installing) {
        html += '<div class="type">前回インストール: ' + esc(d.lastInstall.message) + '</div>';
      }
      return html;
    }
    function ttsHtml(s) {
      if (!s.isTtsBot) return '';
      if (s.deps && s.deps.installing) {
        return '<div class="tts starting"><div class="head">📦 インストール中…</div>'
          + '<div class="sub">終わったら自動で起動します。インストールログで進み具合を見られます</div></div>';
      }
      if (!s.running) {
        return '<div class="tts"><div class="head">⏹️ 読み上げBotは停止中です</div>'
          + '<div class="sub">「起動」を押すと、ここに起動完了・接続先・読み上げ中かどうかが出ます</div></div>';
      }
      var t = s.ttsStatus;
      if (!t) {
        return '<div class="tts starting"><div class="head">⏳ 読み上げBot起動中…</div>'
          + '<div class="sub">Discordへログインしてスラッシュコマンドを登録しています。'
          + '少し待つと「✅ 起動中・待機中」に変わります（変わらない場合はログを確認）</div></div>';
      }
      var ago = t.updatedAt ? Math.max(0, Math.round((Date.now() - Date.parse(t.updatedAt)) / 1000)) : null;
      var html = '<div class="tts ' + esc(t.state || '') + '"><div class="head">' + esc(t.label || '起動中')
        + (t.botName ? ' ／ ' + esc(t.botName) : '') + '</div>'
        + '<div class="sub">参加 ' + (t.guildCount || 0) + 'サーバー ／ 接続 ' + (t.connectedCount || 0)
        + '件 ／ 待ち行列 ' + (t.queueTotal || 0) + '件 ／ 声 ' + esc(t.engine || '')
        + (t.latencyMs != null ? ' ／ 応答 ' + t.latencyMs + 'ms' : '')
        + ' ／ スラッシュ登録 ' + (t.slashGuilds || 0) + 'サーバー'
        + (ago != null ? ' ／ 状態更新 ' + ago + '秒前' : '') + '</div>';
      (t.connected || []).forEach(function (c) {
        html += '<div class="sub">🎧 ' + esc(c.guild) + ' / 🔊' + esc(c.voiceChannel || '?')
          + ' / 💬' + esc(c.textChannel || '未設定') + ' / 待ち ' + (c.queue || 0) + '件'
          + (c.speaking ? ' / 🔊読み上げ中「' + esc(c.current || '') + '」' : ' / 💤待機中') + '</div>';
        if (c.dave && c.dave.protocolVersion) {
          html += '<div class="sub">' + (c.dave.canEncrypt
            ? '✅ DAVE暗号化準備OK（v' + c.dave.protocolVersion + '）'
            : '⚠️ DAVE暗号化準備中（この間は音が聞こえません。少し待つか /leave → /join し直してください）')
            + '</div>';
        }
      });
      if (t.ffmpeg || t.audio) {
        var ff = t.ffmpeg && t.ffmpeg.available
          ? '✅ ffmpegあり（' + (t.ffmpeg.source === 'imageio-ffmpeg' ? '同梱版' : 'システム') + '）'
          : '❌ ffmpegなし（再作成して依存を入れ直してください）';
        var opus = t.opusLoaded ? '✅ Opusあり' : '⚠️ libopusなし（ffmpegでOpus変換して再生）';
        var nacl = t.naclAvailable === false ? ' ／ ❌ PyNaClなし' : '';
        var davey = '';
        if (t.versions) {
          davey = t.daveyOk === false
            ? ' ／ ❌ davey ' + esc(t.versions.davey || 'なし')
              + '（無音になる組み合わせ。同じトークンで再作成して入れ直してください）'
            : ' ／ ✅ davey ' + esc(t.versions.davey || '') + '（DAVE対応）';
        }
        html += '<div class="sub">🎧 音声まわり: ' + ff + ' ／ ' + opus + nacl + davey + '</div>';
        if (t.versions) {
          html += '<div class="sub">バージョン: discord.py ' + esc(t.versions.discordPy || '?')
            + ' ／ davey ' + esc(t.versions.davey || 'なし')
            + ' ／ PyNaCl ' + esc(t.versions.pynacl || 'なし') + '</div>';
        }
        if (t.audio) {
          html += '<div class="sub">🎵 合成 成功' + (t.audio.synthOk || 0) + '回／失敗'
            + (t.audio.synthFail || 0) + '回 ／ 再生 成功' + (t.audio.playOk || 0)
            + '回／失敗' + (t.audio.playFail || 0) + '回'
            + (t.audio.lastEngine ? ' ／ 最終合成: ' + esc(t.audio.lastEngine)
              + ' ' + (t.audio.lastAudioBytes || 0) + 'バイト'
              + (t.audio.lastFormat ? '・' + esc(t.audio.lastFormat) : '')
              + (t.audio.lastDurationSec != null ? '・約' + t.audio.lastDurationSec + '秒' : '')
              : '')
            + (t.audio.lastPackets ? ' ／ 最終再生: ' + t.audio.lastPackets + 'パケット・'
              + esc(t.audio.lastMode || '') + '方式・音量' + t.audio.lastVolume : '')
            + '</div>';
          if (t.audio.lastError) {
            html += '<div class="sub" style="color:#d33">⚠️ 最終エラー: '
              + esc(t.audio.lastError) + '</div>';
          }
        }
      }
      if (!t.connectedCount) {
        html += '<div class="sub">まだボイスチャンネルに未接続です。Discordで入って <strong>/join</strong> してください（/status でも確認できます）</div>';
      }
      if (t.lastMessage) html += '<div class="sub">最新: ' + esc(t.lastMessage) + '</div>';
      return html + '</div>';
    }
    function entryHtml(s) {
      var badge = s.restarting
        ? '<span class="badge" style="background:#b58900">再起動待ち</span>'
        : s.isTtsBot && s.running && s.ttsStatus
          ? '<span class="badge on">' + esc(s.ttsStatus.label || '起動中') + '</span>'
          : s.isTtsBot && s.running
            ? '<span class="badge" style="background:#b58900">⏳ 起動中…</span>'
            : s.running
              ? '<span class="badge on">起動中</span>'
              : '<span class="badge">停止中</span>';
      var typeLabel = s.typeLabel || s.type;
      var isBot = s.kind === 'bot';
      var publicBadge = isBot
        ? ' <span class="badge bot">🤖 Bot用（常駐）</span>'
          + (s.autoRestart ? ' <span class="badge">自動再起動ON</span>' : '')
          + (s.restartCount ? ' <span class="badge">再起動' + s.restartCount + '回</span>' : '')
        : s.public
          ? ' <span class="badge" style="background:#b25e09">🌐 公開中</span>'
          : ' <span class="badge">非公開</span>';
      var runtimeBadge = ' <span class="badge">' + esc(s.runtimeLabel || '') + '</span>';
      var urls = '';
      if (s.running && s.appUrl) {
        urls += '<div class="type">オーナー用URL: <a href="' + esc(s.appUrl) + '" target="_blank" rel="noopener">'
          + esc(location.origin + s.appUrl) + '</a></div>';
      }
      if (s.public && s.publicUrl) {
        urls += '<div class="type">公開URL（誰でも見られます）: <a href="' + esc(s.publicUrl)
          + '" target="_blank" rel="noopener">' + esc(location.origin + s.publicUrl) + '</a> '
          + '<button class="sub" data-copy="' + esc(location.origin + s.publicUrl) + '">コピー</button></div>';
      }
      var sub = Math.max(1, Math.round(s.size / 1024)) + 'KB'
        + (s.entry ? ' ／ 入口: ' + s.entry : '')
        + (s.fileCount ? ' ／ ' + s.fileCount + 'ファイル' : '')
        + ' ／ '
        + new Date(s.uploadedAt).toLocaleString('ja-JP')
        + (s.running && s.startedAt ? ' ／ 起動: ' + new Date(s.startedAt).toLocaleTimeString('ja-JP') : '')
        + (!s.running && s.lastExit ? ' ／ ' + s.lastExit.reason : '');
      return '<div class="entry"><div class="meta"><strong>' + esc(s.name) + '</strong> ' + badge
        + ' <span class="badge">' + esc(typeLabel) + '</span>' + publicBadge + runtimeBadge
        + (s.needsRestart ? ' <span class="badge" style="background:#b58900">更新済み・再起動で反映</span>' : '')
        + '<div class="type">' + esc(sub) + '</div>' + ttsHtml(s) + pingHtml(s) + depsHtml(s) + urls + '</div>'
        + (s.running
          ? '<button class="danger" data-stop="' + esc(s.id) + '">停止</button>'
          : '<button class="start" data-run="' + esc(s.id) + '">起動</button>')
        + (s.running && s.appUrl
          ? '<a class="btn sub" href="' + esc(s.appUrl) + '" target="_blank" rel="noopener">Webで開く</a>'
          : '')
        + (isBot
          ? ''
          : s.public
            ? '<button class="sub" data-unpublish="' + esc(s.id) + '">公開を止める</button>'
            : '<button class="sub" data-publish="' + esc(s.id) + '">公開する</button>')
        + '<button class="sub" data-log="' + esc(s.id) + '">ログ</button>'
        + (s.running ? '<button class="sub" data-ping="' + esc(s.id) + '">🏓 ピング</button>' : '')
        + (s.running ? '<button class="sub" data-restart="' + esc(s.id) + '">再起動</button>' : '')
        + (s.deps && s.deps.present && !s.running && !s.deps.installing
          ? '<button class="sub" data-install="' + esc(s.id) + '">'
            + (s.deps.needsInstall ? '📦 インストール' : '📦 再インストール') + '</button>'
            + (s.deps.needsInstall
              ? '<button class="start" data-install-start="' + esc(s.id) + '">' + (s.deps.needsBuild ? '🏗️ ビルドして起動' : '📦 インストールして起動') + '</button>' : '')
          : '')
        + (s.deps && s.deps.installing
          ? '<button class="danger" data-install-cancel="' + esc(s.id) + '">インストール中止</button>' : '')
        + (s.deps && s.deps.present
          ? '<button class="sub" data-install-log="' + esc(s.id) + '">📦 インストールログ</button>' : '')
        + '<button class="sub" data-edit="' + esc(s.id) + '">✏️ コード編集</button>'
        + '<button class="sub" data-replace="' + esc(s.id) + '">📁 ファイル置換</button>'
        + '<div class="type" style="flex-basis:100%">設定: '
        + '<select data-cfg-kind="' + esc(s.id) + '" style="display:inline-block;width:auto;padding:6px 10px;font-size:13px"'
        + (s.running ? ' disabled title="用途変更は停止中のみ"' : '') + '>'
        + '<option value="web"' + (isBot ? '' : ' selected') + '>🌐 Webサイト用</option>'
        + '<option value="bot"' + (isBot ? ' selected' : '') + '>🤖 Bot用（常駐）</option></select> '
        + (s.runtimeKind === 'node' || s.runtimeKind === 'python'
          ? '<select data-cfg-runtime="' + esc(s.id) + '" data-runtime-kind="' + esc(s.runtimeKind) + '" style="display:inline-block;width:auto;padding:6px 10px;font-size:13px">'
            + runtimeOptionsHtml(scriptsData.runtimes && scriptsData.runtimes[s.runtimeKind], '自動')
              .replace('value="' + esc(s.runtimeSelection || 'auto') + '"',
                'value="' + esc(s.runtimeSelection || 'auto') + '" selected')
            + '</select> '
          : '')
        + (isBot
          ? '<label style="display:inline;font-size:13px"><input type="checkbox" data-cfg-restart="' + esc(s.id) + '"'
            + (s.autoRestart ? ' checked' : '') + '> 自動再起動</label> '
          : '')
        + (s.deps && s.deps.present
          ? '<label style="display:inline;font-size:13px"><input type="checkbox" data-cfg-autoinstall="' + esc(s.id) + '"'
            + (s.autoInstall ? ' checked' : '') + '> 起動前に自動インストール</label>'
          : '')
        + '</div>'
        + (s.running ? '' : '<button class="danger" data-del="' + esc(s.id) + '">削除</button>')
        + '</div>';
    }
    var webScripts = scriptsData.scripts.filter(function (s) { return s.kind !== 'bot'; });
    var botScripts = scriptsData.scripts.filter(function (s) { return s.kind === 'bot'; });
    list.innerHTML =
      '<h2 style="margin:14px 0 10px">🌐 Webサイト用（起動中 ' + (scriptsData.runningWeb || 0)
      + '/' + limits.maxRunningWeb + '件・公開URL付き）</h2>'
      + (webScripts.length ? webScripts.map(entryHtml).join('') : '<p class="muted">Webサイト用のファイルはまだありません。</p>')
      + '<h2 style="margin:18px 0 10px">🤖 Bot用・常駐（起動中 ' + (scriptsData.runningBot || 0)
      + '/' + limits.maxRunningBot + '件・長時間稼働・自動再起動可）</h2>'
      + (botScripts.length ? botScripts.map(entryHtml).join('') : '<p class="muted">Bot用のファイルはまだありません。アップロード時に用途で「Bot用」を選んでください。</p>');
    list.querySelectorAll('[data-run]').forEach(function (btn) {
      btn.onclick = function () { scriptAction('run', btn.getAttribute('data-run')); };
    });
    list.querySelectorAll('[data-stop]').forEach(function (btn) {
      btn.onclick = function () { scriptAction('stop', btn.getAttribute('data-stop')); };
    });
    list.querySelectorAll('[data-del]').forEach(function (btn) {
      btn.onclick = function () {
        if (confirm('このファイルを削除しますか？')) scriptAction('delete', btn.getAttribute('data-del'));
      };
    });
    list.querySelectorAll('[data-publish]').forEach(function (btn) {
      btn.onclick = function () {
        if (confirm('このWebアプリ/HTMLを公開しますか？\\n公開URLを知っている人は誰でも（認証なしで）見られるようになります。個人情報や管理機能を含むものは公開しないでください。')) {
          scriptAction('publish', btn.getAttribute('data-publish'), { public: true });
        }
      };
    });
    list.querySelectorAll('[data-unpublish]').forEach(function (btn) {
      btn.onclick = function () { scriptAction('publish', btn.getAttribute('data-unpublish'), { public: false }); };
    });
    list.querySelectorAll('[data-copy]').forEach(function (btn) {
      btn.onclick = function () {
        var text = btn.getAttribute('data-copy');
        if (navigator.clipboard) {
          navigator.clipboard.writeText(text).then(function () { show(msg2, '公開URLをコピーしました', true); });
        } else {
          show(msg2, text, true);
        }
      };
    });
    list.querySelectorAll('[data-cfg-kind]').forEach(function (sel) {
      sel.onchange = function () {
        scriptAction('configure', sel.getAttribute('data-cfg-kind'), { options: { kind: sel.value } });
      };
    });
    list.querySelectorAll('[data-cfg-runtime]').forEach(function (sel) {
      sel.onchange = function () {
        var options = {};
        options[sel.getAttribute('data-runtime-kind') === 'python' ? 'pythonVersion' : 'nodeVersion'] = sel.value;
        scriptAction('configure', sel.getAttribute('data-cfg-runtime'), { options: options });
      };
    });
    list.querySelectorAll('[data-cfg-restart]').forEach(function (box) {
      box.onchange = function () {
        scriptAction('configure', box.getAttribute('data-cfg-restart'), { options: { autoRestart: box.checked } });
      };
    });
    list.querySelectorAll('[data-cfg-autoinstall]').forEach(function (box) {
      box.onchange = function () {
        scriptAction('configure', box.getAttribute('data-cfg-autoinstall'), { options: { autoInstall: box.checked } });
      };
    });
    list.querySelectorAll('[data-install]').forEach(function (btn) {
      btn.onclick = function () {
        btn.disabled = true; btn.textContent = '📦 インストール中…';
        selectedId = btn.getAttribute('data-install'); logMode = 'install';
        scriptAction('install', selectedId, {});
      };
    });
    list.querySelectorAll('[data-install-start]').forEach(function (btn) {
      btn.onclick = function () {
        btn.disabled = true; btn.textContent = '📦 インストール中…';
        selectedId = btn.getAttribute('data-install-start'); logMode = 'install';
        scriptAction('install', selectedId, { autoStart: true });
      };
    });
    list.querySelectorAll('[data-install-cancel]').forEach(function (btn) {
      btn.onclick = function () { scriptAction('install-cancel', btn.getAttribute('data-install-cancel')); };
    });
    list.querySelectorAll('[data-install-log]').forEach(function (btn) {
      btn.onclick = function () {
        selectedId = btn.getAttribute('data-install-log'); logMode = 'install'; renderLogs();
      };
    });
    list.querySelectorAll('[data-log]').forEach(function (btn) {
      btn.onclick = function () { selectedId = btn.getAttribute('data-log'); logMode = 'run'; renderLogs(); };
    });
    list.querySelectorAll('[data-ping]').forEach(function (btn) {
      btn.onclick = function () {
        btn.disabled = true;
        btn.textContent = '🏓 確認中…';
        scriptAction('ping', btn.getAttribute('data-ping'));
      };
    });
    list.querySelectorAll('[data-restart]').forEach(function (btn) {
      btn.onclick = function () { scriptAction('restart', btn.getAttribute('data-restart')); };
    });
    list.querySelectorAll('[data-edit]').forEach(function (btn) {
      btn.onclick = function () { openEditor(btn.getAttribute('data-edit')); };
    });
    list.querySelectorAll('[data-replace]').forEach(function (btn) {
      btn.onclick = function () {
        replaceTargetId = btn.getAttribute('data-replace');
        var input = document.getElementById('replaceFile');
        input.value = '';
        input.click();
      };
    });
    renderLogs();
  }
  function renderLogs() {
    if (!scriptsData) return;
    var target = scriptsData.scripts.find(function (s) { return s.id === selectedId; })
      || scriptsData.scripts.find(function (s) { return s.running; })
      || scriptsData.scripts[scriptsData.scripts.length - 1];
    var pre = document.getElementById('logs');
    if (!target) {
      document.getElementById('logTitle').textContent = '';
      pre.textContent = 'スクリプトを選ぶとログが表示されます。';
      return;
    }
    selectedId = target.id;
    var showInstall = logMode === 'install' && target.deps
      && (target.deps.installing || (target.deps.installLogs && target.deps.installLogs.length));
    document.getElementById('logTitle').textContent = '（' + target.name
      + (showInstall ? '・インストールログ' : '') + '）';
    var nearBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 40;
    pre.textContent = (target.logs && target.logs.length)
      ? target.logs.join('\\n')
      : 'まだログはありません。';
    if (nearBottom) pre.scrollTop = pre.scrollHeight;
  }
  function loadScripts() {
    api('/api/admin/scripts').then(function (r) {
      if (!r.data.ok) {
        if (r.status === 403) denyNotOwner();
        return;
      }
      scriptsData = r.data;
      window.__runnerBusy = (r.data.scripts || []).some(function (sc) {
        return sc.running || (sc.deps && sc.deps.installing);
      });
      renderScripts();
    }).catch(function () { /* 次の自動更新で再試行 */ });
  }
  document.getElementById('reload').onclick = function () { loadScripts(); loadStatus(); };

  function scriptAction(action, id, extra) {
    api('/api/admin/scripts/' + action, {
      method: 'POST',
      body: JSON.stringify(Object.assign({ id: id }, extra || {})),
    }).then(function (r) {
      if (!r.data.ok) { show(msg2, r.data.error || '実行できませんでした', false); return; }
      selectedId = id;
      scriptsData = r.data;
      window.__runnerBusy = (r.data.scripts || []).some(function (sc) {
        return sc.running || (sc.deps && sc.deps.installing);
      });
      renderScripts();
      show(msg2, r.data.message || '完了しました', true);
    }).catch(function () { show(msg2, '通信エラー', false); });
  }


  // ---- ドラッグ&ドロップ + プレビュー ----
  var dropzone = document.getElementById('dropzone');
  var fileInputEl = document.getElementById('file');
  function showPreview(fileOrFiles) {
    var box = document.getElementById('preview');
    var body = document.getElementById('previewBody');
    var files = !fileOrFiles ? [] : (fileOrFiles.length !== undefined && !fileOrFiles.name
      ? Array.prototype.slice.call(fileOrFiles) : [fileOrFiles]);
    files = files.filter(function (f) { return !isMacMeta(f.webkitRelativePath || f.name); });
    var file = files[0] || null;
    document.getElementById('fileName').textContent = !files.length ? ''
      : files.length === 1
        ? ('選択中: ' + file.name + '（' + Math.max(1, Math.round(file.size / 1024)) + 'KB）')
        : ('選択中: ' + files.length + 'ファイル（1つのプロジェクトとしてアップロード）: '
          + files.map(function (f) { return f.webkitRelativePath || f.name; }).join(', '));
    if (!file) { box.hidden = true; body.innerHTML = ''; return; }
    if (files.length > 1) {
      box.hidden = false;
      body.innerHTML = '<p class="muted">📁 ' + files.length + 'ファイルを1つのプロジェクトとしてアップロードします。入口（main.py / index.js / index.html等）は自動検出され、requirements.txt / package.json があれば依存もインストールできます。</p>';
      return;
    }
    if (/\.zip$/i.test(file.name)) {
      box.hidden = false;
      body.innerHTML = '<p class="muted">📦 Zipプロジェクトです。アップロードすると展開して入口を自動検出します。</p>';
      return;
    }
    file.text().then(function (text) {
      box.hidden = false;
      if (/\.html?$/i.test(file.name)) {
        var frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.title = 'HTMLプレビュー';
        body.innerHTML = '';
        body.appendChild(frame);
        frame.srcdoc = text;
      } else {
        var pre = document.createElement('pre');
        pre.textContent = text.slice(0, 8000) + (text.length > 8000 ? '\\n…（以下省略）' : '');
        body.innerHTML = '';
        body.appendChild(pre);
      }
    }).catch(function () { box.hidden = true; });
  }
  if (dropzone && fileInputEl) {
    dropzone.onclick = function (ev) { if (ev.target !== fileInputEl) fileInputEl.click(); };
    dropzone.onkeydown = function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); fileInputEl.click(); } };
    fileInputEl.onchange = function () { showPreview(fileInputEl.files); };
    ['dragenter', 'dragover'].forEach(function (name) {
      dropzone.addEventListener(name, function (ev) { ev.preventDefault(); dropzone.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach(function (name) {
      dropzone.addEventListener(name, function (ev) { ev.preventDefault(); dropzone.classList.remove('drag'); });
    });
    dropzone.addEventListener('drop', function (ev) {
      var files = ev.dataTransfer && ev.dataTransfer.files;
      if (files && files.length) {
        try { fileInputEl.files = files; } catch (e) { /* 一部ブラウザ対策 */ }
        showPreview(files);
        show(msg2, 'ファイルを受け取りました。「アップロード」ボタンで送信できます。', true);
      }
    });
    // ページ全体への誤ドロップで遷移しないようにする
    ['dragover', 'drop'].forEach(function (name) {
      document.addEventListener(name, function (ev) { ev.preventDefault(); });
    });
  }
  document.getElementById('pasteCode').addEventListener('input', function () {
    var name = document.getElementById('pasteName').value.trim();
    var code = this.value;
    var box = document.getElementById('preview');
    var body = document.getElementById('previewBody');
    if (!code.trim()) { if (!fileInputEl.files.length) box.hidden = true; return; }
    box.hidden = false;
    if (/\.html?$/i.test(name)) {
      var frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.title = 'HTMLプレビュー';
      body.innerHTML = '';
      body.appendChild(frame);
      frame.srcdoc = code;
    } else {
      var pre = document.createElement('pre');
      pre.textContent = code.slice(0, 8000);
      body.innerHTML = '';
      body.appendChild(pre);
    }
  });
  document.getElementById('logCopy').onclick = function () {
    var text = document.getElementById('logs').textContent;
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { show(msg2, 'ログをコピーしました', true); });
  };
  document.getElementById('logBottom').onclick = function () {
    var pre = document.getElementById('logs');
    pre.scrollTop = pre.scrollHeight;
  };

  // ---- ファイル読み取り共通（アップロード／置き換え） ----
  function readFilePayload(file, onOk) {
    var isZip = /\\.zip$/i.test(file.name);
    if (!/\\.(js|mjs|cjs|ts|mts|cts|tsx|jsx|vue|svelte|astro|py|php|rb|go|html?|css|scss|json|txt|md|xml|svg|csv|toml|yaml|yml|zip)$/i.test(file.name)) {
      show(msg2, '対応形式は JS/TS/Python/PHP/Ruby/Go/HTML/CSS/JSON等の静的ファイル/Zip です（React/Vue等はZipで）', false); return;
    }
    var limit = isZip ? 2 * 1024 * 1024
      : (/\\.(html?|css|scss|json|txt|md|xml|svg|csv|toml|yaml|yml)$/i.test(file.name) ? 1024 * 1024 : 256 * 1024);
    if (file.size > limit) {
      show(msg2, 'ファイルが大きすぎます（上限' + Math.round(limit / 1024) + 'KB）', false); return;
    }
    if (isZip) {
      file.arrayBuffer().then(function (buf) {
        var bytes = new Uint8Array(buf);
        var binary = '';
        for (var i = 0; i < bytes.length; i += 32768) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
        }
        onOk(file.name, null, btoa(binary));
      }).catch(function () { show(msg2, 'ファイルを読めませんでした', false); });
    } else {
      file.text().then(function (text) { onOk(file.name, text, null); })
        .catch(function () { show(msg2, 'ファイルを読めませんでした', false); });
    }
  }

  // ---- ファイル置き換え（途中で変更。ID・URL・設定はそのまま） ----
  document.getElementById('replaceFile').addEventListener('change', function () {
    var file = this.files && this.files[0];
    var id = replaceTargetId;
    replaceTargetId = null;
    if (!file || !id) return;
    var target = scriptsData && scriptsData.scripts.find(function (s) { return s.id === id; });
    var label = target ? target.name : id;
    if (!confirm('「' + label + '」を「' + file.name + '」で置き換えますか？\\nID・URL・用途・公開設定はそのまま引き継がれます。起動中でも保存でき、再起動で反映されます。')) return;
    readFilePayload(file, function (name, content, contentBase64) {
      api('/api/admin/scripts/replace', {
        method: 'POST',
        body: JSON.stringify({ id: id, name: name, content: content, contentBase64: contentBase64 }),
      }).then(function (r) {
        if (!r.data.ok) { show(msg2, r.data.error || '置き換えできませんでした', false); return; }
        selectedId = id;
        scriptsData = r.data;
        renderScripts();
        show(msg2, r.data.message || '置き換えました', true);
      }).catch(function () { show(msg2, '通信エラー', false); });
    });
  });

  // ---- コード編集エディタ ----
  function editorMsg(text, ok) {
    show(document.getElementById('editorMsg'), text, ok);
  }
  function loadEditorCode(id, path) {
    api('/api/admin/scripts/code', {
      method: 'POST',
      body: JSON.stringify({ id: id, path: path || null }),
    }).then(function (r) {
      if (!r.data.ok) { editorMsg(r.data.error || 'コードを読み込めませんでした', false); return; }
      var code = r.data.code;
      editorId = code.id;
      editorDirty = false;
      document.getElementById('editorTitle').textContent = '（' + code.name + '）';
      var sel = document.getElementById('editorFile');
      sel.innerHTML = (code.files || []).map(function (f) {
        return '<option value="' + esc(f.path) + '">'
          + esc(f.path) + (code.entry && f.path === code.entry ? '（入口）' : '')
          + '（' + Math.max(1, Math.round(f.size / 1024)) + 'KB）</option>';
      }).join('');
      sel.value = code.path;
      document.getElementById('editorCode').value = code.content;
      editorMsg('', true);
    }).catch(function () { editorMsg('通信エラー', false); });
  }
  function openEditor(id) {
    var card = document.getElementById('editorCard');
    card.hidden = false;
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    loadEditorCode(id, null);
  }
  document.getElementById('editorFile').addEventListener('change', function () {
    if (!editorId) return;
    if (editorDirty && !confirm('保存していない変更があります。破棄して別のファイルを開きますか？')) {
      loadEditorCode(editorId, null);
      return;
    }
    loadEditorCode(editorId, this.value);
  });
  document.getElementById('editorCode').addEventListener('input', function () { editorDirty = true; });
  document.getElementById('editorClose').onclick = function () {
    if (editorDirty && !confirm('保存していない変更があります。閉じますか？')) return;
    editorDirty = false;
    editorId = null;
    document.getElementById('editorCard').hidden = true;
  };
  function saveEditor(restartAfter) {
    if (!editorId) return;
    var id = editorId;
    var path = document.getElementById('editorFile').value;
    var content = document.getElementById('editorCode').value;
    editorMsg('保存中…', true);
    api('/api/admin/scripts/update-code', {
      method: 'POST',
      body: JSON.stringify({ id: id, path: path, content: content }),
    }).then(function (r) {
      if (!r.data.ok) { editorMsg(r.data.error || '保存できませんでした', false); return; }
      editorDirty = false;
      selectedId = id;
      scriptsData = r.data;
      window.__runnerBusy = (r.data.scripts || []).some(function (sc) {
        return sc.running || (sc.deps && sc.deps.installing);
      });
      renderScripts();
      editorMsg(r.data.message || '保存しました', true);
      if (restartAfter) {
        editorMsg('保存しました。再起動中…', true);
        api('/api/admin/scripts/restart', {
          method: 'POST',
          body: JSON.stringify({ id: id }),
        }).then(function (r2) {
          if (!r2.data.ok) { editorMsg(r2.data.error || '再起動できませんでした', false); return; }
          scriptsData = r2.data;
          renderScripts();
          editorMsg(r2.data.message || '再起動しました', true);
        }).catch(function () { editorMsg('通信エラー（保存は完了しています）', false); });
      }
    }).catch(function () { editorMsg('通信エラー', false); });
  }
  document.getElementById('editorSave').onclick = function () { saveEditor(false); };
  document.getElementById('editorSaveRestart').onclick = function () { saveEditor(true); };


  // ---- 読み上げBot（トークンを貼るだけ: 確認→作成→自動インストール→自動起動） ----
  function sampleMsg(text, ok) {
    show(document.getElementById('sampleMsg'), text, ok);
  }
  function checkTokenFormat(raw) {
    var token = String(raw || '').trim().replace(/^["']|["']$/g, '').trim();
    if (/^Bot\\s+/i.test(token)) token = token.replace(/^Bot\\s+/i, '').trim();
    if (!token) return 'Botトークンを貼ってください（Developer Portal → Bot → Reset Token）';
    if (/\\s/.test(token)) return 'トークンに空白や改行が混ざっています。トークンだけを1行で貼ってください';
    if (/^mfa\\./i.test(token)) return 'それはユーザートークンの形式です。Botトークンを使ってください';
    var parts = token.split('.');
    if (parts.length !== 3 || parts.some(function (part) { return !/^[A-Za-z0-9_-]+$/.test(part); })) {
      return 'Botトークンの形式ではありません（「.」で3つに分かれた文字列です）。Application IDやClient Secretではなく、Botタブのトークンを貼ってください';
    }
    if (parts[0].length < 20 || parts[0].length > 32 || parts[1].length < 5 || parts[1].length > 10
      || parts[2].length < 20 || parts[2].length > 80) {
      return 'Botトークンの長さが合いません。コピーが途中で切れていないか確認してください';
    }
    return '';
  }
  document.getElementById('sampleTts').onclick = function () {
    var token = document.getElementById('sampleToken').value.trim();
    var voicevox = document.getElementById('sampleVoicevox').value.trim();
    var engine = document.getElementById('sampleEngine').value;
    var speaker = document.getElementById('sampleSpeaker').value.trim();
    var formatError = checkTokenFormat(token);
    if (formatError) { sampleMsg('❌ ' + formatError, false); return; }
    if (engine === 'voicevox' && !voicevox) {
      sampleMsg('❌ VOICEVOXを使うにはVOICEVOX_URLが必要です。URLを入れるか、声をgTTSにしてください', false);
      return;
    }
    if (speaker && !/^\\d{1,3}$/.test(speaker)) {
      sampleMsg('❌ VOICEVOX話者IDは0〜999の整数で指定してください', false);
      return;
    }
    var btn = this;
    btn.disabled = true;
    btn.textContent = '確認・作成中…';
    document.getElementById('sampleResult').innerHTML = '';
    sampleMsg('① トークンをDiscordで確認中… ② 作成 ③ 依存を自動インストール ④ 自動起動、まで一気に進めます', true);
    api('/api/admin/scripts/create-tts-bot', {
      method: 'POST',
      body: JSON.stringify({
        token: token,
        voicevoxUrl: voicevox,
        voicevoxSpeaker: speaker,
        engine: engine,
        pythonVersion: document.getElementById('pythonSelect').value,
      }),
    }).then(function (r) {
      btn.disabled = false;
      btn.textContent = '🔊 トークンで作成して起動';
      if (!r.data.ok) {
        sampleMsg('❌ ' + (r.data.error || '作成できませんでした'), false);
        return;
      }
      scriptsData = r.data;
      if (r.data.script) selectedId = r.data.script.id;
      logMode = r.data.installing ? 'install' : 'run';
      window.__runnerBusy = true;
      renderScripts();
      document.getElementById('sampleToken').value = '';
      sampleMsg((r.data.warning ? '⚠️ ' : '✅ ') + (r.data.message || '読み上げBotを作成しました'), !r.data.warning);
      var invite = String(r.data.inviteUrl || '');
      if (invite.indexOf('https://discord.com/oauth2/authorize?') === 0) {
        var botName = (r.data.bot && r.data.bot.username) || '読み上げBot';
        document.getElementById('sampleResult').innerHTML =
          '<div class="alert" style="margin:12px 0">'
          + '<strong>次は招待だけです。</strong>「' + esc(botName) + '」をサーバーに入れてください'
          + '（接続・発言・メッセージ送信などの権限付きリンクです）。<br>'
          + '<a href="' + esc(invite) + '" target="_blank" rel="noopener">' + esc(invite) + '</a><br>'
          + '<a class="btn" href="' + esc(invite) + '" target="_blank" rel="noopener" style="margin-top:10px">サーバーに招待する</a>'
          + '<p class="muted" style="margin:10px 0 0">招待できたら、ボイスチャンネルに入ってテキストチャンネルで <strong>/join</strong> と送ってください。'
          + 'そのチャンネルのメッセージを自動で読み上げます（/status で状態確認、/help でコマンド一覧）。'
          + '/join が出ない場合は、この招待リンク（applications.commands付き）から入れ直してください。読み上げない場合は、Developer Portal → Bot で <strong>Message Content Intent</strong> がONか確認してください。</p>'
          + '</div>';
      }
    }).catch(function () {
      btn.disabled = false;
      btn.textContent = '🔊 トークンで作成して起動';
      sampleMsg('❌ 通信エラー。Botが起動中か確認して、もう一度押してください', false);
    });
  };

  // ---- アップロード ----
  document.getElementById('upload').onclick = function () {
    var fileInput = document.getElementById('file');
    var file = fileInput.files && fileInput.files[0];
    var btn = document.getElementById('upload');
    function send(name, content, contentBase64) {
      btn.disabled = true;
      api('/api/admin/scripts/upload', {
        method: 'POST',
        body: JSON.stringify({ name: name, content: content, contentBase64: contentBase64, options: uploadOptions() }),
      }).then(function (r) {
        btn.disabled = false;
        if (!r.data.ok) { show(msg2, r.data.error || 'アップロードできませんでした', false); return; }
        scriptsData = r.data;
        if (r.data.script) selectedId = r.data.script.id;
        renderScripts();
        fileInput.value = ''; showPreview(null);
        document.getElementById('envToken').value = '';
        document.getElementById('pasteCode').value = '';
        show(msg2, '✅ アップロードしました。「起動」ボタンで実行できます。Webアプリ/HTMLは起動後に「Webで開く」から開けます（公開は既定OFF）。', true);
      }).catch(function () { btn.disabled = false; show(msg2, '通信エラー', false); });
    }
    var allFiles = Array.prototype.slice.call(fileInput.files || [])
      .filter(function (f) { return !isMacMeta(f.webkitRelativePath || f.name); });
    if (allFiles.length > 1) {
      if (allFiles.some(function (f) { return /\.zip$/i.test(f.name); })) {
        show(msg2, 'Zipは複数ファイルに混ぜられません。Zip単体でアップロードしてください', false);
        return;
      }
      btn.disabled = true;
      Promise.all(allFiles.map(function (f) {
        return f.arrayBuffer().then(function (buf) {
          var bytes = new Uint8Array(buf);
          var binary = '';
          for (var i = 0; i < bytes.length; i += 32768) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
          }
          return { name: f.webkitRelativePath || f.name, contentBase64: btoa(binary) };
        });
      })).then(function (payloadFiles) {
        return api('/api/admin/scripts/upload-multi', {
          method: 'POST',
          body: JSON.stringify({ files: payloadFiles, options: uploadOptions() }),
        });
      }).then(function (r) {
        btn.disabled = false;
        if (!r.data.ok) { show(msg2, r.data.error || 'アップロードできませんでした', false); return; }
        scriptsData = r.data;
        if (r.data.script) selectedId = r.data.script.id;
        renderScripts();
        fileInput.value = ''; showPreview(null);
        document.getElementById('envToken').value = '';
        show(msg2, '✅ ' + allFiles.length + 'ファイルを1つのプロジェクトとしてアップロードしました。「起動」ボタンで実行できます。', true);
      }).catch(function () { btn.disabled = false; show(msg2, '通信エラー', false); });
      return;
    }
    if (file) {
      readFilePayload(file, function (name, content, contentBase64) {
        send(name, content, contentBase64);
      });
      return;
    }
    var name = document.getElementById('pasteName').value.trim() || 'script.js';
    var code = document.getElementById('pasteCode').value;
    if (!code.trim()) { show(msg2, 'ファイルを選ぶか、コードを貼り付けてください', false); return; }
    send(name, code);
  };
})();
</script>
</body>
</html>`;
}

module.exports = { runnerPageHtml };
