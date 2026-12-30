'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

/**
 * オーナー専用: アップロードしたコードファイルの起動・停止。
 * 対応形式: JavaScript (.js) / Python (.py) / 静的HTML (.html, .htm)
 * 専用ページ /runner からだけ使う想定（API側でオーナー判定を必須にする）。
 *
 * Webアプリ:
 * - 起動時に空きポートを割り当て、環境変数 PORT / HOST=127.0.0.1 と
 *   コマンドライン引数（JS: process.argv[2]、Python: sys.argv[1]）で渡す
 * - コードがそのポートでWebサーバーを起動すれば、オーナーは
 *   /runner/app/<id>/ から開ける（リバースプロキシ）
 * - オーナーが「公開」をONにした場合だけ、認証なしの公開URL
 *   /app/<id>/ でも誰でも見られる（既定は非公開）。
 *   公開をONにすると未起動なら自動で起動する
 * - 静的HTMLは起動するとそのままWebページとして表示される
 *
 * 安全対策:
 * - 対応拡張子のみ・サイズ上限・保存件数上限・同時実行数上限
 * - 別プロセスで起動し、環境変数は最小限だけ渡す
 *   （BOT_TOKEN / AUTH_SECRET 等の秘密情報は一切渡さない）
 * - 作業フォルダをスクリプトごとに分離（data/scripts/work/<id>/）
 * - JS: Nodeの権限モデル（--permission）が使えるバージョンでは、
 *   ファイル読み書きを作業フォルダ等に制限し、子プロセス起動も禁止する
 * - Python: -I（隔離モード）で起動し、リソース上限（メモリ・CPU・
 *   ファイルサイズ・同時オープン数）をかける
 * - 危険な操作（ファイル削除・子プロセス・環境変数参照等）は
 *   アップロード時に簡易チェックでブロックする（完全ではないため警告も表示）。
 *   ただしWebアプリ用に PORT / HOST の参照だけは許可する
 * - プロキシでは管理セッションCookie等をアプリへ渡さず、HTML応答には
 *   CSP sandbox を付けて、公開ページから管理APIを操作できないようにする
 * - 公開URLにはIPごとのレート制限とリクエストサイズ上限をかける
 * - 自動停止: 実行時間上限（既定60分）・メモリ上限・
 *   ログは直近分だけ保持し、出力が多すぎる場合は停止する
 *
 * 注意: ネットワーク通信までは制限できない。信頼できるコードだけ実行すること。
 * 公開ONにしたWebアプリは誰でもアクセスできるので、個人情報や
 * 管理機能を含むものは公開しないこと。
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
const PYTHON_MEMORY_MB = 512; // Pythonは仮想メモリを多く使うため緩め
const MAX_LOG_LINES = 300;
const MAX_LOG_CHARS = 64 * 1024;
const MAX_OUTPUT_BYTES = 5 * 1024 * 1024; // 出力しすぎたら停止
const MAX_PROXY_BODY_BYTES = 5 * 1024 * 1024;
const PUBLIC_RATE_LIMIT = 120; // 公開URL: 1分あたりIPごと

const TYPES = {
  '.js': { type: 'javascript', label: 'JavaScript' },
  '.py': { type: 'python', label: 'Python' },
  '.html': { type: 'html', label: 'HTML' },
  '.htm': { type: 'html', label: 'HTML' },
};

function typeOfName(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return TYPES[ext] ? { ext, ...TYPES[ext] } : null;
}

/** アップロード時にブロックする危険パターン（簡易チェック） */
const DANGEROUS_PATTERNS_JS = [
  { re: /child_process/, label: '子プロセス実行（child_process）' },
  { re: /worker_threads/, label: 'ワーカースレッド（worker_threads）' },
  { re: /\bcluster\b/, label: 'クラスタ（cluster）' },
  { re: /require\s*\(\s*['"](?:node:)?vm['"]\s*\)/, label: 'vmモジュール' },
  { re: /\.(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\s*\(/, label: 'ファイル削除（fs.rm / unlink 等）' },
  { re: /process\.env\b/, label: '環境変数の参照（process.env）※PORT / HOST のみ許可。秘密情報は渡していません' },
  { re: /process\.kill\s*\(/, label: 'プロセス操作（process.kill）' },
  { re: /\beval\s*\(/, label: 'eval' },
  { re: /new\s+Function\s*\(/, label: 'Functionコンストラクタ' },
];

const DANGEROUS_PATTERNS_PY = [
  { re: /\bsubprocess\b/, label: '子プロセス実行（subprocess）' },
  { re: /\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*)\s*\(/, label: '子プロセス実行（os.system 等）' },
  { re: /\bpty\b/, label: 'ptyモジュール' },
  { re: /\bctypes\b/, label: 'ctypesモジュール' },
  { re: /\bmultiprocessing\b/, label: 'multiprocessingモジュール' },
  { re: /\bos\s*\.\s*(?:remove|unlink|rmdir|removedirs|rename|renames|replace)\s*\(/, label: 'ファイル削除・移動（os.remove 等）' },
  { re: /\bshutil\s*\.\s*(?:rmtree|move)\s*\(/, label: 'ファイル削除・移動（shutil.rmtree 等）' },
  { re: /\.\s*(?:unlink|rmdir)\s*\(/, label: 'ファイル削除（pathlib の unlink / rmdir 等）' },
  { re: /\bos\s*\.\s*(?:environ|getenv)\b/, label: '環境変数の参照（os.environ / os.getenv）※PORT / HOST のみ許可。秘密情報は渡していません' },
  { re: /\benviron\s*(?:\.|\[)/, label: '環境変数の参照（environ）※PORT / HOST のみ許可' },
  { re: /\bos\s*\.\s*kill\s*\(/, label: 'プロセス操作（os.kill）' },
  { re: /\b(?:eval|exec|compile)\s*\(/, label: 'eval / exec / compile' },
  { re: /__import__\s*\(/, label: '__import__' },
  { re: /\bimportlib\b/, label: 'importlibモジュール' },
];

/** PORT / HOST の参照だけはWebアプリ用に許可するので、チェック前に取り除く */
function sanitizeForScan(content, type) {
  let body = String(content);
  if (type === 'javascript') {
    body = body
      .replace(/process\.env\s*\.\s*(?:PORT|HOST)\b/g, '0')
      .replace(/process\.env\s*\[\s*['"](?:PORT|HOST)['"]\s*\]/g, '0')
      // const { PORT, HOST } = process.env の形（PORT/HOSTだけのとき）
      .replace(/\{\s*(?:PORT|HOST)(?:\s*:\s*[A-Za-z_$][\w$]*)?(?:\s*=\s*[^,}]+)?(?:\s*,\s*(?:PORT|HOST)(?:\s*:\s*[A-Za-z_$][\w$]*)?(?:\s*=\s*[^,}]+)?)*\s*\}\s*=\s*process\.env\b/g, '0');
  } else if (type === 'python') {
    body = body
      .replace(/\bos\s*\.\s*(?:environ\s*\.\s*get|getenv)\s*\(\s*['"](?:PORT|HOST)['"]\s*(?:,[^)]*)?\)/g, '0')
      .replace(/\bos\s*\.\s*environ\s*\[\s*['"](?:PORT|HOST)['"]\s*\]/g, '0')
      .replace(/\benviron\s*\.\s*get\s*\(\s*['"](?:PORT|HOST)['"]\s*(?:,[^)]*)?\)/g, '0')
      .replace(/\benviron\s*\[\s*['"](?:PORT|HOST)['"]\s*\]/g, '0')
      .replace(/\bgetenv\s*\(\s*['"](?:PORT|HOST)['"]\s*(?:,[^)]*)?\)/g, '0');
  }
  return body;
}

function scanDangerous(content, type = 'javascript') {
  if (type === 'html') return []; // ブラウザ側でCSP sandbox付き表示のみ
  const patterns = type === 'python' ? DANGEROUS_PATTERNS_PY : DANGEROUS_PATTERNS_JS;
  const body = sanitizeForScan(content, type);
  const hits = [];
  for (const { re, label } of patterns) {
    if (re.test(body)) hits.push(label);
  }
  return hits;
}

// ---------- Python の有無 ----------

let pythonInfoCache = null;
function pythonInfo() {
  if (pythonInfoCache) return pythonInfoCache;
  const candidates = process.env.PYTHON_BIN
    ? [process.env.PYTHON_BIN]
    : ['python3', 'python'];
  for (const bin of candidates) {
    try {
      const result = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
      const text = `${result.stdout || ''}${result.stderr || ''}`.trim();
      if (result.status === 0 && /Python\s+3\./.test(text)) {
        pythonInfoCache = { available: true, bin, version: text.replace(/^Python\s+/, '') };
        return pythonInfoCache;
      }
    } catch { /* 次の候補へ */ }
  }
  pythonInfoCache = { available: false, bin: null, version: null };
  return pythonInfoCache;
}

function checkPythonSyntax(body) {
  const py = pythonInfo();
  if (!py.available) return null; // 確認できない場合は起動時のエラー表示に任せる
  try {
    const result = spawnSync(
      py.bin,
      ['-I', '-c', "import sys; compile(sys.stdin.read(), '<upload>', 'exec')"],
      { input: body, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 },
    );
    if (result.status === 0) return null;
    const detail = String(result.stderr || '').trim().split('\n').slice(-3).join(' ');
    return `Pythonの構文エラーがあります: ${detail || '不明なエラー'}`;
  } catch {
    return null;
  }
}

// ---------- 保存 ----------

function ensureDirs() {
  fs.mkdirSync(FILES_DIR, { recursive: true });
  fs.mkdirSync(WORK_DIR, { recursive: true });
}

function loadMeta() {
  try {
    const saved = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
    if (saved && Array.isArray(saved.scripts)) {
      // 旧形式（typeなし）は .js として扱う。公開は既定OFF
      return saved.scripts.map((s) => ({
        type: s.type || 'javascript',
        ext: s.ext || '.js',
        public: Boolean(s.public),
        ...s,
        public: Boolean(s.public),
      }));
    }
  } catch { /* なければ空 */ }
  return [];
}

function saveMeta(scripts) {
  ensureDirs();
  fs.writeFileSync(META_FILE, JSON.stringify({ scripts }, null, 2));
}

let scripts = loadMeta(); // [{id, name, type, ext, size, uploadedAt, public, lastLogs, lastExit}]
const running = new Map(); // id -> {child|null, port, static, startedAt, logs, ...}
const publicHits = new Map(); // `${ip}:${id}` -> [timestamps]

function scriptPath(script) {
  return path.join(FILES_DIR, `${script.id}${script.ext || '.js'}`);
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
    type: script.type,
    size: script.size,
    uploadedAt: script.uploadedAt,
    running: Boolean(run),
    startedAt: run ? new Date(run.startedAt).toISOString() : null,
    // Webアプリとして開けるURL（オーナー用）。起動中のみ
    appUrl: run ? `/runner/app/${script.id}/` : null,
    port: run ? run.port : null,
    // 公開設定（既定OFF）。公開中かつ起動中なら誰でも見られるURL
    public: Boolean(script.public),
    publicUrl: script.public ? `/app/${script.id}/` : null,
    // 実行中でなくても直近ログを見られるよう、最後の実行ログを保持する
    logs: (run ? run.logs : (script.lastLogs || [])).slice(-MAX_LOG_LINES),
    lastExit: script.lastExit || null,
  };
}

function listScripts() {
  const py = pythonInfo();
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
      pythonAvailable: py.available,
      pythonVersion: py.version,
    },
  };
}

/**
 * アップロードを受け付ける。成功したら {ok:true, script}、
 * 失敗したら {ok:false, error} を返す。
 */
function uploadScript(name, content) {
  const fileName = String(name || '').trim();
  const info = typeOfName(fileName);
  if (!info || fileName.length > 100 || /[/\\]/.test(fileName)) {
    return { ok: false, error: 'JavaScript（.js）/ Python（.py）/ HTML（.html）ファイルだけアップロードできます' };
  }
  const body = String(content ?? '');
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes === 0) return { ok: false, error: 'ファイルが空です' };
  if (bytes > MAX_SCRIPT_BYTES) {
    return { ok: false, error: `ファイルが大きすぎます（上限 ${Math.round(MAX_SCRIPT_BYTES / 1024)}KB）` };
  }
  // 構文チェック（実行はしない）
  if (info.type === 'javascript') {
    try {
      // eslint-disable-next-line no-new-func
      new Function(body);
    } catch (err) {
      return { ok: false, error: `JavaScriptの構文エラーがあります: ${err.message}` };
    }
  } else if (info.type === 'python') {
    const syntaxError = checkPythonSyntax(body);
    if (syntaxError) return { ok: false, error: syntaxError };
  }
  const dangerous = scanDangerous(body, info.type);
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
  const script = {
    id,
    name: fileName,
    type: info.type,
    ext: info.ext,
    size: bytes,
    uploadedAt: new Date().toISOString(),
    public: false, // 既定は非公開（オーナーのみ）
    lastLogs: [],
    lastExit: null,
  };
  fs.writeFileSync(scriptPath(script), body, 'utf8');
  fs.mkdirSync(workPath(id), { recursive: true });
  scripts.push(script);
  try {
    saveMeta(scripts);
  } catch (err) {
    console.warn('スクリプト一覧の保存に失敗しました:', err.message);
  }
  return { ok: true, script: publicScript(script) };
}

/** 空きポートを1つ確保する（確保直後に閉じるので競合の可能性はわずかにある） */
function allocatePort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(null));
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function finishEntry(script, entry, code, signal) {
  clearTimeout(entry.timer);
  running.delete(script.id);
  const reason = entry.stopReason
    || (signal ? `停止しました（${signal}）` : `終了しました（終了コード ${code}）`);
  pushLog(entry, `[runner] ${reason}`);
  script.lastLogs = entry.logs.slice(-MAX_LOG_LINES);
  script.lastExit = { at: new Date().toISOString(), code, signal, reason };
  try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
  console.log(`スクリプト終了: ${script.name} (${script.id}) ${reason}`);
}

function armAutoStop(script, entry) {
  entry.timer = setTimeout(() => {
    entry.stopReason = `実行時間の上限（${Math.round(MAX_RUNTIME_MS / 60000)}分）に達したため自動停止しました`;
    pushLog(entry, `[runner] ${entry.stopReason}`);
    if (entry.child) {
      entry.child.kill('SIGTERM');
      setTimeout(() => { try { entry.child.kill('SIGKILL'); } catch { /* 終了済み */ } }, 5000).unref();
    } else {
      finishEntry(script, entry, null, null);
    }
  }, MAX_RUNTIME_MS);
  entry.timer.unref();
}

async function runScript(id) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  if (running.has(script.id)) return { ok: false, error: 'すでに起動中です' };
  if (running.size >= MAX_RUNNING) {
    return { ok: false, error: `同時に起動できるのは${MAX_RUNNING}件までです` };
  }
  ensureDirs();
  const cwd = workPath(script.id);
  fs.mkdirSync(cwd, { recursive: true });

  // 静的HTML: プロセスは起動せず、Webページとして表示するだけ
  if (script.type === 'html') {
    const entry = {
      child: null, port: null, static: true,
      startedAt: Date.now(), logs: [], logChars: 0, outputBytes: 0,
      timer: null, stopReason: null,
    };
    running.set(script.id, entry);
    pushLog(entry, `[runner] HTMLページを表示中です: ${script.name}（自動停止まで最大${Math.round(MAX_RUNTIME_MS / 60000)}分）`);
    pushLog(entry, `[runner] オーナー用URL: /runner/app/${script.id}/`
      + (script.public ? ` ／ 公開URL: /app/${script.id}/` : '（非公開。公開するには「公開する」を押してください）'));
    armAutoStop(script, entry);
    console.log(`HTML表示開始: ${script.name} (${script.id})`);
    return { ok: true, script: publicScript(script) };
  }

  const port = await allocatePort();
  if (!port) return { ok: false, error: 'ポートを確保できませんでした。もう一度お試しください' };

  // 環境変数は最小限だけ。BOT_TOKEN等の秘密情報は渡さない。
  // PORT / HOST はWebアプリ用（コード側は process.env.PORT / os.getenv("PORT") で読める）。
  const baseEnv = {
    NODE_ENV: 'production',
    TZ: process.env.TZ || 'Asia/Tokyo',
    LANG: 'C.UTF-8',
    HOME: cwd,
    PORT: String(port),
    HOST: '127.0.0.1',
  };

  let command;
  let args;
  let env;
  let note;
  if (script.type === 'python') {
    const py = pythonInfo();
    if (!py.available) {
      return {
        ok: false,
        error: 'この環境にはPython（python3）が見つからないため、Pythonファイルを実行できません。RenderのNode環境では通常python3が使えますが、見つからない場合は管理者に確認してください',
      };
    }
    command = py.bin;
    // リソース上限をかけてから本来のファイルを実行するラッパー。
    // sys.argv[1] にポートを渡す（sys.argv[0] はファイル名）。
    const wrapper = [
      'import resource, runpy, sys',
      `resource.setrlimit(resource.RLIMIT_AS, (${PYTHON_MEMORY_MB * 1024 * 1024}, ${PYTHON_MEMORY_MB * 1024 * 1024}))`,
      `resource.setrlimit(resource.RLIMIT_CPU, (${Math.ceil(MAX_RUNTIME_MS / 1000) + 30}, ${Math.ceil(MAX_RUNTIME_MS / 1000) + 60}))`,
      'resource.setrlimit(resource.RLIMIT_FSIZE, (10485760, 10485760))',
      'resource.setrlimit(resource.RLIMIT_NOFILE, (256, 256))',
      'target = sys.argv[1]',
      'sys.argv = [target, sys.argv[2]]',
      "runpy.run_path(target, run_name='__main__')",
    ].join('\n');
    args = ['-I', '-u', '-c', wrapper, scriptPath(script), String(port)];
    env = {
      ...baseEnv,
      PYTHONUNBUFFERED: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONNOUSERSITE: '1',
    };
    note = `Python ${py.version}・メモリ上限${PYTHON_MEMORY_MB}MB`;
  } else {
    command = process.execPath;
    args = [`--max-old-space-size=${MEMORY_MB}`];
    const flag = permissionFlag();
    if (flag) {
      args.push(
        flag,
        `--allow-fs-read=${cwd}`,
        `--allow-fs-read=${scriptPath(script)}`,
        `--allow-fs-write=${cwd}`,
      );
      // discord.js等のライブラリを使えるよう、アプリのnode_modulesだけ読み取り許可
      if (fs.existsSync(APP_NODE_MODULES)) {
        args.push(`--allow-fs-read=${APP_NODE_MODULES}`);
      }
    }
    // process.argv[2] にポートを渡す
    args.push(scriptPath(script), String(port));
    env = {
      ...baseEnv,
      // discord.js等を解決できるよう、アプリのnode_modulesを参照先に入れる
      NODE_PATH: APP_NODE_MODULES,
    };
    note = `メモリ上限${MEMORY_MB}MB${flag ? '・権限モデル有効' : '・⚠️このNodeでは権限モデルが使えません'}`;
  }

  let child;
  try {
    child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });
  } catch (err) {
    return { ok: false, error: `起動できませんでした: ${err.message}` };
  }

  const entry = {
    child, port, static: false,
    startedAt: Date.now(), logs: [], logChars: 0, outputBytes: 0,
    timer: null, stopReason: null,
  };
  running.set(script.id, entry);
  pushLog(entry, `[runner] 起動しました: ${script.name}（自動停止まで最大${Math.round(MAX_RUNTIME_MS / 60000)}分・${note}）`);
  pushLog(entry, `[runner] Webアプリの場合は PORT=${port}（HOST=127.0.0.1）で待ち受けてください。`
    + `オーナー用URL: /runner/app/${script.id}/`
    + (script.public ? ` ／ 公開URL: /app/${script.id}/` : '（非公開）'));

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

  armAutoStop(script, entry);

  child.on('error', (err) => {
    pushLog(entry, `[runner] 起動エラー: ${err.message}`);
  });
  child.on('exit', (code, signal) => finishEntry(script, entry, code, signal));

  console.log(`スクリプト起動: ${script.name} (${script.id}) pid=${child.pid} port=${port}`);
  return { ok: true, script: publicScript(script) };
}

function stopScript(id) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  const entry = running.get(script.id);
  if (!entry) return { ok: false, error: '起動していません' };
  entry.stopReason = 'オーナーが停止しました';
  pushLog(entry, '[runner] 停止します…');
  if (entry.child) {
    entry.child.kill('SIGTERM');
    setTimeout(() => { try { entry.child.kill('SIGKILL'); } catch { /* 終了済み */ } }, 5000).unref();
  } else {
    finishEntry(script, entry, null, null);
  }
  return { ok: true, message: `「${script.name}」を停止しています` };
}

/**
 * 公開ON/OFF（オーナーのみがAPI経由で呼ぶ）。
 * 公開ONのときは未起動なら自動で起動する。
 */
async function setPublic(id, isPublic) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  script.public = Boolean(isPublic);
  try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
  if (script.public && !running.has(script.id)) {
    const started = await runScript(script.id);
    if (!started.ok) {
      return {
        ok: false,
        error: `公開設定は保存しましたが、起動できませんでした: ${started.error}`,
        script: publicScript(script),
      };
    }
  }
  console.log(`スクリプト公開設定: ${script.name} (${script.id}) public=${script.public}`);
  return {
    ok: true,
    message: script.public
      ? `「${script.name}」を公開しました。公開URL: /app/${script.id}/`
      : `「${script.name}」の公開を停止しました（オーナーのみ見られます）`,
    script: publicScript(script),
  };
}

function deleteScript(id) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  if (running.has(script.id)) {
    return { ok: false, error: '起動中です。先に停止してください' };
  }
  scripts = scripts.filter((s) => s.id !== script.id);
  try { fs.unlinkSync(scriptPath(script)); } catch { /* なければ無視 */ }
  try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
  return { ok: true, message: `「${script.name}」を削除しました` };
}

function getScriptLogs(id) {
  const script = findScript(id);
  if (!script) return null;
  return publicScript(script);
}

function isPublicRunning(id) {
  const script = findScript(id);
  return Boolean(script && script.public && running.has(script.id));
}

// ---------- Webアプリ表示（プロキシ／静的HTML） ----------

function sendAppHtml(res, status, title, message) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(`<!doctype html><html lang="ja"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<title>${esc(title)}</title></head>`
    + `<body style="font-family:system-ui,sans-serif;background:#1e1f22;color:#f2f3f5;padding:24px">`
    + `<h1 style="font-size:20px">${esc(title)}</h1><p>${esc(message)}</p></body></html>`);
}

function publicRateLimited(req, id) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
    .split(',')[0].trim();
  const key = `${ip}:${id}`;
  const now = Date.now();
  const hits = (publicHits.get(key) || []).filter((t) => now - t < 60000);
  hits.push(now);
  publicHits.set(key, hits);
  if (publicHits.size > 5000) publicHits.clear();
  return hits.length > PUBLIC_RATE_LIMIT;
}

/**
 * Webアプリへのリクエストを処理する。
 * mode: 'owner'（/runner/app/<id>/、呼び出し側でオーナー認証済み）
 *       'public'（/app/<id>/、公開ONかつ起動中のときだけ）
 * 処理したら true を返す。
 */
function handleAppRequest(req, res, id, subPath, search, mode) {
  const script = findScript(id);
  const entry = script ? running.get(script.id) : null;

  if (mode === 'public') {
    // 非公開・未起動・不存在は区別せず404（存在を漏らさない）
    if (!script || !script.public || !entry) {
      sendAppHtml(res, 404, '見つかりません', 'このページは公開されていないか、停止中です。');
      return true;
    }
    if (publicRateLimited(req, script.id)) {
      sendAppHtml(res, 429, 'アクセスが多すぎます', '少し時間をおいてからもう一度お試しください。');
      return true;
    }
  } else if (!script) {
    sendAppHtml(res, 404, '見つかりません', 'そのファイルはありません。');
    return true;
  } else if (!entry) {
    sendAppHtml(res, 503, '停止中です', 'このアプリは起動していません。/runner から「起動」を押してください。');
    return true;
  }

  const cleanSub = subPath && subPath !== '/' ? subPath : '/';

  // 静的HTML
  if (entry.static) {
    if (cleanSub !== '/' && cleanSub !== '/index.html' && cleanSub !== '/index.htm') {
      sendAppHtml(res, 404, '見つかりません', 'このHTMLページにはそのファイルがありません。');
      return true;
    }
    let html;
    try {
      html = fs.readFileSync(scriptPath(script), 'utf8');
    } catch {
      sendAppHtml(res, 500, '読み込めませんでした', 'ファイルが見つかりません。');
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      // 公開ページのスクリプトから管理API等を操作できないよう隔離する
      'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads',
    });
    res.end(req.method === 'HEAD' ? undefined : html);
    return true;
  }

  // fetch等からのCORSプリフライトはプロキシ側で応答する
  // （CSP sandboxで不透明オリジンになるため。Cookieは送られない）
  if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '*',
      'Access-Control-Max-Age': '600',
    });
    res.end();
    return true;
  }

  // リバースプロキシ（管理セッションCookie等はアプリへ渡さない）
  const headers = { ...req.headers };
  delete headers.cookie;
  delete headers.authorization;
  delete headers.connection;
  delete headers['content-length'];
  headers.host = `127.0.0.1:${entry.port}`;
  headers['x-forwarded-for'] = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '');
  headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'http';
  headers['x-forwarded-host'] = req.headers.host || '';
  headers['x-forwarded-prefix'] = mode === 'public' ? `/app/${script.id}` : `/runner/app/${script.id}`;

  const upstream = http.request({
    host: '127.0.0.1',
    port: entry.port,
    path: cleanSub + (search || ''),
    method: req.method,
    headers,
    timeout: 60000,
  }, (upRes) => {
    const resHeaders = { ...upRes.headers };
    delete resHeaders.connection;
    delete resHeaders['transfer-encoding'];
    // アプリがSet-Cookieしても管理ドメインのCookieを上書きさせない
    delete resHeaders['set-cookie'];
    resHeaders['x-content-type-options'] = 'nosniff';
    resHeaders['referrer-policy'] = 'no-referrer';
    resHeaders['access-control-allow-origin'] = '*';
    // アプリ内の絶対パスへのリダイレクトはプロキシのプレフィックス付きに直す
    const prefix = mode === 'public' ? `/app/${script.id}` : `/runner/app/${script.id}`;
    if (typeof resHeaders.location === 'string'
      && resHeaders.location.startsWith('/')
      && !resHeaders.location.startsWith('//')
      && !resHeaders.location.startsWith(`${prefix}/`)) {
      resHeaders.location = prefix + resHeaders.location;
    }
    const contentType = String(resHeaders['content-type'] || '');
    if (/text\/html/i.test(contentType)) {
      // 公開/オーナー用ページのスクリプトから管理APIを操作できないよう隔離する。
      // fetch等でアプリ自身のAPIを呼ぶ場合はCORS許可（Access-Control-Allow-Origin）
      // が必要だが、プロキシ側で付与している。
      resHeaders['content-security-policy'] =
        'sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads';
    }
    res.writeHead(upRes.statusCode || 502, resHeaders);
    upRes.pipe(res);
  });

  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', () => {
    if (!res.headersSent) {
      sendAppHtml(res, 502, 'アプリに接続できません',
        'Webサーバーがまだ起動していないか、ポートが違います。'
        + 'コードが環境変数 PORT（または引数のポート）で待ち受けているか、/runner のログを確認してください。');
    } else {
      res.destroy();
    }
  });

  let received = 0;
  req.on('data', (chunk) => {
    received += chunk.length;
    if (received > MAX_PROXY_BODY_BYTES) {
      upstream.destroy();
      if (!res.headersSent) {
        sendAppHtml(res, 413, 'リクエストが大きすぎます', '送信できるサイズの上限を超えています。');
      } else {
        res.destroy();
      }
      req.destroy();
      return;
    }
    upstream.write(chunk);
  });
  req.on('end', () => upstream.end());
  req.on('error', () => upstream.destroy());
  return true;
}

module.exports = {
  listScripts,
  uploadScript,
  runScript,
  stopScript,
  setPublic,
  deleteScript,
  getScriptLogs,
  isPublicRunning,
  handleAppRequest,
  scanDangerous,
  pythonInfo,
  MAX_SCRIPT_BYTES,
};
