'use strict';

/**
 * コードファイル起動の専用ページ /runner（オーナー専用）。
 * Discord公式OAuthでログインし、オーナーIDと一致した場合だけ使える。
 * それ以外のアカウントは一切使えない（API側でもオーナー判定を必須にしている）。
 * ログインは既存の /auth を経由し、state=runner.<nonce> で戻す。
 * セッションは管理ページと共通（AUTH_SECRET署名・30分・HttpOnly Cookie）。
 */

function runnerPageHtml() {
  const clientId = process.env.CLIENT_ID || '';
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>コードランナー（オーナー専用）</title>
<style>
  * { box-sizing: border-box; }
  [hidden] { display:none !important; }
  html, body { max-width:100%; overflow-x:hidden; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background:#1e1f22; color:#f2f3f5; margin:0; padding:24px 16px; }
  .wrap { width:100%; max-width:860px; margin:0 auto; min-width:0; }
  .card { background:#2b2d31; border-radius:16px; padding:20px; margin-bottom:16px; min-width:0; overflow-wrap:anywhere; }
  .alert { background:#3a2d1e; border:1px solid #f0b232; border-radius:12px; padding:16px; margin:16px 0; line-height:1.7; font-size:14px; }
  h1 { font-size:20px; margin:0 0 8px; }
  h2 { font-size:16px; margin:0 0 12px; }
  .muted { color:#b5bac1; font-size:13px; line-height:1.7; }
  label { display:block; font-size:13px; color:#b5bac1; margin:14px 0 6px; }
  input[type="text"], input[type="file"], textarea { display:block; width:100%; max-width:100%; min-width:0; padding:12px; border-radius:10px; border:1px solid #3f4147;
    background:#1e1f22; color:#f2f3f5; font-size:16px; }
  textarea { resize:vertical; min-height:140px; line-height:1.6; font-family:ui-monospace, monospace; font-size:14px; }
  button, a.btn { display:inline-block; background:#5865f2; color:#fff; border:0; border-radius:10px;
    padding:13px 20px; font-size:16px; font-weight:700; cursor:pointer; text-decoration:none; white-space:nowrap; }
  button:disabled { opacity:.5; }
  button.sub { background:#3f4147; font-size:14px; padding:10px 14px; }
  button.danger { background:#da373c; font-size:13px; padding:8px 12px; }
  button.start { background:#248046; font-size:14px; padding:10px 14px; }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
  .grow { flex:1 1 auto; min-width:0; }
  .entry { display:flex; gap:10px; align-items:center; background:#1e1f22; border-radius:10px;
    padding:10px 12px; margin-bottom:8px; flex-wrap:wrap; }
  .entry .meta { flex:1; min-width:160px; word-break:break-all; font-size:14px; }
  .entry .type { color:#b5bac1; font-size:12px; }
  .badge { display:inline-block; border-radius:6px; padding:1px 7px; font-size:12px; font-weight:700; color:#fff; background:#4e5058; }
  .badge.on { background:#248046; }
  .ok { color:#57f287; } .err { color:#f04747; }
  #msg, #msg2 { white-space:pre-wrap; font-size:14px; line-height:1.6; }
  .statgrid { display:grid; grid-template-columns:repeat(auto-fit,minmax(140px,1fr)); gap:10px; margin:12px 0; }
  .stat { background:#1e1f22; border-radius:10px; padding:12px; min-width:0; }
  .stat .label { color:#b5bac1; font-size:12px; }
  .stat .value { font-size:20px; font-weight:700; margin-top:2px; overflow-wrap:anywhere; }
  .stat .sub { color:#b5bac1; font-size:12px; margin-top:2px; }
  .dot { display:inline-block; width:12px; height:12px; border-radius:50%; background:#f04747; vertical-align:middle; }
  .dot.on { background:#57f287; }
  pre.logs { background:#111214; border-radius:10px; padding:12px; max-height:420px; overflow:auto;
    white-space:pre-wrap; overflow-wrap:anywhere; font-size:13px; line-height:1.6; }
  a { color:#00a8fc; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card" id="loginCard">
    <h1>▶️ コードランナー（オーナー専用）</h1>
    <p class="muted">JavaScript / TypeScript / Python / HTML・CSS・JSON等の静的ファイル / Zipプロジェクトをアップロードして、このサーバー上で起動・停止できます。Webアプリや静的サイトはURLで開けて、選べば公開もできます。<br>
    使えるのはBotオーナーだけです。Discord公式の認証画面でオーナー本人確認をしてから使えます（セッションは30分）。</p>
    <p><a class="btn" id="login" href="#">Discordでログイン（オーナーのみ）</a></p>
    <p id="msg"></p>
  </div>

  <div id="main" hidden>
    <div class="card">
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
      <label for="file">コードファイル（単体コード256KB・静的ファイル1MB・Zip 2MBまで）</label>
      <input type="file" id="file" accept=".js,.mjs,.cjs,.ts,.mts,.cts,.tsx,.py,.html,.htm,.css,.json,.txt,.md,.xml,.svg,.csv,.zip">
      <p class="muted">Zipは展開して入口（package.jsonのmain / index.js / server.js / main.py / app.py / index.html等）を自動検出します。Zip内は200ファイル・展開後5MBまで。実行ファイル（.exe等）や .env を含むZipはアップロードできません。</p>
      <p class="muted">またはコードを貼り付け:</p>
      <label for="pasteName">ファイル名</label>
      <input type="text" id="pasteName" placeholder="例: my-bot.js / app.ts / main.py / page.html / data.json" autocomplete="off">
      <label for="pasteCode">コード（JS/TSはrequire('discord.js')等のライブラリ可。Pythonは標準ライブラリのみ。Zipはファイル選択から）</label>
      <textarea id="pasteCode" placeholder="console.log('hello');"></textarea>
      <p><button id="upload">アップロード</button></p>
      <p id="msg2"></p>
    </div>

    <div class="card">
      <div class="row"><h2 class="grow" style="margin:0">スクリプト一覧</h2>
      <button class="sub" id="reload">更新</button></div>
      <p class="muted" id="limits"></p>
      <div id="list"></div>
      <h2 style="margin-top:16px">ログ <span class="muted" id="logTitle"></span></h2>
      <pre class="logs" id="logs">スクリプトを選ぶとログが表示されます。</pre>
    </div>
  </div>
</div>
<script>
(function () {
  var CLIENT_ID = ${JSON.stringify(clientId)};
  var msg = document.getElementById('msg');
  var msg2 = document.getElementById('msg2');
  var selectedId = null;
  var scriptsData = null;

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
    setInterval(loadStatus, 30000);
    setInterval(loadScripts, 5000);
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
    document.getElementById('limits').textContent =
      '保存 ' + scriptsData.scripts.length + '/' + limits.maxScripts + '件 ／ 起動中 '
      + scriptsData.runningCount + '/' + limits.maxRunning + '件 ／ 自動停止まで最大'
      + limits.maxRuntimeMinutes + '分 ／ メモリ上限' + limits.memoryMb + 'MB'
      + (limits.permissionModel ? ' ／ 権限モデル有効' : ' ／ ⚠️このNodeでは権限モデルが使えません')
      + (limits.pythonAvailable
        ? ' ／ Python ' + limits.pythonVersion + ' 利用可'
        : ' ／ ⚠️この環境ではPython（python3）が見つかりません');
    var list = document.getElementById('list');
    if (!scriptsData.scripts.length) {
      list.innerHTML = '<p class="muted">まだファイルがありません。上のフォームからアップロードしてください。</p>';
      return;
    }
    list.innerHTML = scriptsData.scripts.map(function (s) {
      var badge = s.running
        ? '<span class="badge on">起動中</span>'
        : '<span class="badge">停止中</span>';
      var typeLabel = s.typeLabel || s.type;
      var publicBadge = s.public
        ? ' <span class="badge" style="background:#b25e09">🌐 公開中</span>'
        : ' <span class="badge">非公開</span>';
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
        + ' <span class="badge">' + esc(typeLabel) + '</span>' + publicBadge
        + '<div class="type">' + esc(sub) + '</div>' + urls + '</div>'
        + (s.running
          ? '<button class="danger" data-stop="' + esc(s.id) + '">停止</button>'
          : '<button class="start" data-run="' + esc(s.id) + '">起動</button>')
        + (s.running && s.appUrl
          ? '<a class="btn sub" href="' + esc(s.appUrl) + '" target="_blank" rel="noopener">Webで開く</a>'
          : '')
        + (s.public
          ? '<button class="sub" data-unpublish="' + esc(s.id) + '">公開を止める</button>'
          : '<button class="sub" data-publish="' + esc(s.id) + '">公開する</button>')
        + '<button class="sub" data-log="' + esc(s.id) + '">ログ</button>'
        + (s.running ? '' : '<button class="danger" data-del="' + esc(s.id) + '">削除</button>')
        + '</div>';
    }).join('');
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
    list.querySelectorAll('[data-log]').forEach(function (btn) {
      btn.onclick = function () { selectedId = btn.getAttribute('data-log'); renderLogs(); };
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
    document.getElementById('logTitle').textContent = '（' + target.name + '）';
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
      renderScripts();
      show(msg2, r.data.message || '完了しました', true);
    }).catch(function () { show(msg2, '通信エラー', false); });
  }

  // ---- アップロード ----
  document.getElementById('upload').onclick = function () {
    var fileInput = document.getElementById('file');
    var file = fileInput.files && fileInput.files[0];
    var btn = document.getElementById('upload');
    function send(name, content, contentBase64) {
      btn.disabled = true;
      api('/api/admin/scripts/upload', {
        method: 'POST',
        body: JSON.stringify({ name: name, content: content, contentBase64: contentBase64 }),
      }).then(function (r) {
        btn.disabled = false;
        if (!r.data.ok) { show(msg2, r.data.error || 'アップロードできませんでした', false); return; }
        scriptsData = r.data;
        if (r.data.script) selectedId = r.data.script.id;
        renderScripts();
        fileInput.value = '';
        document.getElementById('pasteCode').value = '';
        show(msg2, '✅ アップロードしました。「起動」ボタンで実行できます。Webアプリ/HTMLは起動後に「Webで開く」から開けます（公開は既定OFF）。', true);
      }).catch(function () { btn.disabled = false; show(msg2, '通信エラー', false); });
    }
    if (file) {
      var isZip = /\\.zip$/i.test(file.name);
      if (!/\\.(js|mjs|cjs|ts|mts|cts|tsx|py|html?|css|json|txt|md|xml|svg|csv|zip)$/i.test(file.name)) {
        show(msg2, '対応形式は JS/TS/Python/HTML/CSS/JSON等の静的ファイル/Zip です', false); return;
      }
      var limit = isZip ? 2 * 1024 * 1024
        : (/\\.(html?|css|json|txt|md|xml|svg|csv)$/i.test(file.name) ? 1024 * 1024 : 256 * 1024);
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
          send(file.name, null, btoa(binary));
        }).catch(function () { show(msg2, 'ファイルを読めませんでした', false); });
      } else {
        file.text().then(function (text) { send(file.name, text); })
          .catch(function () { show(msg2, 'ファイルを読めませんでした', false); });
      }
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
