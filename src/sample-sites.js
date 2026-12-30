'use strict';

/**
 * /runner の「サンプルサイト集」。
 * ワンタップで作成できる小さなサイトのテンプレート集。
 * すべて外部CDN・外部通信なしでそのまま動く（CSP sandbox内でも動作）。
 * 作成後は通常のプロジェクトと同じく編集・公開・置き換えができる。
 */

const SHARED_CSS = `
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Hiragino Sans",sans-serif;
background:linear-gradient(160deg,#0b1026,#172554 55%,#312e81);color:#f8fafc;min-height:100vh}
a{color:#7dd3fc}.wrap{max-width:880px;margin:0 auto;padding:28px 18px 48px}
.card{background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.16);
border-radius:20px;padding:22px;margin:16px 0;backdrop-filter:blur(8px)}
.btn{display:inline-block;background:linear-gradient(90deg,#38bdf8,#818cf8);color:#fff;border:0;
border-radius:999px;padding:10px 20px;font-weight:700;cursor:pointer;text-decoration:none}
input,textarea,select{width:100%;padding:10px 12px;border-radius:12px;border:1px solid rgba(255,255,255,.3);
background:rgba(0,0,0,.25);color:#fff;margin:6px 0 12px}
.muted{color:#cbd5e1}h1{font-size:34px;margin:8px 0}h2{margin-top:0}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px}
.tag{display:inline-block;background:rgba(125,211,252,.2);border-radius:999px;padding:2px 10px;margin:2px;font-size:13px}
`;

