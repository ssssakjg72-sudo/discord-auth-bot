'use strict';

const http = require('http');
const { issueCode, accountAgeDays } = require('./auth-code');
const { getSettings, isOwnerId } = require('./settings');
const { handleAdminRoute, handleAdminUpgrade } = require('./admin');

/**
 * Render無料枠のWebサービスとしてポートを開く簡易HTTPサーバー。
 * - GET  /          : UptimeRobot監視用のヘルスチェック
 * - GET  /auth      : Web認証ページ（Discord公式OAuth → 認証コード表示）
 * - POST /api/issue : アクセストークンをサーバー側で検証して認証コードを発行
 * - GET  /admin ほか: オーナー専用管理ページ（サイトから /計 の追加稼働。src/admin.js）
 * - GET  /runner/app/<id>/ : 起動中Webアプリ/HTML（オーナーのみ）
 * - GET  /app/<id>/        : 公開ONにしたWebアプリ/HTMLの公開URL（認証なし）
 *
 * コード発行をサーバー側で行うので、AUTH_SECRET をWebページに埋め込む必要はない。
 * 別の静的Web認証ページから使う場合は、そのページから POST /api/issue に
 * { "access_token": "..." } を送れば同じコードが返る（CORS許可済み）。
 */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(body);
}

function authPageHtml() {
  const clientId = process.env.CLIENT_ID || '';
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Discordアカウント認証</title>
<style>
  body { font-family: system-ui, sans-serif; background:#1e1f22; color:#f2f3f5;
         display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; padding:16px; box-sizing:border-box; }
  .card { background:#2b2d31; border-radius:16px; padding:28px; max-width:440px; width:100%; text-align:center; }
  button, a.btn { display:inline-block; background:#5865f2; color:#fff; border:0; border-radius:10px;
         padding:14px 22px; font-size:16px; font-weight:700; cursor:pointer; text-decoration:none; }
  .code { background:#1e1f22; border-radius:10px; padding:14px; word-break:break-all;
          font-family:monospace; font-size:14px; margin:16px 0; user-select:all; }
  .muted { color:#b5bac1; font-size:13px; line-height:1.7; }
  img.avatar { width:72px; height:72px; border-radius:50%; }
</style>
</head>
<body>
<div class="card" id="app">
  <h1>Discordアカウント認証</h1>
  <p class="muted">Discord公式の認証画面で本人確認をすると、認証コードが表示されます。<br>
  そのコードをDiscordサーバーの認証パネルに入力してください（有効期限10分）。</p>
  <p><a class="btn" id="login" href="#">Discordで認証する</a></p>
</div>
<script>
(function () {
  var CLIENT_ID = ${JSON.stringify(clientId)};
  var redirect = location.origin + location.pathname;
  var login = document.getElementById('login');
  if (!CLIENT_ID) {
    document.getElementById('app').innerHTML = '<h1>設定が未完了です</h1><p class="muted">管理者へ: Renderの環境変数 CLIENT_ID を設定してください。</p>';
    return;
  }
  login.href = 'https://discord.com/oauth2/authorize?client_id=' + encodeURIComponent(CLIENT_ID)
    + '&response_type=token&scope=identify&redirect_uri=' + encodeURIComponent(redirect);

  var params = new URLSearchParams(location.hash.slice(1));
  var token = params.get('access_token');
  if (!token) return;
  // 管理ページ（/admin）とコードランナー（/runner）からのログインは、
  // 登録済みの /auth を経由してそれぞれのページへ戻す
  var oauthState = params.get('state') || '';
  if (oauthState.indexOf('runner.') === 0) {
    location.replace('/runner#access_token=' + encodeURIComponent(token)
      + '&state=' + encodeURIComponent(oauthState));
    return;
  }
  if (oauthState.indexOf('admin.') === 0) {
    location.replace('/admin#access_token=' + encodeURIComponent(token)
      + '&state=' + encodeURIComponent(oauthState));
    return;
  }
  history.replaceState(null, '', location.pathname); // トークンをURLから消す

  var app = document.getElementById('app');
  app.innerHTML = '<h1>確認中…</h1>';
  fetch('/api/issue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ access_token: token })
  }).then(function (r) { return r.json(); }).then(function (data) {
    if (!data.ok) {
      app.innerHTML = '<h1>認証できませんでした</h1><p class="muted">' + (data.error || '不明なエラー') + '</p>';
      return;
    }
    var avatar = data.avatar
      ? '<img class="avatar" src="https://cdn.discordapp.com/avatars/' + data.id + '/' + data.avatar + '.png" alt="">'
      : '';
    app.innerHTML = avatar
      + '<h1>' + data.username + ' さん、本人確認OK</h1>'
      + '<p class="muted">下の認証コードをコピーして、Discordの認証パネルの「認証コードを入力」から貼り付けてください。</p>'
      + '<div class="code" id="code">' + data.code + '</div>'
      + '<button id="copy">コードをコピー</button>'
      + '<p class="muted">有効期限は10分です。コードは他の人に教えないでください。</p>';
    document.getElementById('copy').onclick = function () {
      navigator.clipboard.writeText(data.code).then(function () {
        document.getElementById('copy').textContent = 'コピーしました！';
      });
    };
  }).catch(function () {
    app.innerHTML = '<h1>通信エラー</h1><p class="muted">時間をおいてもう一度お試しください。</p>';
  });
})();
</script>
</body>
</html>`;
}

async function handleIssue(req, res, onError) {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 10000) req.destroy();
  });
  req.on('end', async () => {
    try {
      let parsed;
      try {
        parsed = JSON.parse(body || '{}');
      } catch {
        return sendJson(res, 400, { ok: false, error: 'リクエスト形式が正しくありません' });
      }
      const { access_token: accessToken } = parsed;
      if (!accessToken) return sendJson(res, 400, { ok: false, error: 'アクセストークンがありません' });

      // Discord公式APIでトークンの持ち主を確認する
      const meRes = await fetch('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!meRes.ok) {
        // トークン自体は記録せず、Discord APIのステータスとエラー本文だけを残す。
        const detail = await meRes.text().catch(() => '');
        console.warn(`Discord /users/@me 確認失敗: status=${meRes.status} body=${detail.slice(0, 500)}`);
        return sendJson(res, 401, { ok: false, error: 'Discord認証の確認に失敗しました' });
      }
      const me = await meRes.json();

      // サブ垢対策: アカウント作成日チェック（Bot側でも再チェックする）
      const guildId = process.env.GUILD_ID || '';
      const minDays = getSettings(guildId).minAccountAgeDays;
      const ageDays = accountAgeDays(me.id);
      // オーナーはサブ垢チェック（アカウント作成日）の対象外。
      if (!isOwnerId(me.id) && ageDays < minDays) {
        return sendJson(res, 403, {
          ok: false,
          error: `アカウント作成から${minDays}日以上たってから認証してください（現在${ageDays}日目）`,
        });
      }

      const code = issueCode(me.id, process.env.AUTH_SECRET);
      return sendJson(res, 200, {
        ok: true,
        code,
        id: me.id,
        username: me.global_name || me.username,
        avatar: me.avatar || null,
      });
    } catch (err) {
      let errorId = null;
      if (onError) {
        errorId = await onError('/api/issue（認証コード発行）', err).catch((reportErr) => {
          console.error('/api/issueエラーの報告に失敗:', reportErr);
          console.error('/api/issue エラー:', err);
          return null;
        });
      } else {
        console.error('/api/issue エラー:', err);
      }
      return sendJson(res, 500, {
        ok: false,
        error: `サーバーエラーが発生しました${errorId ? `（エラーID: ${errorId}）` : ''}`,
        ...(errorId ? { errorId } : {}),
      });
    }
  });
}

function startHttpServer({ onError, client, sendLog } = {}) {
  const port = Number(process.env.PORT || 3000);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    // 管理ページとコードランナー専用ページ（/runner・オーナー専用）。
    // CORSは付けない（同一オリジンのみ）。
    if (url.pathname === '/admin' || url.pathname === '/runner'
      || url.pathname.startsWith('/runner/app/')
      || url.pathname.startsWith('/app/')
      || url.pathname.startsWith('/api/admin/')) {
      const handled = await handleAdminRoute(req, res, url, { client, sendLog, onError });
      if (handled) return undefined;
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }
    if (req.method === 'OPTIONS') return sendJson(res, 204, {});
    if (url.pathname === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('OK - discord-auth-bot is running');
    }
    if (url.pathname === '/auth' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(authPageHtml());
    }
    if (url.pathname === '/api/issue' && req.method === 'POST') {
      return handleIssue(req, res, onError);
    }
    return sendJson(res, 404, { ok: false, error: 'not found' });
  });
  server.on('upgrade', (req, socket, head) => {
    handleAdminUpgrade(req, socket, head);
  });
  server.on('error', (err) => {
    if (onError) {
      Promise.resolve(onError('HTTPサーバー', err)).catch((reportErr) =>
        console.error('HTTPサーバーエラーの報告に失敗:', reportErr),
      );
    } else {
      console.error('HTTPサーバーエラー:', err);
    }
  });
  server.listen(port, () => console.log(`HTTPサーバー起動: port ${port}`));
  return server;
}

module.exports = { startHttpServer };
