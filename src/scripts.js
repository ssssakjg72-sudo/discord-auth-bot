'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

/**
 * オーナー専用: アップロードしたJavaScriptファイル（.js）の起動・停止。
 * 専用ページ /runner からだけ使う想定（API側でオーナー判定を必須にする）。
 *
 * 安全対策:
 * - .js のみ・サイズ上限・保存件数上限・同時実行数上限
 * - 別プロセスで起動し、環境変数は最小限だけ渡す
 *   （BOT_TOKEN / AUTH_SECRET 等の秘密情報は一切渡さない）
 * - 作業フォルダをスクリプトごとに分離（data/scripts/work/<id>/）
 * - Nodeの権限モデル（--permission）が使えるバージョンでは、
 *   ファイル読み書きを作業フォルダ等に制限し、子プロセス起動も禁止する
 * - 危険な操作（ファイル削除・子プロセス・環境変数参照等）は
 *   アップロード時に簡易チェックでブロックする（完全ではないため警告も表示）
 * - 自動停止: 実行時間上限（既定60分）・メモリ上限（128MB）・
 *   ログは直近分だけ保持し、出力が多すぎる場合は停止する
 *
 * 注意: ネットワーク通信までは制限できない。信頼できるコードだけ実行すること。
 * アップロードしたファイルは data/scripts/ に保存される（Render無料枠の
 * 再起動・再デプロイで消える場合がある）。
 */

const BASE_DIR = process.env.SCRIPTS_DIR
  || path.join(__dirname, '..', 'data', 'scripts');
const FILES_DIR = path.join(BASE_DIR, 'files');
const WORK_DIR = path.join(BASE_DIR, 'work');
const META_FILE = path.join(BASE_DIR, 'meta.json');
const APP_NODE_MODULES = path.join(__dirname, '..', 'node_modules');

const MAX_SCRIPT_BYTES = 256 * 1024; // 256KB
const MAX_SCRIPTS = 20;
const MAX_RUNNING = 3;
const MAX_RUNTIME_MS = Math.max(1, Number(process.env.SCRIPT_MAX_RUNTIME_MINUTES) || 60) * 60 * 1000;
const MEMORY_MB = 128;
const MAX_LOG_LINES = 300;
const MAX_LOG_CHARS = 64 * 1024;
const MAX_OUTPUT_BYTES = 5 * 1024 * 1024; // 出力しすぎたら停止