const SAMPLE_SITES = [
  {
    id: 'portfolio',
    label: '🎨 ポートフォリオ',
    description: '自己紹介・作品一覧・お問い合わせ風フォームの静的サイト。名前や作品を書き換えてそのまま公開できます。',
    projectName: 'サンプル: ポートフォリオ',
    files: [
      {
        name: 'index.html',
        content: `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ポートフォリオ</title><link rel="stylesheet" href="style.css"></head>
<body><div class="wrap">
<p class="muted">✦ PORTFOLIO</p>
<h1>こんにちは、<span id="name">あなたの名前</span>です</h1>
<p class="muted">ここに自己紹介を書いてください。コード編集で自由に書き換えられます。</p>
<p><span class="tag">HTML</span><span class="tag">CSS</span><span class="tag">JavaScript</span><span class="tag">Discord Bot</span></p>
<h2>作品</h2>
<div class="grid" id="works"></div>
<div class="card"><h2>お問い合わせ</h2>
<label>お名前<input id="cname" placeholder="名前"></label>
<label>メッセージ<textarea id="cmsg" rows="4" placeholder="メッセージ"></textarea></label>
<button class="btn" id="send">送信する（デモ）</button>
<p class="muted" id="result"></p></div>
<p class="muted">© <span id="year"></span> Portfolio</p>
</div><script src="main.js"></script></body></html>
`,
      },
      { name: 'style.css', content: SHARED_CSS },
      {
        name: 'main.js',
        content: `const works = [
  { title: '作品1', text: 'ここに作品の説明を書きます。' },
  { title: '作品2', text: 'リンクや画像も追加できます。' },
  { title: '作品3', text: 'コード編集で増やせます。' },
];
document.getElementById('works').innerHTML = works.map((w) =>
  '<div class="card"><h2>' + w.title + '</h2><p class="muted">' + w.text + '</p></div>').join('');
document.getElementById('year').textContent = new Date().getFullYear();
document.getElementById('send').onclick = () => {
  const name = document.getElementById('cname').value.trim();
  document.getElementById('result').textContent = name
    ? name + 'さん、ありがとうございます！（これはデモで、実際には送信されません）'
    : 'お名前を入れてください。';
};
`,
      },
    ],
  },
  {
    id: 'game',
    label: '🎮 ブロック崩しゲーム',
    description: 'Canvasで動くブロック崩し。スマホのタッチ・マウス・矢印キー対応。スコア表示付き。',
    projectName: 'サンプル: ブロック崩しゲーム',
    files: [
      {
        name: 'index.html',
        content: `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ブロック崩し</title><link rel="stylesheet" href="style.css"></head>
<body><div class="wrap">
<h1>🎮 ブロック崩し</h1>
<p class="muted">マウス / タッチ / 矢印キーでバーを動かして、ブロックを全部壊そう！</p>
<div class="card" style="text-align:center">
<p>スコア: <strong id="score">0</strong> ／ 残り: <strong id="left">0</strong></p>
<canvas id="game" width="640" height="440" style="max-width:100%;background:#0f172a;border-radius:14px;touch-action:none"></canvas>
<p><button class="btn" id="start">スタート</button></p>
<p class="muted" id="msg">スタートを押してね</p>
</div></div><script src="main.js"></script></body></html>
`,
      },
      { name: 'style.css', content: SHARED_CSS },
      {
        name: 'main.js',
        content: `const cv = document.getElementById('game');
const ctx = cv.getContext('2d');
const W = cv.width; const H = cv.height;
let paddle; let ball; let bricks; let score; let playing = false; let keys = {};
const COLORS = ['#f472b6', '#fb923c', '#facc15', '#4ade80', '#38bdf8', '#818cf8'];
function reset() {
  paddle = { x: W / 2 - 45, w: 90, h: 12, y: H - 26 };
  ball = { x: W / 2, y: H - 60, vx: 3.2, vy: -3.6, r: 8 };
  bricks = [];
  for (let row = 0; row < 6; row += 1) {
    for (let col = 0; col < 10; col += 1) {
      bricks.push({ x: 14 + col * 62, y: 40 + row * 26, w: 54, h: 18, alive: true, color: COLORS[row] });
    }
  }
  score = 0;
  updateHud();
}
function updateHud() {
  document.getElementById('score').textContent = score;
  document.getElementById('left').textContent = bricks.filter((b) => b.alive).length;
}
function draw() {
  ctx.clearRect(0, 0, W, H);
  for (const b of bricks) {
    if (!b.alive) continue;
    ctx.fillStyle = b.color;
    ctx.beginPath(); ctx.roundRect(b.x, b.y, b.w, b.h, 5); ctx.fill();
  }
  ctx.fillStyle = '#e2e8f0';
  ctx.beginPath(); ctx.roundRect(paddle.x, paddle.y, paddle.w, paddle.h, 6); ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.arc(ball.x, ball.y, ball.r, 0, Math.PI * 2); ctx.fill();
}
function step() {
  if (!playing) return;
  if (keys.ArrowLeft) paddle.x -= 6;
  if (keys.ArrowRight) paddle.x += 6;
  paddle.x = Math.max(0, Math.min(W - paddle.w, paddle.x));
  ball.x += ball.vx; ball.y += ball.vy;
  if (ball.x < ball.r || ball.x > W - ball.r) ball.vx *= -1;
  if (ball.y < ball.r) ball.vy *= -1;
  if (ball.y + ball.r >= paddle.y && ball.y < paddle.y + paddle.h
    && ball.x >= paddle.x && ball.x <= paddle.x + paddle.w && ball.vy > 0) {
    const hit = (ball.x - (paddle.x + paddle.w / 2)) / (paddle.w / 2);
    ball.vx = hit * 4.5; ball.vy = -Math.abs(ball.vy) * 1.02;
  }
  for (const b of bricks) {
    if (!b.alive) continue;
    if (ball.x > b.x && ball.x < b.x + b.w && ball.y > b.y && ball.y < b.y + b.h) {
      b.alive = false; ball.vy *= -1; score += 10; updateHud(); break;
    }
  }
  if (!bricks.some((b) => b.alive)) return end('🎉 クリア！スコア ' + score);
  if (ball.y > H + 20) return end('ゲームオーバー…スコア ' + score + '。もう一度挑戦してね');
  draw();
  requestAnimationFrame(step);
}
function end(text) {
  playing = false;
  document.getElementById('msg').textContent = text;
  draw();
}
function moveTo(clientX) {
  const rect = cv.getBoundingClientRect();
  paddle.x = ((clientX - rect.left) / rect.width) * W - paddle.w / 2;
}
cv.addEventListener('mousemove', (e) => moveTo(e.clientX));
cv.addEventListener('touchmove', (e) => { e.preventDefault(); moveTo(e.touches[0].clientX); }, { passive: false });
window.addEventListener('keydown', (e) => { keys[e.key] = true; });
window.addEventListener('keyup', (e) => { keys[e.key] = false; });
document.getElementById('start').onclick = () => {
  reset(); playing = true;
  document.getElementById('msg').textContent = 'がんばって！';
  requestAnimationFrame(step);
};
reset(); draw();
`,
      },
    ],
  },
  {
    id: 'tool',
    label: '🧰 便利ツール（SPA）',
    description: '計算機・文字数カウント・パスワード生成を切り替えるSPA風ツール集。ハッシュルーティングでページ遷移します。',
    projectName: 'サンプル: 便利ツール',
    files: [
      {
        name: 'index.html',
        content: `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>便利ツール</title><link rel="stylesheet" href="style.css"></head>
<body><div class="wrap">
<h1>🧰 便利ツール</h1>
<p>
<a class="btn" href="#calc">計算機</a>
<a class="btn" href="#count">文字数</a>
<a class="btn" href="#pass">パスワード生成</a>
</p>
<div id="app"></div>
</div><script src="main.js"></script></body></html>
`,
      },
      { name: 'style.css', content: SHARED_CSS },
      {
        name: 'main.js',
        content: `const app = document.getElementById('app');
function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
const pages = {
  calc() {
    app.innerHTML = '<div class="card"><h2>計算機</h2>'
      + '<label>金額（円）<input id="yen" type="number" value="1000"></label>'
      + '<label>人数<input id="people" type="number" value="3" min="1"></label>'
      + '<p>1人あたり: <strong id="per">-</strong> 円（税込10%: <strong id="tax">-</strong> 円）</p></div>';
    const update = () => {
      const yen = Number(document.getElementById('yen').value) || 0;
      const people = Math.max(1, Number(document.getElementById('people').value) || 1);
      document.getElementById('per').textContent = Math.ceil(yen / people).toLocaleString();
      document.getElementById('tax').textContent = Math.floor(yen * 1.1).toLocaleString();
    };
    app.querySelectorAll('input').forEach((el) => el.addEventListener('input', update));
    update();
  },
  count() {
    app.innerHTML = '<div class="card"><h2>文字数カウント</h2>'
      + '<textarea id="text" rows="6" placeholder="ここに文章を入れてね"></textarea>'
      + '<p>文字数: <strong id="chars">0</strong> ／ 行数: <strong id="lines">0</strong></p></div>';
    const text = document.getElementById('text');
    text.addEventListener('input', () => {
      document.getElementById('chars').textContent = [...text.value].length;
      document.getElementById('lines').textContent = text.value ? text.value.split('\\n').length : 0;
    });
  },
  pass() {
    app.innerHTML = '<div class="card"><h2>パスワード生成</h2>'
      + '<label>長さ<input id="len" type="number" value="16" min="8" max="64"></label>'
      + '<button class="btn" id="gen">生成する</button>'
      + '<p><code id="out" style="word-break:break-all"></code></p>'
      + '<p class="muted">ブラウザ内だけで生成します（送信されません）。</p></div>';
    document.getElementById('gen').onclick = () => {
      const len = Math.min(64, Math.max(8, Number(document.getElementById('len').value) || 16));
      const chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%';
      const buf = new Uint32Array(len);
      crypto.getRandomValues(buf);
      document.getElementById('out').textContent = [...buf].map((n) => chars[n % chars.length]).join('');
    };
  },
};
function render() {
  const key = (location.hash || '#calc').slice(1);
  (pages[key] || pages.calc)();
}
window.addEventListener('hashchange', render);
render();
`,
      },
    ],
  },
  {
    id: 'api-site',
    label: '🔌 API付きサイト（Node）',
    description: 'Nodeサーバー＋フロントエンドの構成。/api/time・/api/echo を相対パスで呼ぶので、公開URLでもそのまま動きます。',
    projectName: 'サンプル: API付きサイト',
    files: [
      {
        name: 'package.json',
        content: `${JSON.stringify({
          name: 'sample-api-site',
          version: '1.0.0',
          main: 'server.js',
          scripts: { start: 'node server.js' },
        }, null, 2)}\n`,
      },
      {
        name: 'server.js',
        content: `const http = require('http');
const fs = require('fs');
const path = require('path');

const port = Number(process.env.PORT) || 3000;
const publicDir = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/time') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ now: new Date().toISOString(), message: 'こんにちは！APIが動いています' }));
    return;
  }
  if (url.pathname === '/api/echo' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; if (body.length > 10000) req.destroy(); });
    req.on('end', () => {
      let text = '';
      try { text = String(JSON.parse(body || '{}').text || ''); } catch { text = ''; }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ echo: text, length: [...text].length }));
    });
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\\/+/, '');
  const filePath = path.join(publicDir, rel);
  if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('見つかりません');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});
server.listen(port, '127.0.0.1', () => console.log('起動しました: port ' + port));
`,
      },
      {
        name: 'public/index.html',
        content: `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>API付きサイト</title><link rel="stylesheet" href="style.css"></head>
<body><div class="wrap">
<h1>🔌 API付きサイト</h1>
<div class="card"><h2>サーバー時刻</h2><p id="time" class="muted">読み込み中…</p>
<button class="btn" id="reload">更新</button></div>
<div class="card"><h2>エコーAPI</h2>
<label>テキスト<input id="text" placeholder="何か入れてね"></label>
<button class="btn" id="send">送信</button>
<p class="muted" id="result"></p></div>
</div><script src="main.js"></script></body></html>
`,
      },
      { name: 'public/style.css', content: SHARED_CSS },
      {
        name: 'public/main.js',
        content: `async function loadTime() {
  const res = await fetch('api/time');
  const data = await res.json();
  document.getElementById('time').textContent = data.message + '（' + data.now + '）';
}
document.getElementById('reload').onclick = loadTime;
document.getElementById('send').onclick = async () => {
  const text = document.getElementById('text').value;
  const res = await fetch('api/echo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const data = await res.json();
  document.getElementById('result').textContent = '返ってきた: ' + data.echo + '（' + data.length + '文字）';
};
loadTime();
`,
      },
    ],
  },
  {
    id: 'react-vite',
    label: '⚛️ React + Vite（ビルド対応）',
    description: 'React+Vite構成のサンプル。依存インストール→npm run build→dist配信まで自動で進みます（初回は時間がかかります）。',
    projectName: 'サンプル: React + Vite',
    files: [
      {
        name: 'package.json',
        content: `${JSON.stringify({
          name: 'sample-react-vite',
          version: '1.0.0',
          private: true,
          type: 'module',
          scripts: { build: 'vite build', preview: 'vite preview' },
          dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1' },
          devDependencies: { vite: '^5.4.0', '@vitejs/plugin-react': '^4.3.0' },
        }, null, 2)}\n`,
      },
      {
        name: 'vite.config.js',
        content: `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  base: './',
});
`,
      },
      {
        name: 'index.html',
        content: `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>React + Vite サンプル</title></head>
<body><div id="root"></div>
<script type="module" src="/src/main.jsx"></script>
</body></html>
`,
      },
      {
        name: 'src/main.jsx',
        content: `import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

function App() {
  const [count, setCount] = useState(0);
  return (
    <div className="wrap">
      <h1>⚛️ React + Vite</h1>
      <div className="card">
        <p>ビルド済み静的サイトとして配信されています。</p>
        <p>カウント: <strong>{count}</strong></p>
        <button className="btn" onClick={() => setCount(count + 1)}>+1</button>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
`,
      },
      { name: 'src/style.css', content: SHARED_CSS },
    ],
  },
];

function sampleSiteList() {
  return SAMPLE_SITES.map(({ id, label, description }) => ({ id, label, description }));
}

function findSampleSite(id) {
  return SAMPLE_SITES.find((s) => s.id === id) || null;
}

module.exports = { SAMPLE_SITES, sampleSiteList, findSampleSite };