/** アップロード時にブロックする危険パターン（簡易チェック） */
const DANGEROUS_PATTERNS = [
  { re: /child_process/, label: '子プロセス実行（child_process）' },
  { re: /worker_threads/, label: 'ワーカースレッド（worker_threads）' },
  { re: /\bcluster\b/, label: 'クラスタ（cluster）' },
  { re: /require\s*\(\s*['"](?:node:)?vm['"]\s*\)/, label: 'vmモジュール' },
  { re: /\.(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\s*\(/, label: 'ファイル削除（fs.rm / unlink 等）' },
  { re: /process\.env\b/, label: '環境変数の参照（process.env）※秘密情報は渡していません' },
  { re: /process\.kill\s*\(/, label: 'プロセス操作（process.kill）' },
  { re: /\beval\s*\(/, label: 'eval' },
  { re: /new\s+Function\s*\(/, label: 'Functionコンストラクタ' },
];

function scanDangerous(content) {
  const hits = [];
  for (const { re, label } of DANGEROUS_PATTERNS) {
    if (re.test(content)) hits.push(label);
  }
  return hits;
}

function ensureDirs() {
  fs.mkdirSync(FILES_DIR, { recursive: true });
  fs.mkdirSync(WORK_DIR, { recursive: true });
}

function loadMeta() {
  try {
    const saved = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
    if (saved && Array.isArray(saved.scripts)) return saved.scripts;
  } catch { /* なければ空 */ }
  return [];
}

function saveMeta(scripts) {
  ensureDirs();
  fs.writeFileSync(META_FILE, JSON.stringify({ scripts }, null, 2));
}

let scripts = loadMeta(); // [{id, name, size, uploadedAt}]
const running = new Map(); // id -> {child, startedAt, logs:[], logChars, outputBytes, timer, stopReason}

function scriptPath(id) {
  return path.join(FILES_DIR, `${id}.js`);
}

function workPath(id) {
  return path.join(WORK_DIR, id);
}

function findScript(id) {
  return scripts.find((s) => s.id === String(id)) || null;
}

function permissionFlag() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major >= 24 || (major === 23 && minor >= 5)) return '--permission';
  if (major >= 20) return '--experimental-permission';
  return null; // 古いNodeでは権限モデルが使えない
}

function pushLog(entry, text) {
  for (const line of String(text).split(/\r?\n/)) {
    if (!line && entry.logs.length && entry.logs[entry.logs.length - 1] === '') continue;
    entry.logs.push(line.slice(0, 1000));
    entry.logChars += Math.min(line.length, 1000) + 1;
  }
  while (entry.logs.length > MAX_LOG_LINES || entry.logChars > MAX_LOG_CHARS) {
    const removed = entry.logs.shift();
    entry.logChars -= (removed ? removed.length : 0) + 1;
  }
}

function publicScript(script) {
  const run = running.get(script.id);
  return {
    id: script.id,
    name: script.name,
    size: script.size,
    uploadedAt: script.uploadedAt,
    running: Boolean(run),
    startedAt: run ? new Date(run.startedAt).toISOString() : null,
    // 実行中でなくても直近ログを見られるよう、最後の実行ログを保持する
    logs: (run ? run.logs : (script.lastLogs || [])).slice(-MAX_LOG_LINES),
    lastExit: script.lastExit || null,
  };
}

function listScripts() {
  return {
    scripts: scripts.map(publicScript),
    runningCount: running.size,
    limits: {
      maxScriptBytes: MAX_SCRIPT_BYTES,
      maxScripts: MAX_SCRIPTS,
      maxRunning: MAX_RUNNING,
      maxRuntimeMinutes: Math.round(MAX_RUNTIME_MS / 60000),
      memoryMb: MEMORY_MB,
      permissionModel: Boolean(permissionFlag()),
      nodeVersion: process.versions.node,
    },
  };
}

/**
 * アップロードを受け付ける。成功したら {ok:true, script}、
 * 失敗したら {ok:false, error} を返す。
 */
function uploadScript(name, content) {
  const fileName = String(name || '').trim();
  if (!/\.js$/i.test(fileName) || fileName.length > 100 || /[/\\]/.test(fileName)) {
    return { ok: false, error: 'JavaScriptファイル（.js）だけアップロードできます' };
  }
  const body = String(content ?? '');
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes === 0) return { ok: false, error: 'ファイルが空です' };
  if (bytes > MAX_SCRIPT_BYTES) {
    return { ok: false, error: `ファイルが大きすぎます（上限 ${Math.round(MAX_SCRIPT_BYTES / 1024)}KB）` };
  }
  // 構文チェック（実行はしない）
  try {
    // eslint-disable-next-line no-new-func
    new Function(body);
  } catch (err) {
    return { ok: false, error: `JavaScriptの構文エラーがあります: ${err.message}` };
  }
  const dangerous = scanDangerous(body);
  if (dangerous.length > 0) {
    return {
      ok: false,
      error: `危険な操作が含まれているためアップロードできません: ${dangerous.join('、')}`,
      dangerous,
    };
  }
  if (scripts.length >= MAX_SCRIPTS) {
    return { ok: false, error: `保存できるのは${MAX_SCRIPTS}件までです。不要なファイルを削除してください` };
  }
  ensureDirs();
  const id = crypto.randomBytes(8).toString('hex');
  fs.writeFileSync(scriptPath(id), body, 'utf8');
  fs.mkdirSync(workPath(id), { recursive: true });
  const script = {
    id,
    name: fileName,
    size: bytes,
    uploadedAt: new Date().toISOString(),
    lastLogs: [],
    lastExit: null,
  };
  scripts.push(script);
  try {
    saveMeta(scripts);
  } catch (err) {
    console.warn('スクリプト一覧の保存に失敗しました:', err.message);
  }
  return { ok: true, script: publicScript(script) };
}

function runScript(id) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  if (running.has(script.id)) return { ok: false, error: 'すでに起動中です' };
  if (running.size >= MAX_RUNNING) {
    return { ok: false, error: `同時に起動できるのは${MAX_RUNNING}件までです` };
  }
  ensureDirs();
  const cwd = workPath(script.id);
  fs.mkdirSync(cwd, { recursive: true });

  const args = [`--max-old-space-size=${MEMORY_MB}`];
  const flag = permissionFlag();
  if (flag) {
    args.push(
      flag,
      `--allow-fs-read=${cwd}`,
      `--allow-fs-read=${scriptPath(script.id)}`,
      `--allow-fs-write=${cwd}`,
    );
    // discord.js等のライブラリを使えるよう、アプリのnode_modulesだけ読み取り許可
    if (fs.existsSync(APP_NODE_MODULES)) {
      args.push(`--allow-fs-read=${APP_NODE_MODULES}`);
    }
  }
  args.push(scriptPath(script.id));

  // 環境変数は最小限だけ。BOT_TOKEN等の秘密情報は渡さない。
  const env = {
    NODE_ENV: 'production',
    TZ: process.env.TZ || 'Asia/Tokyo',
    LANG: 'C.UTF-8',
    HOME: cwd,
    // discord.js等を解決できるよう、アプリのnode_modulesを参照先に入れる
    NODE_PATH: APP_NODE_MODULES,
  };

  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });
  } catch (err) {
    return { ok: false, error: `起動できませんでした: ${err.message}` };
  }

  const entry = {
    child,
    startedAt: Date.now(),
    logs: [],
    logChars: 0,
    outputBytes: 0,
    timer: null,
    stopReason: null,
  };
  running.set(script.id, entry);
  pushLog(entry, `[runner] 起動しました: ${script.name}（自動停止まで最大${Math.round(MAX_RUNTIME_MS / 60000)}分・メモリ上限${MEMORY_MB}MB${flag ? '・権限モデル有効' : '・⚠️このNodeでは権限モデルが使えません'}）`);

  const onData = (chunk) => {
    entry.outputBytes += chunk.length;
    pushLog(entry, chunk.toString('utf8'));
    if (entry.outputBytes > MAX_OUTPUT_BYTES && !entry.stopReason) {
      entry.stopReason = 'ログ出力が多すぎるため自動停止しました';
      pushLog(entry, `[runner] ${entry.stopReason}`);
      child.kill('SIGTERM');
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);

  entry.timer = setTimeout(() => {
    entry.stopReason = `実行時間の上限（${Math.round(MAX_RUNTIME_MS / 60000)}分）に達したため自動停止しました`;
    pushLog(entry, `[runner] ${entry.stopReason}`);
    child.kill('SIGTERM');
    // 終わらなければ強制終了
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 終了済み */ } }, 5000).unref();
  }, MAX_RUNTIME_MS);
  entry.timer.unref();

  child.on('error', (err) => {
    pushLog(entry, `[runner] 起動エラー: ${err.message}`);
  });
  child.on('exit', (code, signal) => {
    clearTimeout(entry.timer);
    running.delete(script.id);
    const reason = entry.stopReason
      || (signal ? `停止しました（${signal}）` : `終了しました（終了コード ${code}）`);
    pushLog(entry, `[runner] ${reason}`);
    script.lastLogs = entry.logs.slice(-MAX_LOG_LINES);
    script.lastExit = { at: new Date().toISOString(), code, signal, reason };
    try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
    console.log(`スクリプト終了: ${script.name} (${script.id}) ${reason}`);
  });

  console.log(`スクリプト起動: ${script.name} (${script.id}) pid=${child.pid}`);
  return { ok: true, script: publicScript(script) };
}

function stopScript(id) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  const entry = running.get(script.id);
  if (!entry) return { ok: false, error: '起動していません' };
  entry.stopReason = 'オーナーが停止しました';
  pushLog(entry, '[runner] 停止します…');
  entry.child.kill('SIGTERM');
  setTimeout(() => { try { entry.child.kill('SIGKILL'); } catch { /* 終了済み */ } }, 5000).unref();
  return { ok: true, message: `「${script.name}」を停止しています` };
}

function deleteScript(id) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  if (running.has(script.id)) {
    return { ok: false, error: '起動中です。先に停止してください' };
  }
  scripts = scripts.filter((s) => s.id !== script.id);
  try { fs.unlinkSync(scriptPath(script.id)); } catch { /* なければ無視 */ }
  try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
  return { ok: true, message: `「${script.name}」を削除しました` };
}

function getScriptLogs(id) {
  const script = findScript(id);
  if (!script) return null;
  return publicScript(script);
}

module.exports = {
  listScripts,
  uploadScript,
  runScript,
  stopScript,
  deleteScript,
  getScriptLogs,
  scanDangerous,
  MAX_SCRIPT_BYTES,
};
