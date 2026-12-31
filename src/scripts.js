'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const zlib = require('zlib');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

/**
 * オーナー専用: アップロードしたコードファイルの起動・停止。
 * 対応形式: JavaScript (.js/.mjs/.cjs) / TypeScript (.ts/.mts/.cts/.tsx)
 *   / Python (.py) / PHP (.php) / Ruby (.rb) / Go (.go)
 *   / HTML・CSS・JSON等の静的ファイル / Zipプロジェクト
 *   / React・Vue等のビルド済み静的サイト（dist/build/out）と
 *     npm run build（既知のビルドコマンドのみ）でビルドするサイト
 * Zipは展開してエントリーポイント（package.jsonのmain・index.js・
 * main.py・index.html等）を自動検出し、複数ファイル構成でも動く。
 * 専用ページ /runner からだけ使う想定（API側でオーナー判定を必須にする）。
 *
 * 用途（kind）:
 * - Webサイト用（web）: 公開URL付き。実行時間上限は短め（既定60分）
 * - Bot用・常駐（bot）: 長時間稼働（既定24時間）・クラッシュ時の
 *   自動再起動オプション付き。公開URLはない
 * - 同時実行枠は用途ごとに別枠（既定 各5件、環境変数で変更可）
 *
 * ランタイムバージョン:
 * - Node.js / Python とも、環境にある範囲で最新から過去まで選べる
 *   （nvm / fnm / Volta / pyenv / PATH上の実行ファイルを自動検出。
 *   NODE_BINS / PYTHON_BINS でも追加指定可）。未インストールの
 *   バージョンは一覧で分かり、選択したまま起動するとエラー表示になる
 *
 * Webアプリ（Webサイト用）:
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
 * 依存パッケージ（インストールと前提ツール）:
 * - Zip内の package.json（dependencies）があれば、プロジェクトフォルダ内へ
 *   npm install できる（--ignore-scripts でライフサイクルスクリプト無効化。
 *   file:/git:/URL指定は拒否）。インストール先はそのZipの node_modules のみ
 * - Zip内の requirements.txt があれば、プロジェクトフォルダ内に .venv を作り
 *   pip install できる（--only-binary=:all: でソースビルド＝任意コード実行を
 *   防ぐ。URL/VCS/ローカルパス/オプション行は拒否）
 * - 「📦 インストール」ボタン、または自動インストールONなら起動前に自動実行し
 *   完了後に起動する。package.json / requirements.txt を変更すると
 *   「要再インストール」表示になる。Node/Pythonバージョン選択と連動し、
 *   npm / pip / venv が無い・engines / requires-python を満たさない場合は
 *   画面とログに分かりやすく表示する
 * - インストールにも時間・出力・容量上限があり、オーナー専用APIからだけ実行できる
 *
 * ピング確認・途中変更:
 * - 実行中WebアプリはHTTP応答時間、Bot用はプロセス稼働状態と
 *   最終ログ時刻を表示する（手動ピングボタン付き。Webは自動でも定期確認）
 * - アップロード済みファイルは新しいファイルで置き換えできる（ID・用途・
 *   公開設定・URLはそのまま）。ブラウザ上のエディタでコードだけを
 *   編集して保存もできる（Zip内ファイルも選択して編集可）
 * - 置換・編集は起動中でも保存でき、再起動で反映される
 *   （検証に失敗した場合は元のファイルを壊さない）
 *
 * 注意: ネットワーク通信までは制限できない。信頼できるコードだけ実行すること。
 * 公開ONにしたWebアプリは誰でもアクセスできるので、個人情報や
 * 管理機能を含むものは公開しないこと。
 * アップロードしたファイルは data/scripts/ に保存される（Render無料枠の
 * 再起動・再デプロイで消える場合がある）。
 */

const { sampleSiteList, findSampleSite } = require('./sample-sites');
const {
  TTS_BOT_MAIN,
  TTS_BOT_REQUIREMENTS,
  validateDiscordBotToken,
  verifyDiscordBotToken,
  buildTtsInviteUrl,
} = require('./tts-bot');

const BASE_DIR = process.env.SCRIPTS_DIR
  || path.join(__dirname, '..', 'data', 'scripts');
const FILES_DIR = path.join(BASE_DIR, 'files');
const WORK_DIR = path.join(BASE_DIR, 'work');
const META_FILE = path.join(BASE_DIR, 'meta.json');
const APP_NODE_MODULES = path.join(__dirname, '..', 'node_modules');

const MAX_SCRIPT_BYTES = 256 * 1024; // 単体コード 256KB
const MAX_STATIC_BYTES = 1024 * 1024; // 単体静的ファイル 1MB
const MAX_ZIP_BYTES = 2 * 1024 * 1024; // Zipファイル自体 2MB
const MAX_ZIP_FILES = 200; // Zip内ファイル数
const MAX_ZIP_TOTAL_BYTES = 5 * 1024 * 1024; // Zip展開後合計 5MB
const MAX_ZIP_FILE_BYTES = 2 * 1024 * 1024; // Zip内1ファイル 2MB
function envInt(name, fallback, min, max) {
  const value = Math.floor(Number(process.env[name]));
  if (!Number.isFinite(value) || value < min) return fallback;
  return Math.min(value, max);
}

const MAX_SCRIPTS = envInt('SCRIPT_MAX_SCRIPTS', 50, 1, 200);
// 用途別に別枠で同時実行できる（サイト用とBot用が互いの枠を食い合わない）
const MAX_RUNNING_WEB = envInt(
  'SCRIPT_MAX_RUNNING_WEB',
  envInt('SCRIPT_MAX_RUNNING', 5, 1, 50),
  1, 50,
);
const MAX_RUNNING_BOT = envInt('SCRIPT_MAX_RUNNING_BOT', 5, 1, 50);
const MAX_RUNNING = MAX_RUNNING_WEB + MAX_RUNNING_BOT;
// 静的サイトは子プロセスを起動しない（配信だけ）ため、プロセス枠とは別枠で
// 多めに同時表示できる（Render無料枠でもメモリをほとんど使わない）
const MAX_RUNNING_STATIC = envInt('SCRIPT_MAX_RUNNING_STATIC', 20, 1, 100);
// Webサイト用は短め、Bot用（常駐）は長めに稼働できる
const MAX_RUNTIME_MS = Math.max(1, Number(process.env.SCRIPT_MAX_RUNTIME_MINUTES) || 60) * 60 * 1000;
const BOT_MAX_RUNTIME_MS = envInt('SCRIPT_BOT_MAX_RUNTIME_MINUTES', 24 * 60, 1, 7 * 24 * 60) * 60 * 1000;
// Bot用の自動再起動（クラッシュ時のみ。手動停止・上限停止では再起動しない）
const BOT_MAX_RESTARTS = envInt('SCRIPT_BOT_MAX_RESTARTS', 10, 0, 100);
const MEMORY_MB = envInt('SCRIPT_MEMORY_MB', 128, 32, 2048);
const PYTHON_MEMORY_MB = 512; // Pythonは仮想メモリを多く使うため緩め

/**
 * コンテナのメモリ上限（MB）を読む。cgroup v2/v1 の順に確認し、
 * 読めなければ物理メモリ（上限1024MBで頭打ち）を使う。
 * Render無料枠（512MB）でも、大きいホストでも実態に合わせて配分できる。
 */
function containerMemoryMb() {
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (raw && raw !== 'max') {
        const bytes = Number(raw);
        // cgroup v1 の「上限なし」は巨大な値になるので無視する
        if (Number.isFinite(bytes) && bytes > 0 && bytes < 64 * 1024 * 1024 * 1024) {
          return Math.floor(bytes / 1024 / 1024);
        }
      }
    } catch { /* 次の候補へ */ }
  }
  return Math.min(1024, Math.floor(os.totalmem() / 1024 / 1024));
}

const CONTAINER_MEMORY_MB = containerMemoryMb();
// 同時実行全体のメモリ予算。環境変数で明示されればそれを優先し、
// 未指定ならコンテナ上限からBot本体用（約160MB）を差し引いて自動決定する
// （Render無料枠512MBなら約352MB、大きいホストならその分広がる）。
const TOTAL_MEMORY_MB = process.env.SCRIPT_TOTAL_MEMORY_MB
  ? envInt('SCRIPT_TOTAL_MEMORY_MB', 384, 64, 8192)
  : Math.max(192, Math.min(1536, CONTAINER_MEMORY_MB - 160));

/** 実行中プロセスへ配分済みのメモリ合計（MB） */
function allocatedMemoryMb() {
  let total = 0;
  for (const entry of running.values()) {
    if (entry.child && entry.memoryMb) total += entry.memoryMb;
  }
  return total;
}

/**
 * 次に起動するプロセスへのメモリ配分（MB）。
 * 残り予算の範囲で配り、予算を超えて配らない（最低32MBは保証するので、
 * 枠いっぱいまで起動してもBot本体を圧迫しにくい）。
 */
function memoryMbForNext() {
  const remaining = TOTAL_MEMORY_MB - allocatedMemoryMb();
  return Math.max(32, Math.min(MEMORY_MB, remaining));
}
const MAX_LOG_LINES = 300;
const MAX_LOG_CHARS = 64 * 1024;
const MAX_OUTPUT_BYTES = 5 * 1024 * 1024; // 出力しすぎたら停止
const MAX_PROXY_BODY_BYTES = 5 * 1024 * 1024;
const PUBLIC_RATE_LIMIT = 120; // 公開URL: 1分あたりIPごと
// 依存パッケージのインストール上限（時間・容量・同時実行・件数）
const INSTALL_TIMEOUT_MS = envInt('SCRIPT_INSTALL_TIMEOUT_MINUTES', 5, 1, 15) * 60 * 1000;
const DEPS_MAX_BYTES = envInt('SCRIPT_DEPS_MAX_MB', 200, 10, 2000) * 1024 * 1024;
const MAX_INSTALLS = envInt('SCRIPT_MAX_INSTALLS', 1, 1, 5);
const MAX_DEPS_PACKAGES = envInt('SCRIPT_MAX_DEPS_PACKAGES', 100, 1, 500);
const MAX_INSTALL_OUTPUT_BYTES = 2 * 1024 * 1024;

const TYPES = {
  '.js': { type: 'javascript', label: 'JavaScript' },
  '.mjs': { type: 'javascript', label: 'JavaScript (ESM)' },
  '.cjs': { type: 'javascript', label: 'JavaScript (CommonJS)' },
  '.ts': { type: 'typescript', label: 'TypeScript' },
  '.mts': { type: 'typescript', label: 'TypeScript (ESM)' },
  '.cts': { type: 'typescript', label: 'TypeScript (CommonJS)' },
  '.tsx': { type: 'typescript', label: 'TypeScript (TSX)' },
  '.py': { type: 'python', label: 'Python' },
  '.php': { type: 'php', label: 'PHP' },
  '.rb': { type: 'ruby', label: 'Ruby' },
  '.go': { type: 'go', label: 'Go' },
  // React/Vue/Svelte等のコンポーネント（Zip内でビルドして使う。単体では実行不可）
  '.jsx': { type: 'component', label: 'React JSX' },
  '.vue': { type: 'component', label: 'Vue SFC' },
  '.svelte': { type: 'component', label: 'Svelte' },
  '.astro': { type: 'component', label: 'Astro' },
  '.html': { type: 'html', label: 'HTML' },
  '.htm': { type: 'html', label: 'HTML' },
  '.css': { type: 'static', label: 'CSS' },
  '.scss': { type: 'static', label: 'SCSS' },
  '.json': { type: 'static', label: 'JSON' },
  '.txt': { type: 'static', label: 'テキスト' },
  '.md': { type: 'static', label: 'Markdown' },
  '.xml': { type: 'static', label: 'XML' },
  '.svg': { type: 'static', label: 'SVG' },
  '.csv': { type: 'static', label: 'CSV' },
  '.toml': { type: 'static', label: 'TOML' },
  '.yaml': { type: 'static', label: 'YAML' },
  '.yml': { type: 'static', label: 'YAML' },
  '.ini': { type: 'static', label: 'INI' },
  '.webmanifest': { type: 'static', label: 'Webマニフェスト' },
  '.zip': { type: 'zip', label: 'Zipプロジェクト' },
};

/** ページ表示用の対応形式一覧 */
const SUPPORTED_FORMATS = [
  { label: 'JavaScript', exts: '.js / .mjs / .cjs', note: 'Nodeで実行。Webアプリ可' },
  { label: 'TypeScript', exts: '.ts / .mts / .cts / .tsx', note: 'Nodeの型除去で実行（enum等は変換モード対応範囲）' },
  { label: 'Python', exts: '.py', note: '標準ライブラリ＋Zip内requirements.txtをpipインストール可。Webアプリ可' },
  { label: 'PHP / Ruby / Go', exts: '.php / .rb / .go', note: '環境にランタイムがあれば実行可（無ければ一覧に⚠️表示。PHPは内蔵サーバーで配信）' },
  { label: 'React / Vue / Svelte等', exts: '.jsx / .vue / .svelte / .astro', note: 'Zipでアップロードし、npm run build（vite/react-scripts/vue-cli等）でビルドして配信。ビルド済みdist/build/out入りZipもそのまま可' },
  { label: 'HTML', exts: '.html / .htm', note: '静的ページとして表示（クリーンURL・SPA・_redirects・404.html対応）' },
  { label: 'CSS / JSON / テキスト等', exts: '.css / .json / .txt / .md / .xml / .svg / .csv / .toml / .yaml', note: '静的ファイルとして配信' },
  { label: 'Zipプロジェクト', exts: '.zip', note: '展開して入口を自動検出。package.json / requirements.txt の依存インストール・ビルド可' },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.opus': 'audio/opus',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.bmp': 'image/bmp',
  '.cur': 'image/x-icon',
  '.eot': 'application/vnd.ms-fontobject',
  '.zip': 'application/zip',
};

/** Zip内でも単体でも受け付けない実行ファイル等の拡張子 */
const BLOCKED_EXTS = new Set([
  '.exe', '.dll', '.so', '.dylib', '.com', '.bat', '.cmd', '.sh', '.bash',
  '.zsh', '.ps1', '.msi', '.jar', '.class', '.bin', '.scr', '.vbs', '.wsf',
  '.apk', '.deb', '.rpm', '.dmg', '.pkg', '.run', '.elf', '.o', '.a',
]);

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
  { re: /process\.env\b/, label: '環境変数の参照（process.env）※名前を指定した参照は可。ホストの秘密情報は渡していません' },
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
  { re: /\bos\s*\.\s*(?:environ|getenv)\b/, label: '環境変数の参照（os.environ / os.getenv）※名前を指定した参照は可。ホストの秘密情報は渡していません' },
  { re: /\benviron\s*(?:\.|\[)/, label: '環境変数の参照（environ）※名前を指定した参照は可' },
  { re: /\bos\s*\.\s*kill\s*\(/, label: 'プロセス操作（os.kill）' },
  { re: /\b(?:eval|exec|compile)\s*\(/, label: 'eval / exec / compile' },
  { re: /__import__\s*\(/, label: '__import__' },
  { re: /\bimportlib\b/, label: 'importlibモジュール' },
];

const DANGEROUS_PATTERNS_PHP = [
  { re: /\b(?:shell_exec|passthru|proc_open|popen|system|exec)\s*\(/, label: '子プロセス実行（shell_exec / system 等）' },
  { re: /`[^`]+`/, label: 'バッククォート実行' },
  { re: /\b(?:unlink|rmdir|rename)\s*\(/, label: 'ファイル削除・移動（unlink 等）' },
  { re: /\beval\s*\(/, label: 'eval' },
  { re: /\bgetenv\s*\(|\$_(?:ENV|SERVER)\b/, label: '環境変数の参照（getenv / $_SERVER 等）※名前を指定した参照は可' },
];
const DANGEROUS_PATTERNS_RUBY = [
  { re: /\b(?:system|exec|spawn|popen)\s*[(\s]/, label: '子プロセス実行（system / exec 等）' },
  { re: /`[^`]+`/, label: 'バッククォート実行' },
  { re: /\bFile\s*\.\s*(?:delete|unlink|rename)\b/, label: 'ファイル削除・移動（File.delete 等）' },
  { re: /\bFileUtils\s*\.\s*(?:rm|rm_rf|mv)\b/, label: 'ファイル削除・移動（FileUtils.rm 等）' },
  { re: /\beval\s*[(\s]/, label: 'eval' },
  { re: /\bENV\s*(?:\.|\[)/, label: '環境変数の参照（ENV）※名前を指定した ENV["PORT"] 等は可' },
];
const DANGEROUS_PATTERNS_GO = [
  { re: /"os\/exec"/, label: '子プロセス実行（os/exec）' },
  { re: /\bos\s*\.\s*(?:Remove|RemoveAll|Rename)\s*\(/, label: 'ファイル削除・移動（os.Remove 等）' },
  { re: /\bos\s*\.\s*(?:Environ|LookupEnv|Getenv)\s*\(/, label: '環境変数の参照（os.Getenv 等）※名前を指定した参照は可' },
];

/** PORT / HOST の参照だけはWebアプリ用に許可するので、チェック前に取り除く */
function sanitizeForScan(content, type) {
  let body = String(content);
  // 子プロセスの環境変数は最小限＋オーナーがそのスクリプト用に入力した値だけ
  // なので、名前を指定した参照（DISCORD_TOKEN等）は許可する。
  // 全体を丸ごと取り出す形（process.env / os.environ そのもの）は引き続きブロック。
  if (type === 'javascript') {
    body = body
      .replace(/process\.env\s*\.\s*[A-Za-z_$][\w$]*/g, '0')
      .replace(/process\.env\s*\[\s*['"][A-Za-z_][\w]*['"]\s*\]/g, '0')
      .replace(/\{[^}]*\}\s*=\s*process\.env\b/g, '0');
  } else if (type === 'python') {
    body = body
      .replace(/\bos\s*\.\s*(?:environ\s*\.\s*get|getenv)\s*\(\s*['"][A-Za-z_][\w]*['"]\s*(?:,[^)]*)?\)/g, '0')
      .replace(/\bos\s*\.\s*environ\s*\[\s*['"][A-Za-z_][\w]*['"]\s*\]/g, '0')
      .replace(/\benviron\s*\.\s*get\s*\(\s*['"][A-Za-z_][\w]*['"]\s*(?:,[^)]*)?\)/g, '0')
      .replace(/\benviron\s*\[\s*['"][A-Za-z_][\w]*['"]\s*\]/g, '0')
      .replace(/\bgetenv\s*\(\s*['"][A-Za-z_][\w]*['"]\s*(?:,[^)]*)?\)/g, '0');
  } else if (type === 'php') {
    body = body
      .replace(/\bgetenv\s*\(\s*['"][A-Za-z_][\w]*['"]\s*\)/g, '0')
      .replace(/\$_(?:ENV|SERVER)\s*\[\s*['"][A-Za-z_][\w]*['"]\s*\]/g, '0');
  } else if (type === 'ruby') {
    body = body
      .replace(/\bENV\s*\[\s*['"][A-Za-z_][\w]*['"]\s*\]/g, '0')
      .replace(/\bENV\s*\.\s*fetch\s*\(\s*['"][A-Za-z_][\w]*['"]\s*(?:,[^)]*)?\)/g, '0');
  } else if (type === 'go') {
    body = body
      .replace(/\bos\s*\.\s*(?:Getenv|LookupEnv)\s*\(\s*"[A-Za-z_][\w]*"\s*\)/g, '0');
  }
  return body;
}

function scanDangerous(content, type = 'javascript') {
  if (type === 'html' || type === 'static') return []; // ブラウザ側でCSP sandbox付き表示のみ
  const patterns = type === 'python' ? DANGEROUS_PATTERNS_PY
    : type === 'php' ? DANGEROUS_PATTERNS_PHP
      : type === 'ruby' ? DANGEROUS_PATTERNS_RUBY
        : type === 'go' ? DANGEROUS_PATTERNS_GO
          : DANGEROUS_PATTERNS_JS;
  const body = sanitizeForScan(
    content,
    (type === 'typescript' || type === 'component') ? 'javascript' : type,
  );
  const hits = [];
  for (const { re, label } of patterns) {
    if (re.test(body)) hits.push(label);
  }
  return hits;
}

// ---------- ランタイム（Node / Python）のバージョン検出 ----------
//
// 環境にある範囲で最新から過去まで選べるようにする。
// - 現在のNode（process.execPath）と、nvm / fnm / Volta / n 等の
//   バージョン管理フォルダ、PATH上の node / nodeXX を探す
// - Pythonは pyenv フォルダ、PATH上の python3 / python3.x を探す
// - 環境変数 NODE_BINS / PYTHON_BINS（カンマ区切りの実行ファイルパス）でも追加できる
//   （単体の NODE_BIN / PYTHON_BIN も従来どおり使える）
// 見つからないバージョンは一覧で「未インストール」と表示し、選択しても
// 起動時に分かりやすいエラーになる。勝手にダウンロードはしない。

const KNOWN_NODE_MAJORS = [24, 22, 20, 18, 16];
const KNOWN_PYTHON_MINORS = ['3.13', '3.12', '3.11', '3.10', '3.9', '3.8'];

function parseVersion(text) {
  const match = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function compareVersions(a, b) {
  return (b.major - a.major) || (b.minor - a.minor) || (b.patch - a.patch);
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

function candidateBins(kind) {
  const home = os.homedir();
  const bins = [];
  const add = (bin) => { if (bin && !bins.includes(bin)) bins.push(bin); };
  const addList = (value) => {
    String(value || '').split(',').map((s) => s.trim()).filter(Boolean).forEach(add);
  };
  if (kind === 'node') {
    add(process.execPath); // 現在のNodeを最優先（auto）
    addList(process.env.NODE_BINS);
    add(process.env.NODE_BIN);
    // バージョン管理ツール配下
    for (const name of listDirs(path.join(home, '.nvm', 'versions', 'node'))) {
      add(path.join(home, '.nvm', 'versions', 'node', name, 'bin', 'node'));
    }
    for (const name of listDirs(path.join(home, '.local', 'share', 'fnm', 'node-versions'))) {
      add(path.join(home, '.local', 'share', 'fnm', 'node-versions', name, 'installation', 'bin', 'node'));
    }
    for (const name of listDirs(path.join(home, '.volta', 'tools', 'image', 'node'))) {
      add(path.join(home, '.volta', 'tools', 'image', 'node', name, 'bin', 'node'));
    }
    for (const name of listDirs('/usr/local/n/versions/node')) {
      add(path.join('/usr/local/n/versions/node', name, 'bin', 'node'));
    }
    for (const base of ['/opt', '/usr/local']) {
      for (const name of listDirs(base)) {
        if (/^node[-_v]?\d/.test(name)) add(path.join(base, name, 'bin', 'node'));
      }
    }
    add('node');
  } else {
    addList(process.env.PYTHON_BINS);
    add(process.env.PYTHON_BIN);
    for (const name of listDirs(path.join(home, '.pyenv', 'versions'))) {
      add(path.join(home, '.pyenv', 'versions', name, 'bin', 'python'));
      add(path.join(home, '.pyenv', 'versions', name, 'bin', 'python3'));
    }
    add('python3');
    add('python');
  }
  // PATH上の node / node22 / python3.11 等も拾う
  const pattern = kind === 'node' ? /^node(\d+)?$/ : /^python3(\.\d+)?$/;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (pattern.test(name)) add(path.join(dir, name));
    }
  }
  return bins.slice(0, 60);
}

function probeRuntime(kind, bin) {
  // 現在動いているNodeはバージョンが分かっているのでspawnしない
  if (kind === 'node' && bin === process.execPath) {
    const version = parseVersion(process.versions.node);
    return {
      id: `node-${process.versions.node}`,
      kind,
      bin,
      version: process.versions.node,
      major: version.major,
      minor: version.minor,
      patch: version.patch,
      label: `Node.js ${process.versions.node}`,
    };
  }
  try {
    const result = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    const text = `${result.stdout || ''}${result.stderr || ''}`.trim();
    if (result.status !== 0) return null;
    if (kind === 'python' && !/Python\s+3\./.test(text)) return null;
    const version = parseVersion(text);
    if (!version) return null;
    return {
      id: `${kind}-${version.major}.${version.minor}.${version.patch}`,
      kind,
      bin,
      version: `${version.major}.${version.minor}.${version.patch}`,
      major: version.major,
      minor: version.minor,
      patch: version.patch,
      label: kind === 'node' ? `Node.js ${version.major}.${version.minor}.${version.patch}` : `Python ${version.major}.${version.minor}.${version.patch}`,
    };
  } catch {
    return null;
  }
}

let runtimesCache = null;
function discoverRuntimes() {
  if (runtimesCache) return runtimesCache;
  const found = { node: [], python: [] };
  for (const kind of ['node', 'python']) {
    const seenVersions = new Set();
    const seenRealPaths = new Set();
    for (const bin of candidateBins(kind)) {
      // 同じ実体の二重プローブを避ける（/usr/bin/node と node 等）
      let real = bin;
      try { real = fs.realpathSync(bin); } catch { /* PATH解決はspawnに任せる */ }
      if (seenRealPaths.has(real)) continue;
      seenRealPaths.add(real);
      const runtime = probeRuntime(kind, bin);
      if (!runtime || seenVersions.has(runtime.version)) continue;
      seenVersions.add(runtime.version);
      found[kind].push(runtime);
    }
    found[kind].sort(compareVersions);
  }
  runtimesCache = found;
  return found;
}

/** ページ表示用: 使えるバージョンと、既知だが未インストールのバージョン */
function runtimeCatalog() {
  const found = discoverRuntimes();
  const nodeKnown = KNOWN_NODE_MAJORS.map((major) => {
    const hit = found.node.find((r) => r.major === major);
    return {
      id: `node-${major}`,
      label: `Node.js ${major}.x`,
      available: Boolean(hit),
      version: hit ? hit.version : null,
    };
  });
  const pythonKnown = KNOWN_PYTHON_MINORS.map((minorLabel) => {
    const [major, minor] = minorLabel.split('.').map(Number);
    const hit = found.python.find((r) => r.major === major && r.minor === minor);
    return {
      id: `python-${minorLabel}`,
      label: `Python ${minorLabel}.x`,
      available: Boolean(hit),
      version: hit ? hit.version : null,
    };
  });
  const pub = (r) => ({ id: r.id, label: r.label, version: r.version });
  return {
    node: {
      current: process.versions.node,
      available: found.node.map(pub),
      known: nodeKnown,
    },
    python: {
      current: found.python.length ? found.python[0].version : null,
      available: found.python.map(pub),
      known: pythonKnown,
    },
  };
}

/**
 * 選択値（'auto' / 'node-22' / 'node-22.14.0' / 'python-3.11' 等）から
 * 実際に使うランタイムを決める。見つからなければ {error}。
 */
function resolveRuntime(kind, selection) {
  const found = discoverRuntimes()[kind];
  const label = kind === 'node' ? 'Node.js' : 'Python';
  if (!found.length) {
    return {
      error: kind === 'python'
        ? 'この環境にはPython（python3）が見つからないため、Pythonファイルを実行できません。RenderのNode環境では通常python3が使えますが、見つからない場合は管理者に確認してください'
        : 'この環境にはNode.jsが見つかりません',
    };
  }
  const sel = String(selection || 'auto').trim().toLowerCase();
  if (!sel || sel === 'auto' || sel === 'default') {
    // auto: Nodeは現在のNode、Pythonは見つかった最新
    if (kind === 'node') {
      const current = found.find((r) => r.version === process.versions.node);
      if (current) return { runtime: current };
    }
    return { runtime: found[0] };
  }
  const wanted = sel.replace(new RegExp(`^${kind}-`), '');
  const exact = found.find((r) => r.version === wanted);
  if (exact) return { runtime: exact };
  const parts = wanted.split('.').map(Number);
  if (parts.length === 1 && Number.isFinite(parts[0])) {
    const byMajor = found.find((r) => r.major === parts[0]);
    if (byMajor) return { runtime: byMajor };
  }
  if (parts.length === 2 && parts.every(Number.isFinite)) {
    const byMinor = found.find((r) => r.major === parts[0] && r.minor === parts[1]);
    if (byMinor) return { runtime: byMinor };
  }
  return {
    error: `選択した${label}バージョン（${wanted}）はこの環境にインストールされていません。`
      + `使えるのは ${found.map((r) => r.label).join(' / ')} です。`
      + '別のバージョンを選ぶか、環境にそのバージョンを入れてください'
      + `（環境変数 ${kind === 'node' ? 'NODE_BINS' : 'PYTHON_BINS'} で実行ファイルの場所も指定できます）`,
  };
}

/** 選択値の形式チェック（保存用。未インストールでも保存はできる） */
function normalizeRuntimeSelection(kind, selection) {
  const sel = String(selection || 'auto').trim().toLowerCase();
  if (!sel || sel === 'auto' || sel === 'default') return 'auto';
  const wanted = sel.replace(new RegExp(`^${kind}-`), '');
  if (!/^\d+(\.\d+){0,2}$/.test(wanted)) return null;
  return `${kind}-${wanted}`;
}

let pythonInfoCache = null;
function pythonInfo() {
  if (pythonInfoCache) return pythonInfoCache;
  const resolved = resolveRuntime('python', 'auto');
  pythonInfoCache = resolved.runtime
    ? { available: true, bin: resolved.runtime.bin, version: resolved.runtime.version }
    : { available: false, bin: null, version: null };
  return pythonInfoCache;
}

function checkPythonSyntax(body, selection) {
  const resolved = resolveRuntime('python', selection || 'auto');
  if (!resolved.runtime) return null; // 確認できない場合は起動時のエラー表示に任せる
  try {
    const result = spawnSync(
      resolved.runtime.bin,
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

// ---------- PHP / Ruby / Go ランタイム検出 ----------
// 環境にあれば実行でき、無ければ一覧・起動時に分かりやすく案内する。
// PHP_BIN / RUBY_BIN / GO_BIN で実行ファイルの場所を指定できる。

const EXTRA_RUNTIMES = {
  php: { label: 'PHP', env: 'PHP_BIN', bins: ['php'], versionArgs: ['-v'] },
  ruby: { label: 'Ruby', env: 'RUBY_BIN', bins: ['ruby'], versionArgs: ['-v'] },
  go: { label: 'Go', env: 'GO_BIN', bins: ['go'], versionArgs: ['version'] },
};
const extraRuntimeCache = new Map();

function extraRuntimeInfo(kind) {
  const def = EXTRA_RUNTIMES[kind];
  if (!def) return null;
  if (extraRuntimeCache.has(kind)) return extraRuntimeCache.get(kind);
  let info = {
    kind, label: def.label, available: false, bin: null, version: null,
    message: `この環境には${def.label}が見つからないため、${def.label}ファイルを実行できません。`
      + `環境に${def.label}を入れるか、環境変数 ${def.env} で実行ファイルの場所を指定してください`
      + '（RenderのNode環境には通常入っていません。静的サイト化やNode/Python版も検討してください）',
  };
  const candidates = [process.env[def.env], ...def.bins].filter(Boolean);
  for (const bin of candidates) {
    try {
      const result = spawnSync(bin, def.versionArgs, { encoding: 'utf8', timeout: 5000 });
      const text = `${result.stdout || ''}${result.stderr || ''}`.trim();
      if (result.status !== 0 || !text) continue;
      const version = parseVersion(text);
      info = {
        kind,
        label: def.label,
        available: true,
        bin,
        version: version ? `${version.major}.${version.minor}.${version.patch}` : text.split('\n')[0].slice(0, 60),
        message: null,
      };
      break;
    } catch { /* 次の候補へ */ }
  }
  extraRuntimeCache.set(kind, info);
  return info;
}

function extraRuntimesInfo() {
  return {
    php: extraRuntimeInfo('php'),
    ruby: extraRuntimeInfo('ruby'),
    go: extraRuntimeInfo('go'),
  };
}

/** PHP/Ruby/Goの構文チェック（ランタイムが無い場合はスキップ） */
function checkExtraSyntax(body, type) {
  const info = extraRuntimeInfo(type);
  if (!info || !info.available) return null;
  const ext = type === 'php' ? '.php' : type === 'ruby' ? '.rb' : '.go';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-check-'));
  const file = path.join(dir, `check${ext}`);
  try {
    fs.writeFileSync(file, body, 'utf8');
    const args = type === 'php' ? ['-l', file]
      : type === 'ruby' ? ['-c', file]
        : ['vet', file];
    const result = spawnSync(info.bin, args, {
      encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: dir, GOPATH: path.join(dir, 'gopath'), GOCACHE: path.join(dir, 'gocache') },
    });
    if (result.status === 0) return null;
    // go vet は型エラー等も拾うため、構文エラーらしい場合だけ止める
    const detail = `${result.stdout || ''}${result.stderr || ''}`.trim();
    if (type === 'go' && !/syntax|expected|undefined: main/i.test(detail)) return null;
    return `${info.label}の構文エラーがあります: ${detail.split('\n').slice(-3).join(' ') || '不明なエラー'}`;
  } catch {
    return null;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 無視 */ }
  }
}

// ---------- TypeScript / 構文チェック ----------

/** Nodeの型除去フラグ（使えないバージョンではnull）。versionは対象Nodeのバージョン文字列 */
function tsFlag(ext, version) {
  const [major, minor] = String(version || process.versions.node).split('.').map(Number);
  // .tsx や enum 等は変換モードが必要（Node 22.13+/23.7+ で利用可、24では安定方向）
  if (ext === '.tsx' || ext === '.mts' || ext === '.cts') {
    if (major >= 24 || (major === 23 && minor >= 7) || (major === 22 && minor >= 13)) {
      return '--experimental-transform-types';
    }
    return null;
  }
  if (major >= 24 || (major === 23 && minor >= 6) || (major === 22 && minor >= 6)) {
    return '--experimental-strip-types';
  }
  return null;
}

function checkJsSyntax(body, ext, selection) {
  // ESM/TypeScriptも含め、実ファイルに書いて node --check する（実行はしない）。
  // 選択したNodeバージョンが使えればそのNodeで確認する（古いNode向けの
  // 新しい構文などを早めに知らせるため）。
  // --check は型除去フラグを無視するため、TSは先に型を取り除いてから確認する
  let code = body;
  let checkExt = ext || '.js';
  if (['.ts', '.mts', '.cts', '.tsx'].includes(ext)) {
    const mod = require('module');
    if (typeof mod.stripTypeScriptTypes !== 'function') return null;
    try {
      code = mod.stripTypeScriptTypes(body, { mode: ext === '.tsx' ? 'transform' : 'strip' });
    } catch (err) {
      return `TypeScriptの構文エラーがあります: ${err.message}`;
    }
    checkExt = ext === '.mts' ? '.mjs' : ext === '.cts' ? '.cjs' : '.js';
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-check-'));
  const file = path.join(dir, `check${checkExt}`);
  try {
    fs.writeFileSync(file, code, 'utf8');
    const args = ['--check', file];
    const resolved = resolveRuntime('node', selection || 'auto');
    const bin = resolved.runtime ? resolved.runtime.bin : process.execPath;
    const result = spawnSync(bin, args, {
      encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
    });
    if (result.status === 0) return null;
    const detail = String(result.stderr || '').trim().split('\n')
      .filter((line) => !line.includes('ExperimentalWarning')).slice(-3).join(' ');
    const kind = ['.ts', '.mts', '.cts', '.tsx'].includes(ext) ? 'TypeScript' : 'JavaScript';
    return `${kind}の構文エラーがあります: ${detail || '不明なエラー'}`;
  } catch {
    return null;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 無視 */ }
  }
}

// ---------- Zip展開（外部ライブラリなし・zlibのみ） ----------

/**
 * Zipバッファを検証して [{name, data}] を返す。問題があれば {error}。
 * - Zip Slip防止: 絶対パス・..・ドライブ文字・バックスラッシュ遡上を拒否
 * - シンボリックリンク・実行ファイル拡張子を拒否
 * - ファイル数・各サイズ・合計サイズ上限（展開後サイズで判定＝Zip爆弾対策）
 * - 対応圧縮: 無圧縮(0) / Deflate(8) のみ。暗号化Zipは不可
 */
/** Macで作ったZipに入るメタデータ（__MACOSX配下・.DS_Store・._*）か */
function isMacMetadata(name) {
  const segments = String(name || '').replace(/\\/g, '/').split('/');
  const base = segments[segments.length - 1] || '';
  return segments.includes('__MACOSX') || base === '.DS_Store' || base.startsWith('._');
}

function parseZip(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    return { error: 'Zipファイルとして読み取れませんでした' };
  }
  // End of Central Directory を末尾から探す
  let eocd = -1;
  const minPos = Math.max(0, buffer.length - 22 - 65536);
  for (let i = buffer.length - 22; i >= minPos; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return { error: 'Zipファイルとして読み取れませんでした（壊れている可能性があります）' };
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || cdOffset === 0xffffffff) {
    return { error: 'Zip64形式は未対応です。通常のZipで圧縮し直してください' };
  }
  const entries = [];
  let pos = cdOffset;
  let totalBytes = 0;
  for (let n = 0; n < totalEntries; n += 1) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) {
      return { error: 'Zipファイルが壊れています' };
    }
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const compSize = buffer.readUInt32LE(pos + 20);
    const rawSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const extAttrs = buffer.readUInt32LE(pos + 38);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const rawName = buffer.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    // Macのメタデータ（__MACOSX配下・.DS_Store・._*）は無視して展開する
    // （件数・サイズ上限にも数えない。単一トップフォルダ判定も狂わない）
    if (isMacMetadata(rawName)) continue;
    if (flags & 0x1) return { error: 'パスワード付きZipは未対応です' };
    if (compSize === 0xffffffff || rawSize === 0xffffffff || localOffset === 0xffffffff) {
      return { error: 'Zip64形式は未対応です。通常のZipで圧縮し直してください' };
    }
    const isDir = rawName.endsWith('/');
    // Zip Slip防止: パスを正規化し、脱出するものを拒否
    const normalized = rawName.replace(/\\/g, '/');
    if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)
      || normalized.split('/').some((seg) => seg === '..')) {
      return { error: `Zip内に不正なパスが含まれています: ${rawName}` };
    }
    // シンボリックリンク拒否（Unixファイルタイプ 0o120000）
    const unixMode = extAttrs >>> 16;
    if ((unixMode & 0o170000) === 0o120000) {
      return { error: `Zip内のシンボリックリンクは使えません: ${rawName}` };
    }
    if (isDir) continue;
    const ext = path.posix.extname(normalized).toLowerCase();
    if (BLOCKED_EXTS.has(ext)) {
      return { error: `Zip内に実行ファイルが含まれているためアップロードできません: ${rawName}` };
    }
    if (path.posix.basename(normalized) === '.env') {
      return { error: 'Zip内の .env ファイルは秘密情報保護のためアップロードできません' };
    }
    if (rawSize > MAX_ZIP_FILE_BYTES) {
      return { error: `Zip内のファイルが大きすぎます: ${rawName}（上限${Math.round(MAX_ZIP_FILE_BYTES / 1024 / 1024)}MB）` };
    }
    totalBytes += rawSize;
    if (totalBytes > MAX_ZIP_TOTAL_BYTES) {
      return { error: `Zipの展開後サイズが大きすぎます（上限${Math.round(MAX_ZIP_TOTAL_BYTES / 1024 / 1024)}MB）` };
    }
    entries.push({ name: normalized, method, compSize, rawSize, localOffset });
  }
  if (!entries.length) return { error: 'Zip内にファイルがありません' };
  if (entries.length > MAX_ZIP_FILES) {
    return { error: `Zip内のファイルが多すぎます（上限${MAX_ZIP_FILES}件）` };
  }

  const files = [];
  for (const entry of entries) {
    const lp = entry.localOffset;
    if (lp + 30 > buffer.length || buffer.readUInt32LE(lp) !== 0x04034b50) {
      return { error: 'Zipファイルが壊れています' };
    }
    const localNameLen = buffer.readUInt16LE(lp + 26);
    const localExtraLen = buffer.readUInt16LE(lp + 28);
    const dataStart = lp + 30 + localNameLen + localExtraLen;
    const comp = buffer.subarray(dataStart, dataStart + entry.compSize);
    if (comp.length !== entry.compSize) return { error: 'Zipファイルが壊れています' };
    let data;
    try {
      if (entry.method === 0) data = Buffer.from(comp);
      else if (entry.method === 8) {
        data = zlib.inflateRawSync(comp, { maxOutputLength: MAX_ZIP_FILE_BYTES + 1 });
      } else {
        return { error: `未対応のZip圧縮方式です（${entry.name}）。通常のZipで圧縮し直してください` };
      }
    } catch {
      return { error: `Zipを展開できませんでした: ${entry.name}` };
    }
    if (data.length !== entry.rawSize) return { error: 'Zipファイルが壊れています' };
    files.push({ name: entry.name, data });
  }
  return { files, totalBytes };
}

// ---------- フレームワーク / ビルド検出（React・Vue等） ----------
//
// package.json の依存と scripts.build からフレームワークを検出する。
// ビルドは既知のコマンド（vite build 等）だけ許可し、シェル演算子を
// 含む任意コマンドは実行しない（package.json経由の任意実行防止）。
// ビルド成果物（dist/build/out）は静的サイトとして配信する。

const FRAMEWORK_DEFS = [
  { id: 'next', label: 'Next.js', deps: ['next'], output: 'out' },
  { id: 'nuxt', label: 'Nuxt', deps: ['nuxt'], output: '.output/public' },
  { id: 'angular', label: 'Angular', deps: ['@angular/core'], output: 'dist' },
  { id: 'svelte', label: 'Svelte / SvelteKit', deps: ['svelte', '@sveltejs/kit'], output: 'build' },
  { id: 'astro', label: 'Astro', deps: ['astro'], output: 'dist' },
  { id: 'vue', label: 'Vue', deps: ['vue', '@vue/cli-service'], output: 'dist' },
  { id: 'react', label: 'React', deps: ['react', 'react-scripts'], output: 'build' },
  { id: 'vite', label: 'Vite', deps: ['vite'], output: 'dist' },
  { id: 'parcel', label: 'Parcel', deps: ['parcel'], output: 'dist' },
  { id: 'webpack', label: 'webpack', deps: ['webpack'], output: 'dist' },
];
const BUILD_OUTPUT_DIRS = ['dist', 'build', 'out', '.output/public'];
const SAFE_BUILD_RE = /^(?:vite build|react-scripts build|vue-cli-service build|next build|nuxt build|nuxt generate|astro build|ng build|svelte-kit build|parcel build|webpack(?: --mode production)?|tsc(?: -b)?|rollup -c|esbuild)(?:\s+--?[A-Za-z0-9][\w-]*(?:=[\w./@:-]+)?|\s+[\w./@-]+)*$/;

function validateBuildCommand(command) {
  const cmd = String(command || '').trim().replace(/\s+/g, ' ');
  if (!cmd) return { valid: false, command: null, error: null };
  if (/[;&|><`$\\]|\$\(|&&|\|\|/.test(cmd) || !SAFE_BUILD_RE.test(cmd)) {
    return {
      valid: false,
      command: cmd,
      error: `安全のため、このビルドコマンドは実行できません: ${cmd}`
        + '（vite build / react-scripts build / vue-cli-service build / astro build 等の'
        + '既知コマンドのみ。シェル演算子を含むものは不可。ビルド済みdist/buildフォルダ入りZipならそのまま配信できます）',
    };
  }
  return { valid: true, command: cmd, error: null };
}

function analyzePackageJson(pkg) {
  if (!pkg || typeof pkg !== 'object') return null;
  const deps = {
    ...(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
    ...(pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}),
  };
  const framework = FRAMEWORK_DEFS.find((def) => def.deps.some((d) => deps[d])) || null;
  const buildRaw = pkg.scripts && typeof pkg.scripts.build === 'string'
    ? pkg.scripts.build : null;
  const build = buildRaw ? validateBuildCommand(buildRaw) : null;
  // React+Viteのようにviteがあれば出力はdist（react-scriptsはbuild）
  let output = framework ? framework.output : 'dist';
  if (deps.vite) output = 'dist';
  if (deps['react-scripts']) output = 'build';
  return {
    framework: framework ? framework.label : null,
    frameworkId: framework ? framework.id : null,
    buildCommand: build ? build.command : null,
    buildValid: Boolean(build && build.valid),
    buildError: build ? build.error : null,
    buildOutput: output,
  };
}

const ENTRY_CANDIDATES = [
  'index.js', 'server.js', 'app.js', 'main.js',
  'index.mjs', 'server.mjs', 'app.mjs', 'main.mjs',
  'index.cjs', 'server.cjs', 'main.cjs',
  'index.ts', 'server.ts', 'app.ts', 'main.ts',
  'index.mts', 'main.mts', 'index.tsx', 'main.tsx',
  'main.py', 'app.py', 'server.py', 'index.py',
  'index.php', 'main.php', 'app.php',
  'main.rb', 'app.rb', 'server.rb', 'index.rb',
  'main.go', 'app.go', 'server.go',
  // ビルド済み成果物をソースのindex.htmlより優先する
  'dist/index.html', 'build/index.html', 'out/index.html', '.output/public/index.html',
  'index.html', 'index.htm', 'public/index.html',
];

function entryTypeOf(fileName) {
  const info = typeOfName(fileName);
  return info ? info.type : null;
}

/**
 * Zip内ファイル一覧からルートとエントリーポイントを決める。
 * 戻り値: {root, entry, entryType, framework, buildCommand, buildValid,
 *          buildError, buildOutput} または {error}
 * - React/Vue等で scripts.build がある場合は、ビルド成果物
 *   （dist/index.html等）を入口にする（未ビルドなら起動前にビルド）
 * - ビルド済み成果物入りZipはそのまま静的サイトとして配信する
 */
function detectZipEntry(files) {
  const names = files.map((f) => f.name);
  let root = '';
  const tops = new Set(names.map((n) => n.split('/')[0]));
  if (tops.size === 1 && names.every((n) => n.includes('/'))) {
    root = `${[...tops][0]}/`;
  }
  const rel = (n) => (root && n.startsWith(root) ? n.slice(root.length) : n);
  const relSet = new Set(names.map(rel));
  const withBuild = (detected, analysis) => ({
    ...detected,
    framework: analysis ? analysis.framework : null,
    buildCommand: analysis ? analysis.buildCommand : null,
    buildValid: Boolean(analysis && analysis.buildValid),
    buildError: analysis ? analysis.buildError : null,
    buildOutput: analysis ? analysis.buildOutput : null,
  });

  // package.json の解析（フレームワーク・ビルド・main/start）
  let pkg = null;
  let analysis = null;
  const pkgName = names.find((n) => rel(n) === 'package.json');
  if (pkgName) {
    try {
      pkg = JSON.parse(files.find((f) => f.name === pkgName).data.toString('utf8'));
      analysis = analyzePackageJson(pkg);
    } catch { /* package.jsonが壊れていれば候補探索へ */ }
  }
  const builtEntry = BUILD_OUTPUT_DIRS
    .map((dir) => `${dir}/index.html`)
    .find((cand) => relSet.has(cand))
    || [...relSet].find((n) => /^dist\/[^/]+\/browser\/index\.html$/.test(n))
    || null;
  const hasSourceEntry = [...relSet].some((n) => /^(?:src\/)?(?:main|index|App)\.(?:jsx|tsx|vue|svelte|astro|js|ts)$/.test(n))
    || relSet.has('index.html');

  if (pkg) {
    const candidates = [];
    if (typeof pkg.main === 'string') candidates.push(pkg.main);
    const start = pkg.scripts && typeof pkg.scripts.start === 'string' ? pkg.scripts.start : '';
    const startMatch = start.match(/\b(?:node|python3?|php|ruby|go run)\s+(?:--\S+\s+)*([^\s;&|]+\.(?:js|mjs|cjs|ts|mts|cts|tsx|py|php|rb|go))\b/);
    if (startMatch) candidates.push(startMatch[1]);
    for (const cand of candidates) {
      const clean = cand.replace(/^\.\//, '');
      // ビルド対象サイトの main（src/main.jsx等）はサーバー入口ではない
      if (analysis && analysis.buildCommand && /\.(?:jsx|tsx|vue|svelte|astro)$/.test(clean)) continue;
      if (relSet.has(clean) && entryTypeOf(clean) && entryTypeOf(clean) !== 'component') {
        return withBuild({ root, entry: clean, entryType: entryTypeOf(clean) }, analysis);
      }
    }
    // フレームワークのビルド対象: 成果物を入口にする（無ければビルドで作る）
    if (analysis && analysis.buildCommand && (analysis.framework || hasSourceEntry)) {
      const entry = builtEntry || `${analysis.buildOutput}/index.html`;
      return withBuild({ root, entry, entryType: 'html' }, analysis);
    }
  }
  if (builtEntry) {
    return withBuild({ root, entry: builtEntry, entryType: 'html' }, analysis);
  }

  // 静的サイト: ルートindex.htmlが読み込むJS（main.js等）はブラウザ用なので
  // サーバー入口にしない（package.jsonのmain/start指定がある場合は上記で優先済み）
  if (!pkg && relSet.has('index.html')) {
    const htmlFile = files.find((f) => f.name === 'index.html' || f.name.endsWith('/index.html'));
    const html = htmlFile ? htmlFile.data.toString('utf8') : '';
    const browserScripts = new Set(
      [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)]
        .map((m) => m[1].replace(/^\.\//, '').replace(/^\//, '')),
    );
    const serverCand = ENTRY_CANDIDATES.find((cand) => relSet.has(cand)
      && !browserScripts.has(cand) && !cand.endsWith('.html') && !cand.endsWith('.htm'));
    if (!serverCand) {
      return withBuild({ root, entry: 'index.html', entryType: 'html' }, analysis);
    }
  }

  for (const cand of ENTRY_CANDIDATES) {
    if (relSet.has(cand)) return withBuild({ root, entry: cand, entryType: entryTypeOf(cand) }, analysis);
  }
  const rootCode = [...relSet].filter((n) => !n.includes('/')
    && ['javascript', 'typescript', 'python', 'php', 'ruby', 'go', 'html']
      .includes(entryTypeOf(n) || ''));
  if (rootCode.length === 1) {
    return withBuild({ root, entry: rootCode[0], entryType: entryTypeOf(rootCode[0]) }, analysis);
  }
  const nested = [...relSet]
    .filter((n) => ENTRY_CANDIDATES.includes(path.posix.basename(n))
      && !n.startsWith('node_modules/'))
    .sort((a, b) => a.split('/').length - b.split('/').length);
  if (nested.length) {
    return withBuild({ root, entry: nested[0], entryType: entryTypeOf(nested[0]) }, analysis);
  }
  return {
    error: 'Zip内にエントリーポイントが見つかりませんでした'
      + '（index.js / server.js / main.py / app.py / index.php / main.rb / main.go / index.html、'
      + 'React/Vue等は package.json の scripts.build、または package.json の main を入れてください）',
  };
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
      // 旧形式（typeなし）は .js として扱う。公開は既定OFF。
      // 用途（kind）がない旧データはWebサイト用として扱う
      return saved.scripts.map((s) => ({
        ...s,
        type: s.type || 'javascript',
        ext: s.ext || '.js',
        kind: s.kind === 'bot' ? 'bot' : 'web',
        nodeVersion: normalizeRuntimeSelection('node', s.nodeVersion) || 'auto',
        pythonVersion: normalizeRuntimeSelection('python', s.pythonVersion) || 'auto',
        autoRestart: Boolean(s.autoRestart),
        autoInstall: s.autoInstall !== false,
        depsState: s.depsState && typeof s.depsState === 'object' ? s.depsState : {},
        lastInstall: s.lastInstall || null,
        lastInstallLogs: Array.isArray(s.lastInstallLogs) ? s.lastInstallLogs.slice(-MAX_LOG_LINES) : [],
        public: s.kind === 'bot' ? false : Boolean(s.public),
        envVars: s.envVars && typeof s.envVars === 'object' ? s.envVars : {},
      }));
    }
  } catch { /* なければ空 */ }
  return [];
}

let saveMetaTimer = null;
let saveMetaPending = false;

function writeMetaSync() {
  saveMetaPending = false;
  ensureDirs();
  const tmp = `${META_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ scripts }));
  fs.renameSync(tmp, META_FILE);
}

/**
 * メタ保存は短時間にまとめる（起動・停止・ログ保存の連続で
 * 同期書き込みを繰り返さない）。scriptsはモジュール内の最新状態を書く。
 */
function saveMeta() {
  saveMetaPending = true;
  if (saveMetaTimer) return;
  saveMetaTimer = setTimeout(() => {
    saveMetaTimer = null;
    if (!saveMetaPending) return;
    try { writeMetaSync(); } catch { /* 保存失敗は無視（次回に再試行） */ }
  }, 300);
  if (saveMetaTimer.unref) saveMetaTimer.unref();
}

function flushMeta() {
  if (saveMetaTimer) {
    clearTimeout(saveMetaTimer);
    saveMetaTimer = null;
  }
  if (saveMetaPending) {
    try { writeMetaSync(); } catch { /* 無視 */ }
  }
}

process.once('beforeExit', flushMeta);

let scripts = loadMeta(); // [{id, name, type, ext, size, uploadedAt, public, lastLogs, lastExit}]
const running = new Map(); // id -> {child|null, port, static, startedAt, logs, ...}
const installs = new Map(); // id -> 依存インストール実行中 {child, logs, autoStart, ...}
const publicHits = new Map(); // `${ip}:${id}` -> [timestamps]
// プロキシ先（127.0.0.1の子アプリ）への接続を使い回して高速化する。
// keepAliveMsecsを長めにしてアイドル接続を保持し、scheduling:'lifo'で
// 直近使った（温かい）接続から再利用する。Nagle遅延も切って小さい
// レスポンス（API等）の待ち時間を減らす。
const proxyAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 64,
  maxFreeSockets: 32,
  scheduling: 'lifo',
  timeout: 60000,
});
const proxyAgentCreateConnection = proxyAgent.createConnection.bind(proxyAgent);
proxyAgent.createConnection = (...args) => {
  const socket = proxyAgentCreateConnection(...args);
  if (socket && typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
  return socket;
};

// 静的配信キャッシュ: _redirectsの読み直しと、テキスト系ファイルのgzip結果を
// 使い回す（毎リクエストの同期ファイル読み＋圧縮を避ける）
const redirectsCache = new Map(); // serveRoot -> {rules, expiresAt}
const staticGzipCache = new Map(); // filePath -> {etag, gz, bytes}
let staticGzipCacheBytes = 0;
const STATIC_GZIP_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const STATIC_GZIP_TYPES = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.json',
  '.map', '.txt', '.md', '.xml', '.svg', '.csv', '.webmanifest']);

function scriptPath(script) {
  return path.join(FILES_DIR, `${script.id}${script.ext || '.js'}`);
}

function workPath(id) {
  return path.join(WORK_DIR, id);
}

/** Zip展開先（プロジェクトルートはこの配下の script.root） */
function projectPath(id) {
  return path.join(FILES_DIR, id);
}

function projectRootPath(script) {
  return path.join(projectPath(script.id), script.root || '');
}

function findScript(id) {
  return scripts.find((s) => s.id === String(id)) || null;
}

function permissionFlag(version) {
  const [major, minor] = String(version || process.versions.node).split('.').map(Number);
  if (major >= 24 || (major === 23 && minor >= 5)) return '--permission';
  if (major >= 20) return '--experimental-permission';
  return null; // 古いNodeでは権限モデルが使えない
}

/** 用途: 'web'（Webサイト用・公開URL付き） / 'bot'（Bot用・常駐） */
function scriptKind(script) {
  return script && script.kind === 'bot' ? 'bot' : 'web';
}

function kindLimit(kind) {
  return kind === 'bot' ? MAX_RUNNING_BOT : MAX_RUNNING_WEB;
}

function kindRuntimeMs(kind) {
  return kind === 'bot' ? BOT_MAX_RUNTIME_MS : MAX_RUNTIME_MS;
}

function runningCountOfKind(kind) {
  let count = 0;
  for (const entry of running.values()) {
    if (entry.kind === kind) count += 1;
  }
  return count;
}

/** 子プロセスを実際に起動している件数（静的配信は含めない） */
function runningProcessCountOfKind(kind) {
  let count = 0;
  for (const entry of running.values()) {
    if (entry.kind === kind && !entry.static) count += 1;
  }
  return count;
}

function runningStaticCount() {
  let count = 0;
  for (const entry of running.values()) {
    if (entry.static) count += 1;
  }
  return count;
}

/** このスクリプトが実際に使うランタイム種別（静的ならnull） */
function runtimeKindOf(script) {
  const effectiveType = script.type === 'zip' ? script.entryType : script.type;
  if (effectiveType === 'python') return 'python';
  if (effectiveType === 'javascript' || effectiveType === 'typescript') return 'node';
  if (['php', 'ruby', 'go'].includes(effectiveType)) return effectiveType;
  return null;
}

function runtimeSelectionOf(script) {
  const kind = runtimeKindOf(script);
  if (kind === 'node') return script.nodeVersion || 'auto';
  if (kind === 'python') return script.pythonVersion || 'auto';
  return null;
}

const TTS_STATUS_PREFIX = '[TTS_STATUS] ';

/** 読み上げBotの状態通知行を拾う（ログには出さず、一覧の状態パネルへ） */
function consumeTtsStatusLine(entry, line) {
  if (!line.startsWith(TTS_STATUS_PREFIX)) return false;
  try {
    const data = JSON.parse(line.slice(TTS_STATUS_PREFIX.length));
    if (!data || typeof data !== 'object') return true;
    const str = (v, max) => String(v == null ? '' : v).slice(0, max || 120);
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    entry.ttsStatus = {
      version: str(data.version, 20),
      state: ['speaking', 'waiting', 'ready'].includes(data.state) ? data.state : 'ready',
      label: str(data.label, 60) || '✅ 起動中・待機中',
      botName: str(data.botName, 80),
      guildCount: num(data.guildCount) || 0,
      connectedCount: num(data.connectedCount) || 0,
      connected: (Array.isArray(data.connected) ? data.connected : []).slice(0, 10).map((item) => ({
        guild: str(item && item.guild, 80),
        voiceChannel: str(item && item.voiceChannel, 80),
        textChannel: str(item && item.textChannel, 80),
        queue: num(item && item.queue) || 0,
        speaking: Boolean(item && item.speaking),
        current: str(item && item.current, 80),
        dave: {
          protocolVersion: num(item && item.dave && item.dave.protocolVersion),
          canEncrypt: Boolean(item && item.dave && item.dave.canEncrypt),
          sessionReady: Boolean(item && item.dave && item.dave.sessionReady),
        },
      })),
      queueTotal: num(data.queueTotal) || 0,
      speakingCount: num(data.speakingCount) || 0,
      engine: str(data.engine, 30),
      latencyMs: num(data.latencyMs),
      uptimeSec: num(data.uptimeSec),
      slashGuilds: num(data.slashGuilds) || 0,
      ffmpeg: {
        available: Boolean(data.ffmpeg && data.ffmpeg.available),
        source: ['system', 'imageio-ffmpeg'].includes(data.ffmpeg && data.ffmpeg.source)
          ? data.ffmpeg.source : 'none',
      },
      opusLoaded: Boolean(data.opusLoaded),
      naclAvailable: data.naclAvailable !== false,
      versions: {
        discordPy: str(data.versions && data.versions.discordPy, 20),
        davey: str(data.versions && data.versions.davey, 20),
        pynacl: str(data.versions && data.versions.pynacl, 20),
        aiohttp: str(data.versions && data.versions.aiohttp, 20),
      },
      daveyOk: data.daveyOk !== false,
      audio: {
        synthOk: num(data.audio && data.audio.synthOk) || 0,
        synthFail: num(data.audio && data.audio.synthFail) || 0,
        playOk: num(data.audio && data.audio.playOk) || 0,
        playFail: num(data.audio && data.audio.playFail) || 0,
        lastEngine: str(data.audio && data.audio.lastEngine, 30),
        lastAudioBytes: num(data.audio && data.audio.lastAudioBytes) || 0,
        lastFormat: str(data.audio && data.audio.lastFormat, 40),
        lastDurationSec: num(data.audio && data.audio.lastDurationSec),
        lastPackets: num(data.audio && data.audio.lastPackets) || 0,
        lastPlayBytes: num(data.audio && data.audio.lastPlayBytes) || 0,
        lastMode: str(data.audio && data.audio.lastMode, 20),
        lastVolume: num(data.audio && data.audio.lastVolume),
        lastPlaySec: num(data.audio && data.audio.lastPlaySec),
        lastError: str(data.audio && data.audio.lastError, 300),
      },
      event: str(data.event, 40),
      lastMessage: str(data.lastMessage, 200),
      updatedAt: new Date().toISOString(),
    };
  } catch { /* 壊れた通知行は無視（ログにも出さない） */ }
  return true;
}

/** サンプル読み上げBotかどうか（旧版で作られたものも名前・環境変数で判定） */
function isTtsBotScript(script) {
  if (!script) return false;
  if (script.ttsBot) return true;
  const env = script.envVars || {};
  return Boolean(env.DISCORD_TOKEN && env.TTS_ENGINE)
    || /^読み上げBot/.test(String(script.name || ''));
}

function pushLog(entry, text) {
  const lines = String(text).split(/\r?\n/)
    .filter((line) => !consumeTtsStatusLine(entry, line));
  if (!lines.length) return; // 状態通知だけなら最終ログ時刻は進めない
  entry.lastLogAt = Date.now();
  for (const line of lines) {
    if (!line && entry.logs.length && entry.logs[entry.logs.length - 1] === '') continue;
    entry.logs.push(line.slice(0, 1000));
    entry.logChars += Math.min(line.length, 1000) + 1;
  }
  // shift()を繰り返さず、超過分をまとめて落とす（落とす件数は1回の走査で決める）
  if (entry.logs.length > MAX_LOG_LINES || entry.logChars > MAX_LOG_CHARS) {
    let drop = Math.max(0, entry.logs.length - MAX_LOG_LINES);
    let chars = entry.logChars;
    for (let i = 0; i < drop; i += 1) chars -= entry.logs[i].length + 1;
    while (drop < entry.logs.length && chars > MAX_LOG_CHARS) {
      chars -= entry.logs[drop].length + 1;
      drop += 1;
    }
    if (drop > 0) {
      entry.logs.splice(0, drop);
      entry.logChars = Math.max(0, chars);
    }
  }
}

/** 子プロセスの出力チャンク用。途中で切れた行は次チャンクと繋げる */
function pushLogChunk(entry, chunk) {
  const text = (entry.logBuffer || '') + chunk.toString('utf8');
  const lastBreak = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r'));
  if (lastBreak === -1) {
    // 改行なしで長く続く出力はメモリを圧迫しないよう区切って出す
    if (text.length > 4000) {
      entry.logBuffer = '';
      pushLog(entry, text);
    } else {
      entry.logBuffer = text;
      entry.lastLogAt = Date.now();
    }
    return;
  }
  entry.logBuffer = text.slice(lastBreak + 1);
  pushLog(entry, text.slice(0, lastBreak));
}

// ---------- 依存パッケージ（npm / pip）と前提ツール ----------
//
// Zipプロジェクトの package.json（dependencies）と requirements.txt を読み取り、
// プロジェクトフォルダ内だけにインストールする。
// - npm: node_modules/ へ。--ignore-scripts でライフサイクルスクリプトを無効化
// - pip: .venv/ へ。--only-binary=:all: でソースビルド（setup.py実行）を防ぐ
// - file:/git:/URL等の外部参照は拒否し、レジストリのパッケージだけ許可する
// - 選択したNode/Pythonバージョンと連動し、npm/pip/venvの有無や
//   engines / requires-python の不足は画面・ログに表示する

const toolProbeCache = new Map();

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function compareSemver(a, b) {
  const pa = String(a).split('.').map((n) => Number(n) || 0);
  const pb = String(b).split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/** engines / requires-python の簡単な範囲チェック（不明な形式は満たす扱い） */
function satisfiesVersion(version, range) {
  const text = String(range || '').trim();
  if (!text || text === '*' || text.toLowerCase() === 'latest') return true;
  return text.split('||').some((part) => part.trim().split(/\s+/).filter(Boolean).every((token) => {
    const match = token.match(/^(\^|~|>=|<=|>|<|=)?v?(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?$/);
    if (!match) return true; // 解釈できない指定は警告しない
    const [, op = '=', major, minorRaw, patchRaw] = match;
    const minor = minorRaw && !/x|\*/i.test(minorRaw) ? Number(minorRaw) : null;
    const patch = patchRaw && !/x|\*/i.test(patchRaw) ? Number(patchRaw) : null;
    const base = `${major}.${minor || 0}.${patch || 0}`;
    const cmp = compareSemver(version, base);
    if (op === '>=') return cmp >= 0;
    if (op === '>') return cmp > 0;
    if (op === '<=') return cmp <= 0;
    if (op === '<') return cmp < 0;
    if (op === '^') {
      const [vMajor] = String(version).split('.').map(Number);
      return cmp >= 0 && vMajor === Number(major);
    }
    if (op === '~') {
      const [vMajor, vMinor] = String(version).split('.').map(Number);
      return cmp >= 0 && vMajor === Number(major) && (minor === null || vMinor === minor);
    }
    // = / 裸のバージョン（x指定はその桁まで一致）
    const [vMajor, vMinor, vPatch] = String(version).split('.').map(Number);
    if (vMajor !== Number(major)) return false;
    if (minor !== null && vMinor !== minor) return false;
    if (patch !== null && vPatch !== patch) return false;
    return true;
  }));
}

function findInPath(name) {
  if (!name || name.includes('/')) return name;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    try { fs.accessSync(full, fs.constants.X_OK); return full; } catch { /* 次へ */ }
  }
  return name;
}

function probeTool(cacheKey, command, args) {
  if (toolProbeCache.has(cacheKey)) return toolProbeCache.get(cacheKey);
  let result = { available: false, version: null };
  try {
    const run = spawnSync(command, args, { encoding: 'utf8', timeout: 8000 });
    const text = `${run.stdout || ''}${run.stderr || ''}`.trim();
    if (run.status === 0) {
      const version = parseVersion(text) || (text.match(/\d+\.\d+/) || [null])[0];
      result = {
        available: true,
        version: version && typeof version === 'object'
          ? `${version.major}.${version.minor}.${version.patch}` : version,
      };
    }
  } catch { /* 使えない */ }
  toolProbeCache.set(cacheKey, result);
  return result;
}

/** 選択したNodeで使えるnpm（同梱npm-cli.jsをそのNodeで実行するのが最優先） */
function npmToolFor(nodeRuntime) {
  if (!nodeRuntime) {
    return { available: false, label: 'npm', message: 'Node.jsが見つからないためnpmも使えません' };
  }
  const binDir = path.dirname(nodeRuntime.bin);
  const cli = path.join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const candidates = [];
  if (fs.existsSync(cli)) candidates.push({ command: nodeRuntime.bin, prefixArgs: [cli] });
  const adjacent = path.join(binDir, 'npm');
  if (fs.existsSync(adjacent)) candidates.push({ command: adjacent, prefixArgs: [] });
  candidates.push({ command: findInPath('npm'), prefixArgs: [] });
  for (const cand of candidates) {
    const probe = probeTool(
      `npm:${cand.command}:${cand.prefixArgs.join(' ')}`,
      cand.command,
      [...cand.prefixArgs, '--version'],
    );
    if (probe.available) {
      return {
        available: true,
        label: `npm ${probe.version || ''}`.trim(),
        version: probe.version,
        command: cand.command,
        prefixArgs: cand.prefixArgs,
      };
    }
  }
  return {
    available: false,
    label: 'npm',
    message: `選択したNode（${nodeRuntime.label}）で使えるnpmが見つかりません。`
      + 'Node.js公式配布版（npm同梱）を入れるか、別のNodeバージョンを選んでください',
  };
}

/** 選択したPythonで pip / venv が使えるか */
function pythonToolFor(pyRuntime) {
  if (!pyRuntime) {
    return { available: false, label: 'pip / venv', message: 'Pythonが見つからないためpipも使えません' };
  }
  const pip = probeTool(`pip:${pyRuntime.bin}`, pyRuntime.bin, ['-m', 'pip', '--version']);
  const venv = probeTool(
    `venv:${pyRuntime.bin}`, pyRuntime.bin,
    ['-c', 'import venv, ensurepip; print("1.0.0")'],
  );
  if (pip.available && venv.available) {
    return {
      available: true,
      label: `pip ${pip.version || ''} / venv`.trim(),
      version: pip.version,
    };
  }
  const missing = [!pip.available && 'pip', !venv.available && 'venv（ensurepip）']
    .filter(Boolean).join(' と ');
  return {
    available: false,
    label: 'pip / venv',
    message: `選択したPython（${pyRuntime.label}）で ${missing} が使えません。`
      + 'pip/venv入りのPythonを入れるか、別のPythonバージョンを選んでください'
      + '（Debian/Ubuntuでは python3-pip / python3-venv パッケージが必要です）',
  };
}

/** 読み上げBot等で要る ffmpeg / ffprobe の有無（前提ツール表示用） */
let mediaToolsCache = null;
function mediaToolsInfo() {
  if (mediaToolsCache) return mediaToolsCache;
  const ffmpeg = probeTool('ffmpeg', findInPath('ffmpeg'), ['-version']);
  const ffprobe = probeTool('ffprobe', findInPath('ffprobe'), ['-version']);
  mediaToolsCache = {
    ffmpeg: { available: ffmpeg.available, version: ffmpeg.version },
    ffprobe: { available: ffprobe.available, version: ffprobe.version },
    message: ffmpeg.available
      ? null
      : 'この環境のシステムにはffmpegが見つかりません。サンプル読み上げBotは同梱版'
        + '（imageio-ffmpeg）で再生できますが、それ以外のボイスBotは再生できない場合があります。'
        + '読み上げBotで音が出ない場合は、/runnerで再作成して依存を入れ直し、'
        + '一覧の状態パネルでffmpeg・合成成功/失敗を確認してください',
  };
  return mediaToolsCache;
}

function readTextIfExists(filePath, maxBytes = 256 * 1024) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const NPM_BAD_SPEC_RE = /^(?:file|link|workspace|portal|catalog|git|git\+|github|gitlab|bitbucket|https?|ftp):/i;

function parseNpmDeps(rootDir, script) {
  const pkgPath = path.join(rootDir, 'package.json');
  const raw = readTextIfExists(pkgPath);
  if (raw === null) return null;
  let pkg;
  try {
    pkg = JSON.parse(raw);
  } catch (err) {
    return { present: true, error: `package.json の形式エラー: ${err.message}`, packages: [] };
  }
  const analysis = analyzePackageJson(pkg);
  const includeDev = Boolean(analysis && analysis.buildCommand);
  const deps = {
    ...(pkg && typeof pkg.dependencies === 'object' && pkg.dependencies
      ? pkg.dependencies : {}),
    // ビルド対象サイト（React/Vue等）はvite等のdevDependenciesも必要
    ...(includeDev && pkg.devDependencies && typeof pkg.devDependencies === 'object'
      ? pkg.devDependencies : {}),
  };
  const packages = Object.entries(deps).map(([name, spec]) => ({
    name, spec: String(spec),
  })).sort((a, b) => a.name.localeCompare(b.name));
  const devCount = pkg && typeof pkg.devDependencies === 'object' && pkg.devDependencies
    ? Object.keys(pkg.devDependencies).length : 0;
  const errors = [];
  if (packages.length > MAX_DEPS_PACKAGES) {
    errors.push(`dependenciesが多すぎます（上限${MAX_DEPS_PACKAGES}件）`);
  }
  for (const { name, spec } of packages) {
    if (!NPM_NAME_RE.test(name) || name.length > 214) {
      errors.push(`不正なパッケージ名です: ${name}`);
    } else if (!spec || spec.length > 200 || NPM_BAD_SPEC_RE.test(spec.trim())
      || /[/\\]/.test(spec.trim().replace(/^npm:/, ''))) {
      errors.push(`安全のため使えない指定です: ${name}: ${spec}`
        + '（file:/git:/URL指定は不可。npmレジストリのバージョン範囲だけ使えます）');
    }
  }
  const resolved = resolveRuntime('node', script.nodeVersion || 'auto');
  const warnings = [];
  const enginesNode = pkg && pkg.engines && typeof pkg.engines.node === 'string'
    ? pkg.engines.node : null;
  if (enginesNode && resolved.runtime
    && !satisfiesVersion(resolved.runtime.version, enginesNode)) {
    warnings.push(`package.json の engines.node（${enginesNode}）を、選択中の`
      + `${resolved.runtime.label} が満たしていません。動かない場合はNodeバージョンを変えてください`);
  }
  if (devCount > 0 && !includeDev) {
    warnings.push(`devDependencies（${devCount}件）はインストールしません（Bot実行に必要なものは dependencies に入れてください）`);
  }
  if (includeDev) {
    warnings.push('ビルド対象サイトのため devDependencies もインストールします（vite等）');
  }
  const hash = sha256(JSON.stringify({
    deps: packages,
    includeDev,
    node: resolved.runtime ? resolved.runtime.version : (script.nodeVersion || 'auto'),
  }));
  const installedDir = path.join(rootDir, 'node_modules');
  const state = (script.depsState && script.depsState.npm) || {};
  const installed = packages.length === 0
    || (state.hash === hash && fs.existsSync(installedDir));
  return {
    present: true,
    manifest: 'package.json',
    packages,
    count: packages.length,
    hash,
    installed,
    needsInstall: packages.length > 0 && !installed,
    error: errors.length ? errors.join(' / ') : null,
    warnings,
    tool: packages.length ? npmToolFor(resolved.runtime) : null,
    runtimeLabel: resolved.runtime ? resolved.runtime.label : null,
    runtimeError: resolved.error || null,
    installedAt: state.installedAt || null,
    includeDev,
    analysis,
  };
}

function parsePipDeps(rootDir, script) {
  const reqPath = path.join(rootDir, 'requirements.txt');
  const raw = readTextIfExists(reqPath);
  if (raw === null) return null;
  const packages = [];
  const errors = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('-')) {
      errors.push(`requirements.txt のオプション行は使えません: ${line}`);
      continue;
    }
    if (/(?:https?|git|hg|svn|bzr|file):\/\//i.test(line) || /\s@\s/.test(line)
      || /^[./~]/.test(line) || line.includes('\\')) {
      errors.push(`安全のため使えない指定です: ${line}`
        + '（URL/VCS/ローカルパス指定は不可。PyPIのパッケージ名とバージョンだけ使えます）');
      continue;
    }
    const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]+\])?\s*(.*)$/);
    if (!match) {
      errors.push(`requirements.txt の形式が正しくありません: ${line}`);
      continue;
    }
    packages.push({ name: match[1], spec: (match[3] || '').trim() || '(指定なし)' });
  }
  if (packages.length > MAX_DEPS_PACKAGES) {
    errors.push(`requirements.txt のパッケージが多すぎます（上限${MAX_DEPS_PACKAGES}件）`);
  }
  const resolved = resolveRuntime('python', script.pythonVersion || 'auto');
  const warnings = [];
  const pyproject = readTextIfExists(path.join(rootDir, 'pyproject.toml'));
  const requiresPython = pyproject
    ? (pyproject.match(/requires-python\s*=\s*["']([^"']+)["']/) || [])[1] : null;
  if (requiresPython && resolved.runtime
    && !satisfiesVersion(resolved.runtime.version, requiresPython)) {
    warnings.push(`pyproject.toml の requires-python（${requiresPython}）を、選択中の`
      + `${resolved.runtime.label} が満たしていません。動かない場合はPythonバージョンを変えてください`);
  }
  if (packages.some((pkg) => /^(discord\.py|discord)$/i.test(pkg.name))) {
    warnings.push('discord.py[voice]等のボイス機能にはffmpegも必要です（システムに無い場合は'
      + 'imageio-ffmpegをrequirements.txtに入れると同梱バイナリで再生できます。'
      + 'libopusが無い環境ではffmpegでOpus変換して再生する方式が確実です。'
      + 'DAVE（ボイスE2EE）用にdaveyも必要ですが、davey 0.2系＋discord.py 2.7.1は'
      + '発言マークだけ出て無音になるため、requirements.txtで davey>=0.1.6,<0.2 に'
      + '固定してください）。'
      + 'VOICEVOXを使う場合はVOICEVOXエンジン（127.0.0.1:50021等）が別途動いている必要があります。'
      + 'このサーバー内ではVOICEVOXは起動しないため、外部サーバーのURLを環境変数VOICEVOX_URLで渡すか、'
      + 'gTTS等の無料TTSへの切り替えを検討してください');
  }
  const hash = sha256(JSON.stringify({
    req: raw.replace(/\r\n/g, '\n').trim(),
    python: resolved.runtime ? resolved.runtime.version : (script.pythonVersion || 'auto'),
  }));
  const venvPython = path.join(rootDir, '.venv', 'bin', 'python');
  const state = (script.depsState && script.depsState.pip) || {};
  const installed = packages.length === 0
    || (state.hash === hash && fs.existsSync(venvPython));
  return {
    present: true,
    manifest: 'requirements.txt',
    packages,
    count: packages.length,
    hash,
    installed,
    needsInstall: packages.length > 0 && !installed,
    error: errors.length ? errors.join(' / ') : null,
    warnings,
    tool: packages.length ? pythonToolFor(resolved.runtime) : null,
    runtimeLabel: resolved.runtime ? resolved.runtime.label : null,
    runtimeError: resolved.error || null,
    installedAt: state.installedAt || null,
  };
}

/** ビルド対象サイトの状態（React/Vue等。成果物が無ければ要ビルド） */
function buildInfo(rootDir, script, npm) {
  const analysis = npm && npm.analysis ? npm.analysis : null;
  // アップロード時に検出した情報も使う（package.json編集後の再判定用）
  const command = analysis ? analysis.buildCommand : (script.buildCommand || null);
  if (!command) return null;
  const output = (analysis && analysis.buildOutput) || script.buildOutput || 'dist';
  const entry = script.entry && script.entry.startsWith(`${output}/`)
    ? script.entry : `${output}/index.html`;
  const outputExists = fs.existsSync(path.join(rootDir, entry));
  const state = (script.depsState && script.depsState.build) || {};
  // ソース側ファイルの更新でビルドし直しが必要か（簡易ハッシュ）
  const hashParts = [command, output];
  for (const name of ['package.json', 'index.html', 'vite.config.js', 'vite.config.ts']) {
    try {
      const stat = fs.statSync(path.join(rootDir, name));
      hashParts.push(`${name}:${stat.mtimeMs}:${stat.size}`);
    } catch { hashParts.push(`${name}:none`); }
  }
  const hash = sha256(hashParts.join('|'));
  const built = outputExists && !script.buildStale
    && (!state.hash || state.hash === hash);
  const valid = analysis ? analysis.buildValid : Boolean(script.buildValid);
  return {
    present: true,
    framework: (analysis && analysis.framework) || script.framework || null,
    command,
    valid,
    error: analysis ? analysis.buildError : (script.buildError || null),
    output,
    entry,
    built,
    needsBuild: valid && !built,
    hash,
    builtAt: state.builtAt || null,
  };
}

const depsInfoCache = new Map(); // scriptId -> {signature, info}

function depsSignature(script) {
  if (!script || script.type !== 'zip') return 'non-zip';
  const rootDir = projectRootPath(script);
  const parts = [
    script.nodeVersion || 'auto',
    script.pythonVersion || 'auto',
    script.autoInstall !== false ? 'auto' : 'manual',
    JSON.stringify(script.depsState || {}),
    JSON.stringify(script.lastInstall || null),
    String((script.lastInstallLogs || []).length),
  ];
  for (const name of ['package.json', 'requirements.txt', 'pyproject.toml']) {
    try {
      const stat = fs.statSync(path.join(rootDir, name));
      parts.push(`${name}:${stat.mtimeMs}:${stat.size}`);
    } catch {
      parts.push(`${name}:none`);
    }
  }
  parts.push(fs.existsSync(path.join(rootDir, 'node_modules')) ? 'nm:1' : 'nm:0');
  parts.push(fs.existsSync(path.join(rootDir, '.venv', 'bin', 'python')) ? 'venv:1' : 'venv:0');
  parts.push(script.buildStale ? 'buildStale:1' : 'buildStale:0');
  for (const dir of BUILD_OUTPUT_DIRS) {
    parts.push(fs.existsSync(path.join(rootDir, dir, 'index.html')) ? `${dir}:1` : `${dir}:0`);
  }
  return parts.join('|');
}

/** 依存パッケージの状態（画面表示・起動前チェック用） */
function depsInfo(script) {
  // 一覧の自動更新（5秒ごと）でマニフェストを読み直さないよう、
  // ファイルの更新時刻等が変わるまで結果を使い回す。
  // インストール中はログが動くのでキャッシュしない。
  if (script && script.type === 'zip' && !installs.has(script.id)) {
    const signature = depsSignature(script);
    const cached = depsInfoCache.get(script.id);
    if (cached && cached.signature === signature) return cached.info;
    const info = depsInfoUncached(script);
    if (depsInfoCache.size > 200) depsInfoCache.clear();
    depsInfoCache.set(script.id, { signature, info });
    return info;
  }
  return depsInfoUncached(script);
}

function depsInfoUncached(script) {
  const empty = {
    present: false, needsInstall: false, needsBuild: false, error: null, warnings: [],
    npm: null, pip: null, build: null, installing: null,
    autoInstall: script.autoInstall !== false,
    lastInstall: script.lastInstall || null,
    installLogs: script.lastInstallLogs || [],
    mediaTools: mediaToolsInfo(),
  };
  if (!script || script.type !== 'zip') return empty;
  const rootDir = projectRootPath(script);
  const npm = parseNpmDeps(rootDir, script);
  const pip = parsePipDeps(rootDir, script);
  const build = buildInfo(rootDir, script, npm);
  const parts = [npm, pip].filter(Boolean);
  const entry = installs.get(script.id);
  return {
    present: parts.some((p) => p.count > 0) || Boolean(build),
    needsInstall: parts.some((p) => p.needsInstall && !p.error)
      || Boolean(build && build.needsBuild && !build.error),
    needsBuild: Boolean(build && build.needsBuild),
    error: [...parts.map((p) => p.error), build ? build.error : null]
      .filter(Boolean).join(' / ') || null,
    warnings: parts.flatMap((p) => p.warnings || []),
    npm,
    pip,
    build,
    installing: entry ? {
      startedAt: new Date(entry.startedAt).toISOString(),
      autoStart: Boolean(entry.autoStart),
      cancelling: Boolean(entry.cancelling),
    } : null,
    autoInstall: script.autoInstall !== false,
    lastInstall: script.lastInstall || null,
    installLogs: entry ? entry.logs.slice(-MAX_LOG_LINES) : (script.lastInstallLogs || []),
    mediaTools: mediaToolsInfo(),
  };
}

function directorySize(dir, cap) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        try { total += fs.statSync(full).size; } catch { /* 無視 */ }
        if (total > cap) return total;
      }
    }
  }
  return total;
}

function installEnv(script, extraPathDir) {
  const work = workPath(script.id);
  fs.mkdirSync(path.join(work, 'tmp'), { recursive: true });
  const pathDirs = [extraPathDir, '/usr/local/bin', '/usr/bin', '/bin']
    .filter(Boolean);
  const env = {
    PATH: [...new Set(pathDirs)].join(path.delimiter),
    HOME: work,
    TMPDIR: path.join(work, 'tmp'),
    LANG: 'C.UTF-8',
    TZ: process.env.TZ || 'Asia/Tokyo',
    CI: 'true',
  };
  // プロキシ経由でしか外に出られない環境でもレジストリへ届くよう、
  // インストール用ツール（npm/pip）にだけプロキシ・CA設定を引き継ぐ。
  // アップロードコード本体には渡さない。秘密情報（トークン等）は含めない
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'no_proxy',
    'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

/** インストールの1ステップを実行し、ログへ流す。失敗時は {error} */
function runInstallStep(script, entry, label, command, args, cwd, env) {
  return new Promise((resolve) => {
    pushLog(entry, `[install] ${label}`);
    let child;
    try {
      child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ error: `${label} を開始できませんでした: ${err.message}` });
      return;
    }
    entry.child = child;
    const timer = setTimeout(() => {
      entry.timedOut = true;
      pushLog(entry, `[install] 時間上限（${Math.round(INSTALL_TIMEOUT_MS / 60000)}分）に達したため中止します`);
      try { child.kill('SIGTERM'); } catch { /* 終了済み */ }
      setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 終了済み */ } }, 5000).unref();
    }, Math.max(1000, entry.deadlineAt - Date.now()));
    timer.unref();
    const onData = (chunk) => {
      entry.outputBytes += chunk.length;
      pushLog(entry, chunk.toString('utf8'));
      if (entry.outputBytes > MAX_INSTALL_OUTPUT_BYTES && !entry.cancelling) {
        entry.cancelling = true;
        pushLog(entry, '[install] ログ出力が多すぎるため中止します');
        try { child.kill('SIGTERM'); } catch { /* 終了済み */ }
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => {
      clearTimeout(timer);
      entry.child = null;
      resolve({ error: `${label} に失敗しました: ${err.message}` });
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      entry.child = null;
      if (entry.cancelling) {
        resolve({ error: entry.timedOut
          ? `インストールが時間上限（${Math.round(INSTALL_TIMEOUT_MS / 60000)}分）を超えたため中止しました。`
            + 'パッケージを減らすか、環境変数 SCRIPT_INSTALL_TIMEOUT_MINUTES を大きくしてください'
          : 'インストールを中止しました' });
      } else if (code === 0) {
        resolve({});
      } else {
        resolve({
          error: `${label} に失敗しました（終了コード ${code}${signal ? ` / ${signal}` : ''}）。`
            + '上のログを確認してください（パッケージ名・バージョン・ネットワーク接続など）',
        });
      }
    });
  });
}

async function performInstall(script, entry, snapshot) {
  const rootDir = projectRootPath(script);
  const work = workPath(script.id);
  fs.mkdirSync(work, { recursive: true });
  let failure = null;
  try {
    for (const warning of snapshot.warnings || []) {
      pushLog(entry, `[install] ⚠️ ${warning}`);
    }
    // --- npm ---
    if (!failure && snapshot.npm && snapshot.npm.needsInstall) {
      const resolved = resolveRuntime('node', script.nodeVersion || 'auto');
      const tool = snapshot.npm.tool;
      pushLog(entry, `[install] 📦 npm: ${snapshot.npm.packages.map((p) => `${p.name}@${p.spec}`).join(', ')}`);
      pushLog(entry, `[install] 前提ツール: ${resolved.runtime.label} / ${tool.label}`
        + '（--ignore-scripts: インストール時のスクリプトは実行しません）');
      const result = await runInstallStep(
        script, entry, 'npm install を実行中…',
        tool.command,
        [...tool.prefixArgs, 'install', '--ignore-scripts', '--no-audit',
          '--no-fund',
          ...(snapshot.npm.includeDev ? [] : ['--omit=dev']),
          '--loglevel=warn', '--no-progress', '--prefer-offline'],
        rootDir,
        {
          ...installEnv(script, path.dirname(resolved.runtime.bin)),
          // キャッシュはスクリプト間で共有し、2回目以降のインストールを速くする
          npm_config_cache: path.join(BASE_DIR, '.npm-cache'),
          npm_config_ignore_scripts: 'true',
          npm_config_audit: 'false',
          npm_config_fund: 'false',
        },
      );
      if (result.error) failure = result.error;
      else {
        const size = directorySize(path.join(rootDir, 'node_modules'), DEPS_MAX_BYTES);
        if (size > DEPS_MAX_BYTES) {
          try { fs.rmSync(path.join(rootDir, 'node_modules'), { recursive: true, force: true }); } catch { /* 無視 */ }
          failure = `インストール後のサイズが上限（${Math.round(DEPS_MAX_BYTES / 1024 / 1024)}MB）を超えたため削除しました。`
            + 'パッケージを減らすか、環境変数 SCRIPT_DEPS_MAX_MB を大きくしてください';
        } else {
          script.depsState = {
            ...(script.depsState || {}),
            npm: { hash: snapshot.npm.hash, installedAt: new Date().toISOString() },
          };
          pushLog(entry, `[install] ✅ npmインストール完了（node_modules 約${Math.max(1, Math.round(size / 1024 / 1024))}MB）`);
        }
      }
    }
    // --- pip ---
    if (!failure && snapshot.pip && snapshot.pip.needsInstall) {
      const resolved = resolveRuntime('python', script.pythonVersion || 'auto');
      const venvDir = path.join(rootDir, '.venv');
      const venvPython = path.join(venvDir, 'bin', 'python');
      pushLog(entry, `[install] 🐍 pip: ${snapshot.pip.packages.map((p) => `${p.name}${p.spec === '(指定なし)' ? '' : p.spec}`).join(', ')}`);
      pushLog(entry, `[install] 前提ツール: ${resolved.runtime.label} / ${snapshot.pip.tool.label}`
        + '（.venv内のみ・--only-binary: ソースビルドはしません）');
      let result = await runInstallStep(
        script, entry, 'Python仮想環境（.venv）を作成中…',
        findInPath(resolved.runtime.bin),
        ['-m', 'venv', '--clear', venvDir],
        rootDir,
        { ...installEnv(script, path.dirname(resolved.runtime.bin)), PYTHONNOUSERSITE: '1' },
      );
      if (!result.error) {
        result = await runInstallStep(
          script, entry, 'pip install を実行中…',
          venvPython,
          ['-m', 'pip', 'install', '--disable-pip-version-check',
            '--cache-dir', path.join(BASE_DIR, '.pip-cache'),
            '--no-input', '--only-binary=:all:', '-r', path.join(rootDir, 'requirements.txt')],
          rootDir,
          {
            ...installEnv(script, path.join(venvDir, 'bin')),
            PYTHONNOUSERSITE: '1',
            PIP_DISABLE_PIP_VERSION_CHECK: '1',
          },
        );
      }
      if (result.error) {
        failure = result.error
          + '（安全のためwheelのみ許可しています。ソース配布のみのパッケージや、'
          + 'このPythonバージョン向けwheelが無いバージョンは入りません。'
          + 'wheelがあるバージョンを指定するか、Pythonバージョンを変えてください。'
          + 'discord.py[voice]・gTTS・aiohttp等は通常wheelで入ります）';
      } else {
        const size = directorySize(venvDir, DEPS_MAX_BYTES);
        if (size > DEPS_MAX_BYTES) {
          try { fs.rmSync(venvDir, { recursive: true, force: true }); } catch { /* 無視 */ }
          failure = `インストール後のサイズが上限（${Math.round(DEPS_MAX_BYTES / 1024 / 1024)}MB）を超えたため削除しました。`
            + 'パッケージを減らすか、環境変数 SCRIPT_DEPS_MAX_MB を大きくしてください';
        } else {
          script.depsState = {
            ...(script.depsState || {}),
            pip: { hash: snapshot.pip.hash, installedAt: new Date().toISOString() },
          };
          pushLog(entry, `[install] ✅ pipインストール完了（.venv 約${Math.max(1, Math.round(size / 1024 / 1024))}MB）`);
        }
      }
    }
    // --- ビルド（React/Vue等。既知コマンドのみ） ---
    if (!failure && snapshot.build && snapshot.build.needsBuild) {
      const build = snapshot.build;
      // package.jsonが編集されている可能性があるので実行直前に再検証する
      const check = validateBuildCommand(build.command);
      if (!check.valid) {
        failure = check.error;
      } else {
        const resolved = resolveRuntime('node', script.nodeVersion || 'auto');
        if (!resolved.runtime) {
          failure = resolved.error;
        } else {
          const tool = npmToolFor(resolved.runtime);
          if (!tool.available) {
            failure = tool.message;
          } else {
            pushLog(entry, `[install] 🏗️ ビルド: ${build.framework || 'Webサイト'}`
              + `（npm run build = ${build.command} → ${build.output}/）`);
            const result = await runInstallStep(
              script, entry, 'npm run build を実行中…',
              tool.command,
              [...tool.prefixArgs, 'run', 'build'],
              rootDir,
              {
                ...installEnv(script, path.dirname(resolved.runtime.bin)),
                NODE_ENV: 'production',
                CI: 'true',
                // キャッシュはスクリプト間で共有し、2回目以降のインストールを速くする
          npm_config_cache: path.join(BASE_DIR, '.npm-cache'),
                // 相対パス配信でも壊れないよう、対応フレームワーク向けに案内
                BASE_URL: './',
              },
            );
            if (result.error) {
              failure = result.error
                + '（ビルドログを確認してください。依存が足りない場合はpackage.jsonに'
                + 'dependencies/devDependenciesを入れてください）';
            } else if (!fs.existsSync(path.join(rootDir, build.entry))) {
              failure = `ビルドは終わりましたが成果物（${build.entry}）が見つかりません。`
                + '出力先が dist/build/out のどれかになるよう設定を確認してください'
                + '（Next.jsは静的エクスポートで out/ を出す設定が必要です）';
            } else {
              const outSize = directorySize(path.join(rootDir, build.output), DEPS_MAX_BYTES);
              if (outSize > DEPS_MAX_BYTES) {
                failure = `ビルド成果物が大きすぎます（上限${Math.round(DEPS_MAX_BYTES / 1024 / 1024)}MB）`;
              } else {
                script.entry = build.entry;
                script.entryType = 'html';
                script.buildStale = false;
                script.depsState = {
                  ...(script.depsState || {}),
                  build: { hash: build.hash, builtAt: new Date().toISOString() },
                };
                pushLog(entry, `[install] ✅ ビルド完了（${build.entry}・約${Math.max(1, Math.round(outSize / 1024))}KB）`);
              }
            }
          }
        }
      }
    }
  } catch (err) {
    failure = `インストール中にエラーが発生しました: ${err.message}`;
  }

  const autoStart = entry.autoStart && !failure;
  pushLog(entry, failure
    ? `[install] ❌ ${failure}`
    : '[install] ✅ 依存パッケージのインストールが完了しました'
      + (autoStart ? '。続けて起動します' : '。「起動」を押してください'));
  script.lastInstall = {
    status: failure ? 'error' : 'ok',
    at: new Date().toISOString(),
    message: failure || 'インストール完了',
  };
  script.lastInstallLogs = entry.logs.slice(-MAX_LOG_LINES);
  installs.delete(script.id);
  try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
  console.log(`依存インストール${failure ? '失敗' : '完了'}: ${script.name} (${script.id})`);
  if (autoStart) {
    const started = await runScript(script.id);
    if (!started.ok) {
      script.lastInstall = {
        status: 'error',
        at: new Date().toISOString(),
        message: `インストールは完了しましたが起動できませんでした: ${started.error}`,
      };
      script.lastInstallLogs = [...entry.logs, `[install] ❌ ${script.lastInstall.message}`]
        .slice(-MAX_LOG_LINES);
      try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
    }
  }
}

/**
 * 依存パッケージのインストールを開始する（バックグラウンド実行）。
 * options.autoStart=true なら完了後に自動で起動する。
 */
function installScript(id, options) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  const opts = options && typeof options === 'object' ? options : {};
  const existing = installs.get(script.id);
  if (existing) {
    if (opts.autoStart) existing.autoStart = true;
    return {
      ok: true,
      message: `「${script.name}」は依存パッケージをインストール中です`
        + (existing.autoStart ? '（完了後に自動で起動します）' : ''),
      script: publicScript(script),
    };
  }
  if (running.has(script.id)) {
    return { ok: false, error: '起動中はインストールできません。先に停止してください' };
  }
  if (script.type !== 'zip') {
    return {
      ok: false,
      error: '依存パッケージのインストールはZipプロジェクトのみです。'
        + 'package.json（dependencies）または requirements.txt を入れたZipをアップロードしてください'
        + '（単体JSは discord.js 等のBot同梱ライブラリが使えます）',
    };
  }
  const snapshot = depsInfo(script);
  if (opts.force) {
    if (snapshot.npm && snapshot.npm.count) snapshot.npm.needsInstall = true;
    if (snapshot.pip && snapshot.pip.count) snapshot.pip.needsInstall = true;
    if (snapshot.build && snapshot.build.valid) snapshot.build.needsBuild = true;
    snapshot.needsInstall = true;
  }
  if (snapshot.error) return { ok: false, error: snapshot.error };
  if (!snapshot.present) {
    return {
      ok: false,
      error: '依存パッケージが見つかりません。Zipのルートに package.json（dependencies）'
        + 'または requirements.txt を入れてください',
    };
  }
  if (!snapshot.needsInstall && !opts.force) {
    if (opts.autoStart) {
      // インストール済みならそのまま起動へ（呼び出し側がawaitする）
      return runScript(script.id);
    }
    return {
      ok: true,
      message: `「${script.name}」の依存パッケージはインストール済みです`,
      script: publicScript(script),
    };
  }
  // 前提ツール不足は開始前に分かりやすく止める
  for (const part of [snapshot.npm, snapshot.pip]) {
    if (part && part.needsInstall) {
      if (part.runtimeError) return { ok: false, error: part.runtimeError };
      if (part.tool && !part.tool.available) return { ok: false, error: part.tool.message };
    }
  }
  if (installs.size >= MAX_INSTALLS) {
    return {
      ok: false,
      error: `同時にインストールできるのは${MAX_INSTALLS}件までです。終わってからもう一度押してください`,
    };
  }
  const entry = {
    child: null,
    startedAt: Date.now(),
    deadlineAt: Date.now() + INSTALL_TIMEOUT_MS,
    logs: [], logChars: 0, outputBytes: 0, lastLogAt: null,
    autoStart: Boolean(opts.autoStart),
    cancelling: false, timedOut: false,
  };
  installs.set(script.id, entry);
  script.lastInstall = { status: 'installing', at: new Date().toISOString(), message: 'インストール中…' };
  try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
  pushLog(entry, `[install] 「${script.name}」の依存パッケージをインストールします`
    + `（上限${Math.round(INSTALL_TIMEOUT_MS / 60000)}分・${Math.round(DEPS_MAX_BYTES / 1024 / 1024)}MB）`);
  entry.promise = performInstall(script, entry, snapshot)
    .catch((err) => console.error('依存インストールエラー:', err));
  return {
    ok: true,
    message: `「${script.name}」の依存パッケージをインストール中です`
      + (entry.autoStart ? '。完了したら自動で起動します' : '。ログで進み具合を見られます'),
    script: publicScript(script),
  };
}

function cancelInstall(id) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  const entry = installs.get(script.id);
  if (!entry) return { ok: false, error: 'インストール中ではありません' };
  entry.cancelling = true;
  entry.autoStart = false;
  pushLog(entry, '[install] 中止します…');
  if (entry.child) {
    try { entry.child.kill('SIGTERM'); } catch { /* 終了済み */ }
    setTimeout(() => { try { entry.child && entry.child.kill('SIGKILL'); } catch { /* 終了済み */ } }, 5000).unref();
  }
  return { ok: true, message: `「${script.name}」のインストールを中止しています`, script: publicScript(script) };
}

function publicScript(script) {
  const run = running.get(script.id);
  const kind = scriptKind(script);
  const runtimeKind = runtimeKindOf(script);
  const selection = runtimeSelectionOf(script);
  const resolved = (runtimeKind === 'node' || runtimeKind === 'python')
    ? resolveRuntime(runtimeKind, selection) : null;
  const extra = EXTRA_RUNTIMES[runtimeKind] ? extraRuntimeInfo(runtimeKind) : null;
  return {
    id: script.id,
    name: script.name,
    type: script.type,
    // 用途: web=Webサイト用（公開URL付き） / bot=Bot用（常駐・自動再起動可）
    kind,
    kindLabel: kind === 'bot' ? '🤖 Bot用（常駐）' : '🌐 Webサイト用',
    nodeVersion: script.nodeVersion || 'auto',
    pythonVersion: script.pythonVersion || 'auto',
    runtimeKind,
    runtimeSelection: selection,
    runtimeLabel: !runtimeKind
      ? '静的ファイル（ランタイム不要）'
      : extra
        ? (extra.available ? `${extra.label} ${extra.version}` : `⚠️ ${extra.label}未インストール`)
        : resolved.runtime
          ? resolved.runtime.label
          : `⚠️ 選択したバージョン（${selection}）は未インストール`,
    runtimeAvailable: !runtimeKind || Boolean(extra ? extra.available : resolved.runtime),
    framework: script.framework || null,
    autoRestart: Boolean(script.autoRestart),
    autoInstall: script.autoInstall !== false,
    envVarNames: Object.keys(script.envVars || {}),
    // 依存パッケージ（package.json / requirements.txt）の状態と前提ツール
    deps: depsInfo(script),
    restartCount: run ? (run.restartCount || 0) : 0,
    restarting: Boolean(run && run.restartTimer),
    typeLabel: script.type === 'zip'
      ? `Zipプロジェクト（${script.framework
        || (script.entryType === 'python' ? 'Python'
          : script.entryType === 'html' ? '静的サイト'
            : script.entryType === 'typescript' ? 'TypeScript'
              : script.entryType === 'php' ? 'PHP'
                : script.entryType === 'ruby' ? 'Ruby'
                  : script.entryType === 'go' ? 'Go' : 'JavaScript')}）`
      : (TYPES[script.ext] ? TYPES[script.ext].label : script.type),
    entry: script.entry || null,
    fileCount: script.fileCount || null,
    size: script.size,
    uploadedAt: script.uploadedAt,
    running: Boolean(run),
    startedAt: run ? new Date(run.startedAt).toISOString() : null,
    updatedAt: script.updatedAt || null,
    // ピング確認: WebはHTTP応答時間、Botは稼働状態＋最終ログ時刻
    ping: run && run.ping ? run.ping : null,
    // 読み上げBotの稼働状態（起動完了・接続・読み上げ中・キュー等）
    isTtsBot: isTtsBotScript(script),
    ttsStatus: run && run.ttsStatus ? run.ttsStatus : null,
    ttsInstalling: installs.has(script.id),
    lastLogAt: run && run.lastLogAt ? new Date(run.lastLogAt).toISOString() : null,
    uptimeMs: run ? Date.now() - run.startedAt : null,
    needsRestart: Boolean(run && run.needsRestart),
    // Webアプリとして開けるURL（オーナー用・Webサイト用のみ）。起動中のみ
    appUrl: run && kind === 'web' ? `/runner/app/${script.id}/` : null,
    port: run ? run.port : null,
    // 公開設定（既定OFF・Webサイト用のみ）。公開中かつ起動中なら誰でも見られるURL
    public: kind === 'web' && Boolean(script.public),
    publicUrl: kind === 'web' && script.public ? `/app/${script.id}/` : null,
    // 実行中でなくても直近ログを見られるよう、最後の実行ログを保持する
    logs: (run ? run.logs : (script.lastLogs || [])).slice(-MAX_LOG_LINES),
    lastExit: script.lastExit || null,
  };
}

function listScripts() {
  // 実行中Webアプリのピングが古ければ裏側で更新する（一覧表示は待たせない）
  for (const script of scripts) {
    const run = running.get(script.id);
    if (!run || scriptKind(script) !== 'web' || run.static || !run.child) continue;
    const checkedAt = run.ping && run.ping.checkedAt ? Date.parse(run.ping.checkedAt) : 0;
    if (Date.now() - checkedAt > 15000 && !run.pingInFlight) {
      pingScript(script.id).catch(() => { /* 次回に再試行 */ });
    }
  }
  const py = pythonInfo();
  return {
    scripts: scripts.map(publicScript),
    runningCount: running.size,
    runningWeb: runningCountOfKind('web'),
    runningBot: runningCountOfKind('bot'),
    formats: SUPPORTED_FORMATS,
    samples: sampleSiteList(),
    extraRuntimes: extraRuntimesInfo(),
    runtimes: runtimeCatalog(),
    limits: {
      maxScriptBytes: MAX_SCRIPT_BYTES,
      maxStaticBytes: MAX_STATIC_BYTES,
      maxZipBytes: MAX_ZIP_BYTES,
      maxZipFiles: MAX_ZIP_FILES,
      maxZipTotalBytes: MAX_ZIP_TOTAL_BYTES,
      maxScripts: MAX_SCRIPTS,
      maxRunning: MAX_RUNNING,
      maxRunningWeb: MAX_RUNNING_WEB,
      maxRunningBot: MAX_RUNNING_BOT,
      maxRunningStatic: MAX_RUNNING_STATIC,
      runningStatic: runningStaticCount(),
      // メモリ予算の配分状況（コンテナ上限から自動決定・配分済み合計）
      containerMemoryMb: CONTAINER_MEMORY_MB,
      totalMemoryMb: TOTAL_MEMORY_MB,
      allocatedMemoryMb: allocatedMemoryMb(),
      maxRuntimeMinutes: Math.round(MAX_RUNTIME_MS / 60000),
      botMaxRuntimeMinutes: Math.round(BOT_MAX_RUNTIME_MS / 60000),
      botMaxRestarts: BOT_MAX_RESTARTS,
      memoryMb: MEMORY_MB,
      permissionModel: Boolean(permissionFlag()),
      nodeVersion: process.versions.node,
      pythonAvailable: py.available,
      pythonVersion: py.version,
      installTimeoutMinutes: Math.round(INSTALL_TIMEOUT_MS / 60000),
      depsMaxMb: Math.round(DEPS_MAX_BYTES / 1024 / 1024),
      maxInstalls: MAX_INSTALLS,
    },
  };
}

/**
 * アップロード／置き換え共通の検証。成功したら commit(target) で
 * ファイルを書き込める形を返す（検証に失敗したら何も書き込まないので、
 * 置き換え時に元のファイルが壊れない）。
 * Zipは contentBase64（バイナリ）で受け取る。
 */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const ENV_RESERVED = new Set(['PORT', 'HOST', 'PATH', 'HOME', 'NODE_ENV', 'NODE_PATH',
  'PYTHONPATH', 'PYTHONHOME', 'LD_PRELOAD', 'LD_LIBRARY_PATH']);

/** スクリプトごとの環境変数（トークン等）の検証。値は画面・APIへ返さない */
function validateEnvVars(input) {
  if (input === undefined || input === null) return { envVars: undefined };
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { error: '環境変数の形式が正しくありません' };
  }
  const entries = Object.entries(input);
  if (entries.length > 20) return { error: '環境変数は20件までです' };
  const envVars = {};
  for (const [name, value] of entries) {
    if (!ENV_NAME_RE.test(name) || ENV_RESERVED.has(name)) {
      return { error: `使えない環境変数名です: ${name}` };
    }
    const text = String(value ?? '');
    if (text.length > 4000) return { error: `環境変数 ${name} の値が長すぎます` };
    if (text) envVars[name] = text;
  }
  return { envVars };
}

/**
 * プロジェクト（Zip展開後／複数ファイル）の共通検証。
 * files: [{name, data(Buffer)}]（Macメタデータは除去済み）
 */
function prepareProjectFiles(files, totalBytes, kind, nodeVersion, pythonVersion) {
  const parsed = { files, totalBytes };
  const detected = detectZipEntry(parsed.files);
  if (detected.error) return { error: detected.error };
  if (kind === 'bot' && detected.entryType === 'html') {
    return { error: '入口がHTMLの静的サイトはWebサイト用のみです。Bot用にはJS/TS/Python/PHP/Ruby/Goが入口のプロジェクトを選んでください' };
  }
  if (detected.buildError) return { error: detected.buildError };
  // プロジェクト内のコードファイルは全部危険チェックする
  // （node_modules等の同梱ライブラリ・ビルド成果物は対象外）
  for (const file of parsed.files) {
    if (/(^|\/)(node_modules|\.venv|dist|build|out|\.next|\.output)\//.test(file.name)) continue;
    const fileInfo = typeOfName(file.name);
    if (!fileInfo || !['javascript', 'typescript', 'python', 'php', 'ruby', 'go', 'component']
      .includes(fileInfo.type)) continue;
    const dangerous = scanDangerous(file.data.toString('utf8'), fileInfo.type);
    if (dangerous.length > 0) {
      return {
        error: `危険な操作が含まれているためアップロードできません（${file.name}）: ${dangerous.join('、')}`,
        dangerous,
      };
    }
  }
  // エントリーポイントの構文チェック
  const entryFile = parsed.files.find(
    (f) => f.name === (detected.root + detected.entry),
  );
  if (entryFile && (detected.entryType === 'javascript' || detected.entryType === 'typescript')) {
    const syntaxError = checkJsSyntax(
      entryFile.data.toString('utf8'), path.posix.extname(detected.entry).toLowerCase(), nodeVersion,
    );
    if (syntaxError) return { error: syntaxError };
  } else if (entryFile && detected.entryType === 'python') {
    const syntaxError = checkPythonSyntax(entryFile.data.toString('utf8'), pythonVersion);
    if (syntaxError) return { error: syntaxError };
  } else if (entryFile && ['php', 'ruby', 'go'].includes(detected.entryType)) {
    const syntaxError = checkExtraSyntax(entryFile.data.toString('utf8'), detected.entryType);
    if (syntaxError) return { error: syntaxError };
  }
  return {
    size: parsed.totalBytes,
    root: detected.root,
    entry: detected.entry,
    entryType: detected.entryType,
    framework: detected.framework || null,
    buildCommand: detected.buildCommand || null,
    buildValid: Boolean(detected.buildValid),
    buildError: detected.buildError || null,
    buildOutput: detected.buildOutput || null,
    fileCount: parsed.files.length,
    commit(target) {
      // 一時フォルダへ展開してから入れ替える（失敗時は元のまま）
      ensureDirs();
      const destBase = projectPath(target.id);
      const tmpBase = path.join(FILES_DIR, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
      fs.mkdirSync(tmpBase, { recursive: true });
      try {
        for (const file of parsed.files) {
          const dest = path.join(tmpBase, file.name);
          if (!dest.startsWith(tmpBase + path.sep)) {
            throw new Error(`不正なパスです: ${file.name}`);
          }
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, file.data);
        }
        const backup = `${destBase}.bak-${crypto.randomBytes(4).toString('hex')}`;
        const hadDest = fs.existsSync(destBase);
        if (hadDest) fs.renameSync(destBase, backup);
        try {
          fs.renameSync(tmpBase, destBase);
        } catch (err) {
          if (hadDest) fs.renameSync(backup, destBase);
          throw err;
        }
        if (hadDest) fs.rmSync(backup, { recursive: true, force: true });
      } catch (err) {
        try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch { /* 無視 */ }
        throw new Error(`プロジェクトを保存できませんでした: ${err.message}`);
      }
    },
  };

}

function prepareContent(fileName, info, content, contentBase64, kind, nodeVersion, pythonVersion) {
  // 静的HTML/ファイルはWebサイト用のみ（Bot用にはできない）
  if (kind === 'bot' && (info.type === 'html' || info.type === 'static' || info.type === 'component')) {
    return { error: 'HTML・静的ファイルはWebサイト用のみです。Bot用にはJS/TS/Python/PHP/Ruby/Go/Zipコードを選んでください' };
  }
  if (info.type === 'component') {
    return {
      error: 'React/Vue等のコンポーネント単体では実行できません。package.json（scripts.build）'
        + 'と一緒のZipプロジェクトでアップロードしてください（ビルドして配信します）',
    };
  }
  if (info.type === 'zip') {
    const buffer = Buffer.from(String(contentBase64 || ''), 'base64');
    if (!buffer.length) return { error: 'Zipファイルが空です' };
    if (buffer.length > MAX_ZIP_BYTES) {
      return { error: `Zipファイルが大きすぎます（上限 ${Math.round(MAX_ZIP_BYTES / 1024 / 1024)}MB）` };
    }
    const parsed = parseZip(buffer);
    if (parsed.error) return { error: parsed.error };
    return prepareProjectFiles(parsed.files, parsed.totalBytes, kind, nodeVersion, pythonVersion);
  }

  const body = String(content ?? '');
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes === 0) return { error: 'ファイルが空です' };
  const limit = (info.type === 'html' || info.type === 'static')
    ? MAX_STATIC_BYTES : MAX_SCRIPT_BYTES;
  if (bytes > limit) {
    return { error: `ファイルが大きすぎます（上限 ${Math.round(limit / 1024)}KB）` };
  }
  // 構文チェック（実行はしない）
  if (info.type === 'javascript' || info.type === 'typescript') {
    const syntaxError = checkJsSyntax(body, info.ext, nodeVersion);
    if (syntaxError) return { error: syntaxError };
  } else if (info.type === 'python') {
    const syntaxError = checkPythonSyntax(body, pythonVersion);
    if (syntaxError) return { error: syntaxError };
  } else if (['php', 'ruby', 'go'].includes(info.type)) {
    const syntaxError = checkExtraSyntax(body, info.type);
    if (syntaxError) return { error: syntaxError };
  } else if (info.ext === '.json') {
    try { JSON.parse(body); } catch (err) {
      return { error: `JSONの形式エラーがあります: ${err.message}` };
    }
  }
  const dangerous = scanDangerous(body, info.type);
  if (dangerous.length > 0) {
    return {
      error: `危険な操作が含まれているためアップロードできません: ${dangerous.join('、')}`,
      dangerous,
    };
  }
  return {
    size: bytes,
    commit(target) {
      ensureDirs();
      const dest = scriptPath(target);
      const tmp = `${dest}.tmp-${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(tmp, body, 'utf8');
      fs.renameSync(tmp, dest);
    },
  };
}

function validateUploadName(name) {
  const fileName = String(name || '').trim();
  const info = typeOfName(fileName);
  if (!info || fileName.length > 100 || /[/\\]/.test(fileName)) {
    return {
      error: '対応形式は JavaScript（.js/.mjs/.cjs）/ TypeScript（.ts/.mts/.cts/.tsx）'
        + ' / Python（.py）/ PHP（.php）/ Ruby（.rb）/ Go（.go）'
        + ' / HTML・CSS・JSON等の静的ファイル / Zipプロジェクト（.zip）です',
    };
  }
  return { fileName, info };
}

function effectiveTypeOf(script) {
  return script.type === 'zip' ? script.entryType : script.type;
}

function isStaticType(type) {
  return type === 'html' || type === 'static';
}

/**
 * アップロードを受け付ける。成功したら {ok:true, script}、
 * 失敗したら {ok:false, error} を返す。
 */
function uploadScript(name, content, contentBase64, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const kind = opts.kind === 'bot' ? 'bot' : 'web';
  const nodeVersion = normalizeRuntimeSelection('node', opts.nodeVersion);
  const pythonVersion = normalizeRuntimeSelection('python', opts.pythonVersion);
  if (!nodeVersion || !pythonVersion) {
    return { ok: false, error: 'ランタイムバージョンの指定が正しくありません（例: auto / node-22 / python-3.11）' };
  }
  const { fileName, info, error: nameError } = validateUploadName(name);
  if (nameError) return { ok: false, error: nameError };
  if (scripts.length >= MAX_SCRIPTS) {
    return { ok: false, error: `保存できるのは${MAX_SCRIPTS}件までです。不要なファイルを削除してください` };
  }
  const prepared = prepareContent(
    fileName, info, content, contentBase64, kind, nodeVersion, pythonVersion,
  );
  if (prepared.error) return { ok: false, error: prepared.error, dangerous: prepared.dangerous };
  const envCheck = validateEnvVars(opts.envVars);
  if (envCheck.error) return { ok: false, error: envCheck.error };
  return createScript(fileName, info, prepared, kind, nodeVersion, pythonVersion, opts, envCheck.envVars);
}

function createScript(fileName, info, prepared, kind, nodeVersion, pythonVersion, opts, envVars) {
  ensureDirs();
  const id = crypto.randomBytes(8).toString('hex');
  const script = {
    id,
    name: fileName,
    type: info.type,
    ext: info.ext,
    kind,
    nodeVersion,
    pythonVersion,
    autoRestart: kind === 'bot' && Boolean(opts.autoRestart),
    autoInstall: opts.autoInstall !== false,
    envVars: envVars || {},
    depsState: {},
    lastInstall: null,
    lastInstallLogs: [],
    size: prepared.size,
    root: prepared.root,
    entry: prepared.entry,
    entryType: prepared.entryType,
    framework: prepared.framework || null,
    buildCommand: prepared.buildCommand || null,
    buildValid: Boolean(prepared.buildValid),
    buildError: prepared.buildError || null,
    buildOutput: prepared.buildOutput || null,
    buildStale: false,
    fileCount: prepared.fileCount,
    uploadedAt: new Date().toISOString(),
    updatedAt: null,
    public: false, // 既定は非公開（オーナーのみ）
    lastLogs: [],
    lastExit: null,
  };
  try {
    prepared.commit(script);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  fs.mkdirSync(workPath(id), { recursive: true });
  scripts.push(script);
  try {
    saveMeta(scripts);
  } catch (err) {
    console.warn('スクリプト一覧の保存に失敗しました:', err.message);
  }
  return { ok: true, script: publicScript(script) };
}

/**
 * 複数ファイル（main.py＋requirements.txt等）を1つのプロジェクトとして
 * アップロードする。Zipと同じ保存形式・入口検出・依存インストールが効く。
 * filesInput: [{name, content?, contentBase64?}]（相対パス可）
 */
function uploadProject(filesInput, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const kind = opts.kind === 'bot' ? 'bot' : 'web';
  const nodeVersion = normalizeRuntimeSelection('node', opts.nodeVersion);
  const pythonVersion = normalizeRuntimeSelection('python', opts.pythonVersion);
  if (!nodeVersion || !pythonVersion) {
    return { ok: false, error: 'ランタイムバージョンの指定が正しくありません（例: auto / node-22 / python-3.11）' };
  }
  if (!Array.isArray(filesInput) || filesInput.length < 2) {
    return { ok: false, error: '複数ファイルを選んでください（1ファイルだけの場合は通常アップロードになります）' };
  }
  if (scripts.length >= MAX_SCRIPTS) {
    return { ok: false, error: `保存できるのは${MAX_SCRIPTS}件までです。不要なファイルを削除してください` };
  }
  const envCheck = validateEnvVars(opts.envVars);
  if (envCheck.error) return { ok: false, error: envCheck.error };

  const files = [];
  const seen = new Set();
  let totalBytes = 0;
  for (const item of filesInput) {
    const rawName = String((item && item.name) || '').replace(/\\/g, '/').trim();
    if (!rawName || isMacMetadata(rawName)) continue; // Macメタデータは無視
    if (rawName.startsWith('/') || /^[a-zA-Z]:/.test(rawName)
      || rawName.split('/').some((seg) => seg === '..' || seg === '')) {
      return { ok: false, error: `不正なファイル名です: ${rawName}` };
    }
    if (seen.has(rawName)) return { ok: false, error: `同じファイルが重複しています: ${rawName}` };
    seen.add(rawName);
    const ext = path.posix.extname(rawName).toLowerCase();
    if (ext === '.zip') {
      return { ok: false, error: 'Zipは複数ファイルに混ぜられません。Zip単体でアップロードしてください' };
    }
    if (BLOCKED_EXTS.has(ext)) {
      return { ok: false, error: `実行ファイルはアップロードできません: ${rawName}` };
    }
    if (path.posix.basename(rawName) === '.env') {
      return { ok: false, error: '.env ファイルは秘密情報保護のためアップロードできません。トークン等は環境変数入力欄を使ってください' };
    }
    const data = item.contentBase64
      ? Buffer.from(String(item.contentBase64), 'base64')
      : Buffer.from(String(item.content ?? ''), 'utf8');
    if (!data.length) return { ok: false, error: `ファイルが空です: ${rawName}` };
    if (data.length > MAX_ZIP_FILE_BYTES) {
      return { ok: false, error: `ファイルが大きすぎます: ${rawName}（上限${Math.round(MAX_ZIP_FILE_BYTES / 1024 / 1024)}MB）` };
    }
    totalBytes += data.length;
    if (totalBytes > MAX_ZIP_TOTAL_BYTES) {
      return { ok: false, error: `合計サイズが大きすぎます（上限${Math.round(MAX_ZIP_TOTAL_BYTES / 1024 / 1024)}MB）` };
    }
    files.push({ name: rawName, data });
    if (files.length > MAX_ZIP_FILES) {
      return { ok: false, error: `ファイルが多すぎます（上限${MAX_ZIP_FILES}件）` };
    }
  }
  if (files.length < 2) {
    return { ok: false, error: '有効なファイルが2件以上必要です（Macのメタデータ等は除きます）' };
  }
  const prepared = prepareProjectFiles(files, totalBytes, kind, nodeVersion, pythonVersion);
  if (prepared.error) return { ok: false, error: prepared.error, dangerous: prepared.dangerous };
  const entryBase = path.posix.basename(prepared.entry || files[0].name);
  const projectName = String(opts.projectName || '').trim().slice(0, 80)
    || `${entryBase} ほか${files.length - 1}ファイル`;
  return createScript(
    projectName, { type: 'zip', ext: '.zip' }, prepared,
    kind, nodeVersion, pythonVersion, opts, envCheck.envVars,
  );
}

/**
 * サンプルサイト集からワンタップで作成する（/runner）。
 * 作成後は通常プロジェクトと同じく編集・公開できる。
 * options: {autoStart (既定true)}
 */
async function createSampleSite(sampleId, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const sample = findSampleSite(String(sampleId || ''));
  if (!sample) return { ok: false, error: 'そのサンプルは見つかりませんでした' };
  if (scripts.length >= MAX_SCRIPTS) {
    return { ok: false, error: `保存できるのは${MAX_SCRIPTS}件までです。不要なファイルを削除してください` };
  }
  const files = sample.files.map((f) => ({
    name: f.name,
    data: Buffer.from(f.content, 'utf8'),
  }));
  const totalBytes = files.reduce((sum, f) => sum + f.data.length, 0);
  const prepared = prepareProjectFiles(files, totalBytes, 'web', 'auto', 'auto');
  if (prepared.error) return { ok: false, error: prepared.error };
  const created = createScript(
    sample.projectName, { type: 'zip', ext: '.zip' }, prepared,
    'web', 'auto', 'auto', { autoInstall: true }, {},
  );
  if (!created.ok) return created;
  const script = findScript(created.script.id);
  if (opts.autoStart === false) {
    return {
      ok: true,
      message: `「${sample.label}」を作成しました。「起動」を押してください`,
      script: publicScript(script),
    };
  }
  const started = await runScript(script.id);
  if (!started.ok) {
    return {
      ok: true,
      warning: true,
      message: `「${sample.label}」を作成しましたが、起動できませんでした: ${started.error}`,
      script: publicScript(script),
    };
  }
  const deps = depsInfo(script);
  return {
    ok: true,
    message: deps.installing
      ? `「${sample.label}」を作成しました。依存インストールとビルドが終わったら自動で起動します（ログで確認できます）`
      : `「${sample.label}」を作成して起動しました。「Webで開く」から見られます（公開は既定OFF）`,
    installing: Boolean(deps.installing),
    script: publicScript(script),
  };
}

/**
 * サンプル読み上げBotを、トークンを貼るだけで作成→自動インストール→
 * 自動起動まで進める（/runner のワンタップ作成）。
 * - トークンは形式チェック＋Discord API確認を通ったものだけ使う
 * - コードには直書きせず、環境変数 DISCORD_TOKEN で子プロセスへ渡す
 * - 同じトークンの読み上げBotが既にあれば作り直さず、それを起動する
 * options: {token, voicevoxUrl, voicevoxSpeaker, engine, pythonVersion,
 *           autoStart (既定true), fetchImpl (テスト用)}
 */
async function createTtsBot(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const format = validateDiscordBotToken(opts.token);
  if (!format.ok) return { ok: false, error: format.error };

  const engine = ['auto', 'gtts', 'voicevox'].includes(String(opts.engine || 'auto').toLowerCase())
    ? String(opts.engine || 'auto').toLowerCase()
    : null;
  if (!engine) return { ok: false, error: '声の種類の指定が正しくありません（auto / gtts / voicevox）' };

  let voicevoxUrl = String(opts.voicevoxUrl || '').trim().replace(/\/+$/, '');
  if (voicevoxUrl) {
    let parsed = null;
    try { parsed = new URL(voicevoxUrl); } catch { parsed = null; }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      return {
        ok: false,
        error: 'VOICEVOX_URLの形式が正しくありません（例: https://your-voicevox.example.com）。'
          + '空にすると無料TTSのgTTSで読み上げます',
      };
    }
    voicevoxUrl = parsed.toString().replace(/\/+$/, '');
  }
  if (engine === 'voicevox' && !voicevoxUrl) {
    return {
      ok: false,
      error: 'VOICEVOXを使うにはVOICEVOX_URLが必要です。エンジンのURLを入れるか、声をgTTSにしてください',
    };
  }
  let speaker = 1;
  if (opts.voicevoxSpeaker !== undefined && opts.voicevoxSpeaker !== null
    && String(opts.voicevoxSpeaker).trim() !== '') {
    speaker = Number(opts.voicevoxSpeaker);
    if (!Number.isInteger(speaker) || speaker < 0 || speaker > 999) {
      return { ok: false, error: 'VOICEVOXの話者IDは0〜999の整数で指定してください' };
    }
  }

  const verified = await verifyDiscordBotToken(format.token, { fetchImpl: opts.fetchImpl });
  if (!verified.ok) return { ok: false, error: verified.error };
  const inviteUrl = buildTtsInviteUrl(verified.botId);
  const envVars = {
    DISCORD_TOKEN: format.token,
    TTS_ENGINE: engine,
    VOICEVOX_SPEAKER: String(speaker),
  };
  if (voicevoxUrl) envVars.VOICEVOX_URL = voicevoxUrl;

  let script = scripts.find(
    (s) => s.envVars && s.envVars.DISCORD_TOKEN === format.token,
  ) || null;
  const existing = Boolean(script);
  let codeUpdated = false;
  if (script) {
    // 声の設定を更新し、コードも最新版（スラッシュコマンド・状態表示）へ
    // 更新する。辞書等の設定ファイル（tts_settings.json）はそのまま残す。
    script.envVars = { ...(script.envVars || {}), ...envVars };
    if (!voicevoxUrl) delete script.envVars.VOICEVOX_URL;
    script.kind = 'bot';
    script.autoRestart = true;
    script.autoInstall = true;
    script.ttsBot = true;
    try {
      const rootDir = projectRootPath(script);
      fs.mkdirSync(rootDir, { recursive: true });
      const mainPath = path.join(rootDir, 'main.py');
      const current = fs.existsSync(mainPath) ? fs.readFileSync(mainPath, 'utf8') : '';
      if (current !== TTS_BOT_MAIN) {
        fs.writeFileSync(mainPath, TTS_BOT_MAIN);
        fs.writeFileSync(path.join(rootDir, 'requirements.txt'), TTS_BOT_REQUIREMENTS);
        script.entry = 'main.py';
        script.entryType = 'python';
        script.updatedAt = new Date().toISOString();
        codeUpdated = true;
      }
    } catch { /* 更新に失敗しても既存コードで起動を試みる */ }
    try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
  } else {
    const created = uploadProject(
      [
        { name: 'main.py', content: TTS_BOT_MAIN },
        { name: 'requirements.txt', content: TTS_BOT_REQUIREMENTS },
      ],
      {
        kind: 'bot',
        pythonVersion: opts.pythonVersion,
        autoRestart: true,
        autoInstall: true,
        projectName: `読み上げBot（${verified.username}）`,
        envVars,
      },
    );
    if (!created.ok) {
      return { ok: false, error: created.error, inviteUrl, bot: verified };
    }
    script = findScript(created.script.id);
    if (script) {
      script.ttsBot = true;
      try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
    }
  }

  const base = {
    ok: true,
    existing,
    bot: { id: verified.botId, username: verified.username },
    inviteUrl,
    // 招待前に必要な設定の案内（画面表示用）
    intents: [
      'Developer Portal → Bot → Privileged Gateway Intents で「Message Content Intent」をONにして保存',
      'Voice States は特権Intentではないので追加設定は不要です（コード側で有効化済み）',
      '招待リンクの権限（接続・発言・メッセージ送信など）はそのまま許可してください',
      'スラッシュコマンド（/join等）には招待リンクの applications.commands が必要です。'
        + '以前のリンクで入れたBotは、この招待リンクから入れ直してください',
    ],
  };
  if (opts.autoStart === false) {
    return {
      ...base,
      script: publicScript(script),
      started: false,
      installing: installs.has(script.id),
      message: `読み上げBot「${verified.username}」を作成しました`,
    };
  }
  if (running.has(script.id) && codeUpdated) {
    // 最新コードを反映するため再起動する
    const restarted = await restartScript(script.id);
    return {
      ...base,
      script: publicScript(script),
      started: restarted.ok,
      installing: installs.has(script.id),
      warning: restarted.ok ? undefined : restarted.error,
      message: restarted.ok
        ? `読み上げBot「${verified.username}」を最新版（無音になるdaveyの組み合わせ修正含む）に更新しました。`
          + '依存パッケージ（davey 0.1系・同梱ffmpeg等）の再インストール後に自動で起動します。'
          + 'Discordで /join すると診断ビープ音とテスト読み上げが流れ、'
          + '/beep・/test・/status と一覧の状態パネルで'
          + '音声まわり（DAVE・ffmpeg・パケット数・合成成功/失敗）を確認できます'
        : `読み上げBot「${verified.username}」を最新版に更新しましたが、再起動できませんでした: ${restarted.error}`,
    };
  }
  if (running.has(script.id)) {
    return {
      ...base,
      script: publicScript(script),
      started: true,
      installing: false,
      message: `読み上げBot「${verified.username}」はすでに起動中です。招待リンクからサーバーに入れて、`
        + 'ボイスチャンネルで /join してください（/status で状態確認）',
    };
  }
  // runScript は依存が未インストールなら自動インストール→完了後に自動起動する
  const started = await runScript(script.id);
  if (!started.ok) {
    return {
      ...base,
      script: publicScript(script),
      started: false,
      installing: installs.has(script.id),
      warning: started.error,
      message: `読み上げBot「${verified.username}」を作成しましたが、自動起動できませんでした: ${started.error}`
        + '。一覧の「起動」ボタンからもう一度試せます',
    };
  }
  const installing = installs.has(script.id);
  return {
    ...base,
    script: publicScript(script),
    started: !installing,
    installing,
    message: installing
      ? `読み上げBot「${verified.username}」を作成しました。依存パッケージを自動インストール中です。`
        + '終わったら自動で起動します。招待リンクからサーバーに入れておいてください'
      : `読み上げBot「${verified.username}」を作成して起動しました。`
        + '招待リンクからサーバーに入れて、ボイスチャンネルで /join してください（/status で状態確認）',
  };
}

/**
 * アップロード済みファイルを新しいファイルで置き換える（途中で変更）。
 * ID・用途・ランタイム設定・公開設定・URLはそのまま引き継ぐ。
 * 起動中でも保存でき、再起動で反映される。検証に失敗したら元のまま。
 */
function replaceScript(id, name, content, contentBase64) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  if (installs.has(script.id)) {
    return { ok: false, error: '依存パッケージをインストール中です。終わるか中止してから置き換えてください' };
  }
  const { fileName, info, error: nameError } = validateUploadName(name);
  if (nameError) return { ok: false, error: nameError };
  const kind = scriptKind(script);
  const prepared = prepareContent(
    fileName, info, content, contentBase64, kind,
    script.nodeVersion || 'auto', script.pythonVersion || 'auto',
  );
  if (prepared.error) return { ok: false, error: prepared.error, dangerous: prepared.dangerous };

  const old = { type: script.type, ext: script.ext, effective: effectiveTypeOf(script) };
  try {
    prepared.commit({ id: script.id, ext: info.ext });
  } catch (err) {
    return { ok: false, error: err.message };
  }
  // 種類が変わった場合は古い保存ファイルを片付ける
  if (old.type === 'zip' && info.type !== 'zip') {
    try { fs.rmSync(projectPath(script.id), { recursive: true, force: true }); } catch { /* 無視 */ }
  } else if (old.type !== 'zip' && (info.type === 'zip' || old.ext !== info.ext)) {
    try { fs.unlinkSync(scriptPath({ id: script.id, ext: old.ext })); } catch { /* 無視 */ }
  }
  script.name = fileName;
  script.type = info.type;
  script.ext = info.ext;
  script.size = prepared.size;
  script.root = prepared.root;
  script.entry = prepared.entry;
  script.entryType = prepared.entryType;
  script.framework = prepared.framework || null;
  script.buildCommand = prepared.buildCommand || null;
  script.buildValid = Boolean(prepared.buildValid);
  script.buildError = prepared.buildError || null;
  script.buildOutput = prepared.buildOutput || null;
  script.buildStale = false;
  script.fileCount = prepared.fileCount;
  script.updatedAt = new Date().toISOString();
  const run = running.get(script.id);
  let note = '';
  if (run) {
    run.ping = null;
    if (isStaticType(old.effective) !== isStaticType(effectiveTypeOf(script))) {
      // 静的⇔プロセスの切替は再起動まで配信を止める（ソース漏れ防止）
      run.needsRestart = true;
      note = '種類が変わったため、再起動するまでWeb表示は一時停止します。「再起動」を押してください';
    } else if (!run.static) {
      run.needsRestart = true;
      note = '起動中のため、再起動で新しいファイルが反映されます';
    } else {
      note = '静的ファイルのため表示にすぐ反映されます';
    }
    pushLog(run, `[runner] ファイルを置き換えました: ${fileName}（${note}）`);
  }
  try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
  console.log(`スクリプト置換: ${fileName} (${script.id})`);
  return {
    ok: true,
    message: `「${fileName}」に置き換えました（ID・URL・設定はそのまま）${note ? `。${note}` : ''}`,
    script: publicScript(script),
  };
}

// ---------- コード編集（ブラウザ上エディタ） ----------

const EDITABLE_EXTS = new Set(Object.keys(TYPES).filter((ext) => ext !== '.zip'));

/** Zipプロジェクト内の編集可能ファイル一覧（ルートからの相対パス） */
function listEditableFiles(script) {
  const base = projectRootPath(script);
  const files = [];
  const walk = (dir, rel) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files.length >= MAX_ZIP_FILES) return;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!['node_modules', '.venv', 'dist', 'build', 'out', '.next', '.output'].includes(entry.name)) walk(path.join(dir, entry.name), relPath);
      } else if (entry.isFile() && EDITABLE_EXTS.has(path.extname(entry.name).toLowerCase())) {
        let size = 0;
        try { size = fs.statSync(path.join(dir, entry.name)).size; } catch { /* 無視 */ }
        files.push({ path: relPath, size });
      }
    }
  };
  walk(base, '');
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

/** 編集対象ファイルの実パスを検証して返す。問題があれば {error} */
function resolveEditablePath(script, filePath) {
  if (script.type !== 'zip') {
    return { absPath: scriptPath(script), relPath: script.name, ext: script.ext };
  }
  const relPath = String(filePath || script.entry || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!relPath || relPath.split('/').some((seg) => seg === '..' || seg === ''
    || seg === 'node_modules' || seg === '.venv')) {
    return { error: 'ファイルパスが正しくありません' };
  }
  const ext = path.posix.extname(relPath).toLowerCase();
  if (!EDITABLE_EXTS.has(ext)) {
    return { error: 'このファイルはエディタで編集できません（コード・HTML・テキスト系のみ）' };
  }
  const base = path.resolve(projectRootPath(script));
  const absPath = path.resolve(path.join(base, relPath));
  if (!absPath.startsWith(base + path.sep)) return { error: 'ファイルパスが正しくありません' };
  return { absPath, relPath, ext };
}

/** エディタ用にコードを取得する（Zipはファイル一覧付き） */
function getScriptCode(id, filePath) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  const files = script.type === 'zip'
    ? listEditableFiles(script)
    : [{ path: script.name, size: script.size }];
  const target = resolveEditablePath(script, filePath);
  if (target.error) return { ok: false, error: target.error };
  let content;
  try {
    const stat = fs.statSync(target.absPath);
    if (stat.size > MAX_STATIC_BYTES) {
      return { ok: false, error: 'このファイルは大きすぎてエディタで開けません（上限1MB）' };
    }
    content = fs.readFileSync(target.absPath, 'utf8');
  } catch {
    return { ok: false, error: 'ファイルが見つかりませんでした。再アップロードしてください' };
  }
  return {
    ok: true,
    code: {
      id: script.id,
      name: script.name,
      path: target.relPath,
      entry: script.entry || null,
      files,
      content,
    },
    script: publicScript(script),
  };
}

/**
 * コードだけを編集して保存する。起動中でも保存でき、再起動で反映される
 * （静的ファイルは表示にすぐ反映）。危険チェック・構文チェックは
 * アップロード時と同じものをかける。
 */
function updateScriptCode(id, filePath, content) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  if (installs.has(script.id)) {
    return { ok: false, error: '依存パッケージをインストール中です。終わるか中止してから編集してください' };
  }
  const target = resolveEditablePath(script, filePath);
  if (target.error) return { ok: false, error: target.error };
  const info = typeOfName(target.relPath);
  if (!info) return { ok: false, error: 'このファイルはエディタで編集できません' };
  const body = String(content ?? '');
  const bytes = Buffer.byteLength(body, 'utf8');
  const limit = isStaticType(info.type) ? MAX_STATIC_BYTES : MAX_SCRIPT_BYTES;
  if (bytes > limit) {
    return { ok: false, error: `コードが大きすぎます（上限 ${Math.round(limit / 1024)}KB）` };
  }
  if (info.type === 'javascript' || info.type === 'typescript') {
    const syntaxError = checkJsSyntax(body, info.ext, script.nodeVersion || 'auto');
    if (syntaxError) return { ok: false, error: syntaxError };
  } else if (info.type === 'python') {
    const syntaxError = checkPythonSyntax(body, script.pythonVersion || 'auto');
    if (syntaxError) return { ok: false, error: syntaxError };
  } else if (['php', 'ruby', 'go'].includes(info.type)) {
    const syntaxError = checkExtraSyntax(body, info.type);
    if (syntaxError) return { ok: false, error: syntaxError };
  } else if (info.ext === '.json') {
    try { JSON.parse(body); } catch (err) {
      return { ok: false, error: `JSONの形式エラーがあります: ${err.message}` };
    }
  }
  const dangerous = scanDangerous(body, info.type);
  if (dangerous.length > 0) {
    return {
      ok: false,
      error: `危険な操作が含まれているため保存できません: ${dangerous.join('、')}`,
      dangerous,
    };
  }
  let oldSize = 0;
  try { oldSize = fs.statSync(target.absPath).size; } catch { /* 新規扱い */ }
  const tmp = `${target.absPath}.tmp-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, target.absPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* 無視 */ }
    return { ok: false, error: `保存できませんでした: ${err.message}` };
  }
  script.size = Math.max(0, (script.size || 0) + bytes - oldSize);
  script.updatedAt = new Date().toISOString();
  const manifestChanged = ['package.json', 'requirements.txt']
    .includes(path.posix.basename(target.relPath));
  // ビルド対象サイトはソース編集で要再ビルドにする（成果物フォルダ内は除く）
  if (script.buildCommand
    && !BUILD_OUTPUT_DIRS.some((dir) => target.relPath.startsWith(`${dir}/`))) {
    script.buildStale = true;
  }
  const run = running.get(script.id);
  let note = '';
  if (run && !run.static) {
    run.needsRestart = true;
    run.ping = null;
    note = '起動中のため、再起動で新しいコードが反映されます';
    pushLog(run, `[runner] コードを編集しました: ${target.relPath}（再起動で反映されます）`);
  } else if (run) {
    note = '静的ファイルのため表示にすぐ反映されます';
  }
  try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
  console.log(`スクリプト編集: ${script.name} (${script.id}) ${target.relPath}`);
  return {
    ok: true,
    message: `「${target.relPath}」を保存しました${note ? `。${note}` : ''}`
      + (manifestChanged && depsInfo(script).needsInstall
        ? '。依存パッケージ／ビルドが変わったため「📦 インストール」が必要です'
          + (script.autoInstall !== false ? '（自動インストールONなら次回起動前に自動で入ります）' : '')
        : ''),
    code: { id: script.id, name: script.name, path: target.relPath, content: body },
    script: publicScript(script),
  };
}

// ---------- ピング確認・再起動 ----------

/**
 * ピング確認。WebアプリはHTTP応答時間、静的ファイルは表示可否、
 * Bot用はプロセス稼働状態と最終ログ時刻を返す。
 */
async function pingScript(id) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  const entry = running.get(script.id);
  const checkedAt = new Date().toISOString();
  if (!entry) {
    return {
      ok: true,
      ping: { status: 'stopped', ms: null, checkedAt, message: '停止中です' },
      message: `「${script.name}」は停止中です`,
      script: publicScript(script),
    };
  }
  if (entry.pingInFlight) {
    return { ok: true, ping: entry.ping || null, message: 'ピング確認中です', script: publicScript(script) };
  }
  entry.pingInFlight = true;
  try {
    let ping;
    if (entry.static) {
      const started = Date.now();
      const filePath = script.type === 'zip'
        ? path.join(projectRootPath(script), script.entry || 'index.html')
        : scriptPath(script);
      const exists = fs.existsSync(filePath);
      ping = {
        status: exists ? 'ok' : 'error',
        ms: Date.now() - started,
        httpStatus: exists ? 200 : null,
        checkedAt,
        message: exists ? '静的ファイルを表示できます' : 'ファイルが見つかりません',
      };
    } else if (scriptKind(script) === 'bot') {
      let alive = false;
      if (entry.child && entry.child.pid) {
        try { process.kill(entry.child.pid, 0); alive = true; } catch { alive = false; }
      }
      ping = {
        status: alive ? 'ok' : (entry.restartTimer ? 'restarting' : 'error'),
        ms: null,
        checkedAt,
        uptimeMs: Date.now() - entry.startedAt,
        lastLogAt: entry.lastLogAt ? new Date(entry.lastLogAt).toISOString() : null,
        restartCount: entry.restartCount || 0,
        message: alive
          ? (entry.ttsStatus
            ? `${entry.ttsStatus.label}（参加${entry.ttsStatus.guildCount}サーバー・接続${entry.ttsStatus.connectedCount}件・待ち${entry.ttsStatus.queueTotal}件）`
            : (isTtsBotScript(script)
              ? '⏳ 読み上げBot起動中… Discordログイン・コマンド登録待ち（ログで確認できます）'
              : 'Botプロセス稼働中'))
          : (entry.restartTimer ? '自動再起動待ちです' : 'Botプロセスが見つかりません'),
      };
    } else if (!entry.child || !entry.port) {
      ping = {
        status: entry.restartTimer ? 'restarting' : 'error',
        ms: null,
        checkedAt,
        message: entry.restartTimer ? '再起動待ちです' : 'プロセスが起動していません',
      };
    } else {
      ping = await new Promise((resolve) => {
        const started = Date.now();
        const req = http.get({
          host: '127.0.0.1', port: entry.port, path: '/', timeout: 3000,
          agent: proxyAgent, // プロキシと同じ接続プールを使い回す
        }, (res) => {
          res.resume();
          res.on('end', () => resolve({
            status: 'ok',
            ms: Date.now() - started,
            httpStatus: res.statusCode,
            checkedAt,
            message: `HTTP ${res.statusCode} で応答しました`,
          }));
          res.on('error', () => resolve({
            status: 'error', ms: Date.now() - started, checkedAt,
            message: '応答の読み取りに失敗しました',
          }));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', (err) => resolve({
          status: 'no-response',
          ms: Date.now() - started,
          checkedAt,
          message: err.message === 'timeout'
            ? '3秒以内に応答がありませんでした（処理が重いか、PORTで待ち受けていない可能性があります）'
            : 'Webサーバーが応答しません（環境変数 PORT で待ち受けているか、ログを確認してください）',
        }));
      });
    }
    entry.ping = ping;
    const summary = ping.ms != null
      ? `🏓 ${ping.ms}ms（${ping.message}）`
      : `🏓 ${ping.message}${ping.lastLogAt ? ` ／ 最終ログ ${new Date(ping.lastLogAt).toLocaleTimeString('ja-JP')}` : ''}`;
    return { ok: true, ping, message: `「${script.name}」${summary}`, script: publicScript(script) };
  } finally {
    entry.pingInFlight = false;
  }
}

/** 再起動（停止→起動）。編集・置き換えの反映に使う。停止中ならそのまま起動 */
async function restartScript(id) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  if (!running.has(script.id)) {
    const started = await runScript(script.id);
    if (!started.ok) return started;
    return { ok: true, message: `「${script.name}」を起動しました`, script: started.script };
  }
  const stopped = stopScript(script.id);
  if (!stopped.ok) return stopped;
  const entry = running.get(script.id);
  if (entry) {
    entry.stopReason = '再起動のため停止しました';
    // 終了通知を待つ（ポーリングしないので、止まった瞬間に次へ進める）
    await Promise.race([
      new Promise((resolve) => { (entry.exitWaiters ||= []).push(resolve); }),
      new Promise((resolve) => { setTimeout(resolve, 8000).unref(); }),
    ]);
  }
  if (running.has(script.id)) {
    return { ok: false, error: '停止に時間がかかっています。少し待ってから「起動」を押してください' };
  }
  const started = await runScript(script.id);
  if (!started.ok) {
    return { ok: false, error: `再起動できませんでした: ${started.error}`, script: publicScript(script) };
  }
  return { ok: true, message: `「${script.name}」を再起動しました（編集・置き換えが反映されています）`, script: started.script };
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
  clearTimeout(entry.restartTimer);
  entry.restartTimer = null;
  entry.memoryMb = 0; // メモリ予算の配分を返す
  running.delete(script.id);
  if (entry.exitWaiters) {
    for (const resolve of entry.exitWaiters.splice(0)) resolve();
  }
  const reason = entry.stopReason
    || (signal ? `停止しました（${signal}）` : `終了しました（終了コード ${code}）`);
  pushLog(entry, `[runner] ${reason}`);
  script.lastLogs = entry.logs.slice(-MAX_LOG_LINES);
  script.lastExit = { at: new Date().toISOString(), code, signal, reason };
  try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
  console.log(`スクリプト終了: ${script.name} (${script.id}) ${reason}`);
}

function armAutoStop(script, entry) {
  clearTimeout(entry.timer);
  const limitMs = kindRuntimeMs(entry.kind);
  // setTimeoutの上限（約24.8日）を超えないよう、残り時間で再武装する
  const remaining = entry.deadlineAt - Date.now();
  if (remaining <= 0) {
    entry.stopReason = `実行時間の上限（${Math.round(limitMs / 60000)}分）に達したため自動停止しました`;
    pushLog(entry, `[runner] ${entry.stopReason}`);
    if (entry.child) {
      entry.child.kill('SIGTERM');
      setTimeout(() => { try { entry.child.kill('SIGKILL'); } catch { /* 終了済み */ } }, 5000).unref();
    } else {
      finishEntry(script, entry, null, null);
    }
    return;
  }
  entry.timer = setTimeout(() => armAutoStop(script, entry), Math.min(remaining, 60 * 60 * 1000));
  entry.timer.unref();
}

/**
 * プロセスを1回分起動して entry に紐づける。
 * Bot用の自動再起動でも同じ entry（ログ・枠・期限）を引き継ぐ。
 * 失敗したら {error}、成功したら {} を返す。
 */
async function spawnInto(script, entry) {
  const kind = entry.kind;
  const work = workPath(script.id);
  fs.mkdirSync(work, { recursive: true });
  const isZip = script.type === 'zip';
  const effectiveType = isZip ? script.entryType : script.type;
  const rootDir = isZip ? projectRootPath(script) : work;
  const entryPath = isZip ? path.join(rootDir, script.entry) : scriptPath(script);
  const cwd = isZip ? rootDir : work;
  if (isZip && !fs.existsSync(entryPath)) {
    return { error: '展開済みファイルが見つかりません。再アップロードしてください' };
  }

  const port = await allocatePort();
  if (!port) return { error: 'ポートを確保できませんでした。もう一度お試しください' };

  // 環境変数は最小限だけ。BOT_TOKEN等の秘密情報は渡さない。
  // PORT / HOST はWebアプリ用（コード側は process.env.PORT / os.getenv("PORT") で読める）。
  const baseEnv = {
    // オーナーがこのスクリプト用に入力した環境変数（DISCORD_TOKEN等）。
    // ホスト側の秘密情報は含めない。予約名は下の固定値で上書きされる。
    ...(script.envVars || {}),
    NODE_ENV: 'production',
    TZ: process.env.TZ || 'Asia/Tokyo',
    LANG: 'C.UTF-8',
    HOME: work,
    // ffmpeg等（読み上げBotのボイス再生）を子プロセスから見つけられるように
    PATH: '/usr/local/bin:/usr/bin:/bin',
    PORT: String(port),
    HOST: '127.0.0.1',
    // 子プロセスのスレッドプールを絞り、同時実行時のメモリ・CPU競合を減らす
    UV_THREADPOOL_SIZE: '2',
  };
  const limitMs = kindRuntimeMs(kind);

  let command;
  let args;
  let env;
  let note;
  let allocatedMb = 0; // メモリ予算からこのプロセスへ配分する分
  if (effectiveType === 'python') {
    const resolved = resolveRuntime('python', script.pythonVersion || 'auto');
    if (!resolved.runtime) return { error: resolved.error };
    const py = resolved.runtime;
    // requirements.txt をインストール済みなら .venv のPythonで起動する
    const venvPython = isZip ? path.join(rootDir, '.venv', 'bin', 'python') : null;
    const useVenv = Boolean(venvPython && fs.existsSync(venvPython)
      && script.depsState && script.depsState.pip);
    command = useVenv ? venvPython : py.bin;
    // リソース上限をかけてから本来のファイルを実行するラッパー。
    // sys.argv[1] にポートを渡す（sys.argv[0] はファイル名）。
    const wrapper = [
      'import resource, runpy, sys',
      `resource.setrlimit(resource.RLIMIT_AS, (${PYTHON_MEMORY_MB * 1024 * 1024}, ${PYTHON_MEMORY_MB * 1024 * 1024}))`,
      `resource.setrlimit(resource.RLIMIT_CPU, (${Math.ceil(limitMs / 1000) + 30}, ${Math.ceil(limitMs / 1000) + 60}))`,
      'resource.setrlimit(resource.RLIMIT_FSIZE, (10485760, 10485760))',
      'resource.setrlimit(resource.RLIMIT_NOFILE, (256, 256))',
      'target = sys.argv[1]',
      'sys.path.insert(0, sys.argv[3])',
      // bytecodeキャッシュを作業フォルダに置き、2回目以降のimportを速くする
      // （-Iでは環境変数が無視されるため、ここで直接指定する）
      'sys.pycache_prefix = sys.argv[4]',
      'sys.argv = [target, sys.argv[2]]',
      "runpy.run_path(target, run_name='__main__')",
    ].join('\n');
    args = ['-I', '-u', '-c', wrapper, entryPath, String(port), rootDir,
      path.join(work, '.pycache')];
    env = {
      ...baseEnv,
      PYTHONUNBUFFERED: '1',
      PYTHONNOUSERSITE: '1',
    };
    note = `${py.label}${useVenv ? '・.venv（pipインストール済み）' : ''}・メモリ上限${PYTHON_MEMORY_MB}MB`;
  } else if (['php', 'ruby', 'go'].includes(effectiveType)) {
    const info = extraRuntimeInfo(effectiveType);
    if (!info.available) return { error: info.message };
    command = info.bin;
    env = { ...baseEnv };
    if (effectiveType === 'php') {
      // PHP内蔵サーバーで配信（Zipはプロジェクトルート、単体はそのファイルをルーターに）
      const docRoot = isZip ? rootDir : work;
      allocatedMb = memoryMbForNext();
      args = ['-d', `memory_limit=${allocatedMb}M`,
        '-S', `127.0.0.1:${port}`, '-t', docRoot];
      if (!isZip) args.push(entryPath);
      else if (script.entry && script.entry !== 'index.php') args.push(entryPath);
      note = `${info.label} ${info.version}・内蔵サーバー`;
    } else if (effectiveType === 'ruby') {
      args = [entryPath, String(port)];
      note = `${info.label} ${info.version}`;
    } else {
      // Go: go run（キャッシュは作業フォルダ内、モジュール取得はしない）
      args = ['run', entryPath, String(port)];
      env.GOCACHE = path.join(work, '.gocache');
      env.GOPATH = path.join(work, '.gopath');
      env.GOPROXY = 'off';
      env.GOFLAGS = '-mod=mod';
      note = `${info.label} ${info.version}・go run`;
    }
  } else {
    const resolved = resolveRuntime('node', script.nodeVersion || 'auto');
    if (!resolved.runtime) return { error: resolved.error };
    const node = resolved.runtime;
    command = node.bin;
    const memoryMb = memoryMbForNext();
    allocatedMb = memoryMb;
    // semi-spaceは配分に合わせて絞る（小さい配分でもGCが回りやすくする）
    const semiSpaceMb = memoryMb >= 96 ? 4 : memoryMb >= 64 ? 2 : 1;
    args = [`--max-old-space-size=${memoryMb}`, `--max-semi-space-size=${semiSpaceMb}`];
    if (effectiveType === 'typescript') {
      const entryExt = path.extname(entryPath).toLowerCase();
      const stripFlag = tsFlag(entryExt, node.version);
      if (!stripFlag) {
        return {
          error: `選択したNode（${node.version}）ではTypeScriptを実行できません。Node 22.6以降を選んでください`,
        };
      }
      args.push(stripFlag, '--no-warnings');
    }
    const flag = permissionFlag(node.version);
    if (flag) {
      args.push(
        flag,
        `--allow-fs-read=${work}`,
        `--allow-fs-read=${rootDir}`,
        `--allow-fs-read=${entryPath}`,
        `--allow-fs-write=${work}`,
      );
      // Zipプロジェクトは自フォルダ内への書き込みも許可（相対パスの静的配信・保存用）
      if (isZip) args.push(`--allow-fs-write=${rootDir}`);
      // discord.js等のライブラリを使えるよう、アプリのnode_modulesだけ読み取り許可
      if (fs.existsSync(APP_NODE_MODULES)) {
        args.push(`--allow-fs-read=${APP_NODE_MODULES}`);
      }
    }
    // process.argv[2] にポートを渡す
    args.push(entryPath, String(port));
    env = {
      ...baseEnv,
      // discord.js等を解決できるよう、アプリのnode_modulesを参照先に入れる
      NODE_PATH: APP_NODE_MODULES,
      // モジュールのコンパイルキャッシュで2回目以降の起動を速くする
      // （Node 22.1+。古いNodeでは無視される。書き込み先は作業フォルダ内）
      NODE_COMPILE_CACHE: path.join(work, '.node-compile-cache'),
    };
    note = `${node.label}${effectiveType === 'typescript' ? '・TypeScript' : ''}・メモリ上限${memoryMb}MB${flag ? '・権限モデル有効' : '・⚠️このNodeでは権限モデルが使えません'}`;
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
    return { error: `起動できませんでした: ${err.message}` };
  }

  entry.child = child;
  entry.memoryMb = allocatedMb;
  entry.port = port;
  entry.spawnedAt = Date.now();
  entry.needsRestart = false; // 起動時点で最新のファイルが反映される
  entry.ping = null;
  entry.ttsStatus = null; // 読み上げBotは起動完了通知が来るまで「起動中」表示
  pushLog(entry, `[runner] ${entry.restartCount > 0 ? `再起動しました（${entry.restartCount}回目）` : '起動しました'}: ${script.name}`
    + `${isZip ? `（入口: ${script.entry}・${script.fileCount}ファイル）` : ''}`
    + `（${kind === 'bot' ? '🤖 Bot用・常駐' : '🌐 Webサイト用'}・自動停止まで最大${Math.round(limitMs / 60000)}分・${note}`
    + `${kind === 'bot' && script.autoRestart ? `・自動再起動ON（最大${BOT_MAX_RESTARTS}回）` : ''}）`);
  if (kind === 'web') {
    pushLog(entry, `[runner] Webアプリの場合は PORT=${port}（HOST=127.0.0.1）で待ち受けてください。`
      + `オーナー用URL: /runner/app/${script.id}/`
      + (script.public ? ` ／ 公開URL: /app/${script.id}/` : '（非公開）'));
  }

  const onData = (chunk) => {
    entry.outputBytes += chunk.length;
    pushLogChunk(entry, chunk);
    if (entry.outputBytes > MAX_OUTPUT_BYTES && !entry.stopReason) {
      entry.stopReason = 'ログ出力が多すぎるため自動停止しました';
      pushLog(entry, `[runner] ${entry.stopReason}`);
      child.kill('SIGTERM');
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);

  child.on('error', (err) => {
    pushLog(entry, `[runner] 起動エラー: ${err.message}`);
  });
  child.on('exit', (code, signal) => {
    if (entry.logBuffer) {
      pushLog(entry, entry.logBuffer);
      entry.logBuffer = '';
    }
    entry.child = null;
    entry.memoryMb = 0; // メモリ予算の配分を返す（再起動時に再配分する）
    // Bot用・自動再起動ONで、予期しない終了（手動停止・上限停止以外）なら再起動する
    const ranMs = Date.now() - (entry.spawnedAt || entry.startedAt);
    if (ranMs > 5 * 60 * 1000) entry.restartCount = 0; // 長く動いたら回数をリセット
    const canRestart = kind === 'bot' && script.autoRestart && !entry.stopReason
      && entry.restartCount < BOT_MAX_RESTARTS
      && Date.now() < entry.deadlineAt;
    if (!canRestart) {
      finishEntry(script, entry, code, signal);
      return;
    }
    entry.restartCount += 1;
    const delaySec = Math.min(60, 2 * (2 ** (entry.restartCount - 1)));
    pushLog(entry, `[runner] 終了しました（終了コード ${code}${signal ? ` / ${signal}` : ''}）。`
      + `${delaySec}秒後に自動再起動します（${entry.restartCount}/${BOT_MAX_RESTARTS}回目）`);
    script.lastLogs = entry.logs.slice(-MAX_LOG_LINES);
    try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
    entry.restartTimer = setTimeout(async () => {
      entry.restartTimer = null;
      if (entry.stopReason || !running.has(script.id)) return;
      const result = await spawnInto(script, entry);
      if (result.error) {
        entry.stopReason = `自動再起動できませんでした: ${result.error}`;
        finishEntry(script, entry, null, null);
      }
    }, delaySec * 1000);
    entry.restartTimer.unref();
  });

  console.log(`スクリプト起動: ${script.name} (${script.id}) kind=${kind} pid=${child.pid} port=${port}`);
  return {};
}

async function runScript(id) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  if (running.has(script.id)) return { ok: false, error: 'すでに起動中です' };
  const kind = scriptKind(script);
  ensureDirs();
  const work = workPath(script.id);
  fs.mkdirSync(work, { recursive: true });
  const isZip = script.type === 'zip';
  const effectiveType = isZip ? script.entryType : script.type;
  const isStatic = effectiveType === 'html' || effectiveType === 'static';
  // 静的サイトはプロセスを起動しないので別枠（多めに同時表示可）。
  // プロセス枠は静的を除いて数える（静的が枠を食わない）
  if (isStatic) {
    if (runningStaticCount() >= MAX_RUNNING_STATIC) {
      return {
        ok: false,
        error: `静的サイトで同時に表示できるのは${MAX_RUNNING_STATIC}件までです`
          + '（環境変数 SCRIPT_MAX_RUNNING_STATIC で変更できます）',
      };
    }
  } else if (runningProcessCountOfKind(kind) >= kindLimit(kind)) {
    return {
      ok: false,
      error: `${kind === 'bot' ? '🤖 Bot用' : '🌐 Webサイト用'}で同時に起動できるのは${kindLimit(kind)}件までです`
        + '（もう一方の枠は別に使えます。環境変数 SCRIPT_MAX_RUNNING_WEB / SCRIPT_MAX_RUNNING_BOT で変更できます）',
    };
  }
  // ビルド対象サイトは成果物がまだ無くてもよい（下のインストール/ビルドで作る）
  if (isZip && !script.buildCommand
    && !fs.existsSync(path.join(projectRootPath(script), script.entry))) {
    return { ok: false, error: '展開済みファイルが見つかりません。再アップロードしてください' };
  }
  if (kind === 'bot' && (effectiveType === 'html' || effectiveType === 'static')) {
    return { ok: false, error: 'HTML・静的ファイルはWebサイト用のみです。用途をWebサイト用に変えてください' };
  }
  // 依存パッケージ: 未インストールなら、自動インストールONのときは
  // 先にインストールして完了後に起動する。OFFなら案内して止める
  const deps = depsInfo(script);
  if (deps.error) return { ok: false, error: deps.error };
  if (deps.installing) {
    const entry0 = installs.get(script.id);
    if (entry0) entry0.autoStart = true;
    return {
      ok: true,
      message: `「${script.name}」は依存パッケージをインストール中です。完了したら自動で起動します`,
      script: publicScript(script),
    };
  }
  if (deps.needsInstall) {
    if (script.autoInstall !== false) {
      return installScript(script.id, { autoStart: true });
    }
    return {
      ok: false,
      error: '依存パッケージのインストール／ビルドが未完了です。先に「📦 インストール」を押してください'
        + '（自動インストールをONにすると起動前に自動で入ります）',
      script: publicScript(script),
    };
  }

  const entry = {
    child: null, port: null, static: false, kind,
    startedAt: Date.now(), spawnedAt: null,
    deadlineAt: Date.now() + kindRuntimeMs(kind),
    logs: [], logChars: 0, outputBytes: 0,
    timer: null, restartTimer: null, restartCount: 0, stopReason: null,
    ping: null, pingInFlight: false, lastLogAt: null, needsRestart: false,
    ttsStatus: null,
  };
  running.set(script.id, entry);

  // 静的HTML/ファイル/静的サイト(Zip): プロセスは起動せず表示するだけ
  if (isStatic) {
    entry.static = true;
    pushLog(entry, `[runner] ${isZip ? `静的サイトを表示中です: ${script.name}（入口: ${script.entry}・${script.fileCount}ファイル）` : `静的ファイルを表示中です: ${script.name}`}（自動停止まで最大${Math.round(MAX_RUNTIME_MS / 60000)}分）`);
    pushLog(entry, `[runner] オーナー用URL: /runner/app/${script.id}/`
      + (script.public ? ` ／ 公開URL: /app/${script.id}/` : '（非公開。公開するには「公開する」を押してください）'));
    armAutoStop(script, entry);
    console.log(`HTML表示開始: ${script.name} (${script.id})`);
    return { ok: true, script: publicScript(script) };
  }

  const result = await spawnInto(script, entry);
  if (result.error) {
    running.delete(script.id);
    return { ok: false, error: result.error };
  }
  armAutoStop(script, entry);
  return { ok: true, script: publicScript(script) };
}

function stopScript(id) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  const entry = running.get(script.id);
  if (!entry) {
    if (installs.has(script.id)) return cancelInstall(script.id);
    return { ok: false, error: '起動していません' };
  }
  entry.stopReason = 'オーナーが停止しました';
  pushLog(entry, '[runner] 停止します…');
  clearTimeout(entry.restartTimer);
  entry.restartTimer = null;
  if (entry.child) {
    entry.child.kill('SIGTERM');
    setTimeout(() => { try { entry.child.kill('SIGKILL'); } catch { /* 終了済み */ } }, 5000).unref();
  } else {
    finishEntry(script, entry, null, null);
  }
  return { ok: true, message: `「${script.name}」を停止しています` };
}

/**
 * 用途・ランタイムバージョン・自動再起動の設定変更（オーナーのみ）。
 * 起動中でも変更でき、次回起動（自動再起動含む）から反映される。
 * ただし用途変更は枠が変わるため停止中のみ。
 */
function configureScript(id, options) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  const opts = options && typeof options === 'object' ? options : {};
  const nextKind = opts.kind === undefined ? scriptKind(script) : (opts.kind === 'bot' ? 'bot' : 'web');
  if (nextKind !== scriptKind(script) && running.has(script.id)) {
    return { ok: false, error: '用途（Webサイト用／Bot用）の変更は停止中のみできます。先に停止してください' };
  }
  const effectiveType = script.type === 'zip' ? script.entryType : script.type;
  if (nextKind === 'bot' && (effectiveType === 'html' || effectiveType === 'static')) {
    return { ok: false, error: 'HTML・静的ファイルはWebサイト用のみです' };
  }
  const nodeVersion = opts.nodeVersion === undefined
    ? (script.nodeVersion || 'auto')
    : normalizeRuntimeSelection('node', opts.nodeVersion);
  const pythonVersion = opts.pythonVersion === undefined
    ? (script.pythonVersion || 'auto')
    : normalizeRuntimeSelection('python', opts.pythonVersion);
  if (!nodeVersion || !pythonVersion) {
    return { ok: false, error: 'ランタイムバージョンの指定が正しくありません（例: auto / node-22 / python-3.11）' };
  }
  script.kind = nextKind;
  script.nodeVersion = nodeVersion;
  script.pythonVersion = pythonVersion;
  if (opts.envVars !== undefined) {
    const envCheck = validateEnvVars(opts.envVars);
    if (envCheck.error) return { ok: false, error: envCheck.error };
    // 空文字で送られた名前は削除、それ以外は上書き（既存の他は保持）
    const merged = { ...(script.envVars || {}) };
    for (const [name, value] of Object.entries(opts.envVars || {})) {
      if (String(value ?? '')) merged[name] = String(value);
      else delete merged[name];
    }
    script.envVars = merged;
  }
  if (opts.autoRestart !== undefined) script.autoRestart = Boolean(opts.autoRestart);
  if (opts.autoInstall !== undefined) script.autoInstall = Boolean(opts.autoInstall);
  if (nextKind !== 'bot') {
    script.autoRestart = false;
  } else {
    script.public = false; // Bot用は公開URLなし
  }
  try { saveMeta(scripts); } catch { /* 保存失敗は無視 */ }
  const pub = publicScript(script);
  return {
    ok: true,
    message: `「${script.name}」の設定を保存しました（${pub.kindLabel}・${pub.runtimeLabel}`
      + `${script.autoRestart ? '・自動再起動ON' : ''}`
      + `${script.autoInstall !== false ? '・自動インストールON' : '・自動インストールOFF'}）`
      + (running.has(script.id) ? '。次回起動から反映されます' : ''),
    script: pub,
  };
}

/**
 * 公開ON/OFF（オーナーのみがAPI経由で呼ぶ）。Webサイト用のみ。
 * 公開ONのときは未起動なら自動で起動する。
 */
async function setPublic(id, isPublic) {
  const script = findScript(id);
  if (!script) return { ok: false, error: 'そのファイルは見つかりませんでした' };
  if (scriptKind(script) !== 'web') {
    return { ok: false, error: '公開URLはWebサイト用のみです。Bot用（常駐）は公開できません' };
  }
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
  if (installs.has(script.id)) {
    return { ok: false, error: '依存パッケージをインストール中です。終わるか中止してから削除してください' };
  }
  scripts = scripts.filter((s) => s.id !== script.id);
  if (script.type === 'zip') {
    try { fs.rmSync(projectPath(script.id), { recursive: true, force: true }); } catch { /* 無視 */ }
  } else {
    try { fs.unlinkSync(scriptPath(script)); } catch { /* なければ無視 */ }
  }
  try { fs.rmSync(workPath(script.id), { recursive: true, force: true }); } catch { /* 無視 */ }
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
  return Boolean(script && scriptKind(script) === 'web' && script.public && running.has(script.id));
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
  if (publicHits.size > 5000) {
    for (const [k, list] of publicHits) {
      if (!list.length || now - list[list.length - 1] >= 60000) publicHits.delete(k);
    }
  }
  return hits.length > PUBLIC_RATE_LIMIT;
}

/**
 * Netlify形式の _redirects を読む（内部パスのみ・200/301/302/307/308）。
 * 例: /old /new 301 ／ /api/* /api/:splat 200 ／ /* /index.html 200
 */
function parseRedirects(serveRoot) {
  // 毎リクエストでファイルを読まないよう短時間キャッシュする
  // （_redirects を編集した場合は最大2秒で反映される）
  const cached = redirectsCache.get(serveRoot);
  if (cached && cached.expiresAt > Date.now()) return cached.rules;
  const rules = [];
  for (const name of ['_redirects', 'public/_redirects']) {
    let raw = null;
    try { raw = fs.readFileSync(path.join(serveRoot, name), 'utf8'); } catch { continue; }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;
      const [from, to] = parts;
      const status = Number(parts[2]) || 301;
      if (!from.startsWith('/') || !to.startsWith('/') || to.startsWith('//')) continue;
      if (![200, 301, 302, 307, 308].includes(status)) continue;
      rules.push({ from, to, status });
      if (rules.length >= 100) break;
    }
    if (rules.length) break;
  }
  if (redirectsCache.size > 100) redirectsCache.clear();
  redirectsCache.set(serveRoot, { rules, expiresAt: Date.now() + 2000 });
  return rules;
}

function matchRedirect(rules, pathname) {
  for (const rule of rules) {
    if (rule.from.endsWith('/*')) {
      const prefix = rule.from.slice(0, -1); // '/api/'
      if (pathname.startsWith(prefix)) {
        const splat = pathname.slice(prefix.length);
        return { to: rule.to.replace(':splat', splat), status: rule.status };
      }
    } else if (rule.from === pathname) {
      return { to: rule.to, status: rule.status };
    }
  }
  return null;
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
    // 非公開・未起動・不存在・Bot用は区別せず404（存在を漏らさない）
    if (!script || scriptKind(script) !== 'web' || !script.public || !entry) {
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
  } else if (scriptKind(script) !== 'web') {
    sendAppHtml(res, 404, '見つかりません', 'Bot用（常駐）にはWeb表示URLがありません。ログは /runner で確認できます。');
    return true;
  } else if (!entry) {
    sendAppHtml(res, 503, '停止中です', 'このアプリは起動していません。/runner から「起動」を押してください。');
    return true;
  }

  // 静的⇔プロセスの種類変更後は、再起動まで配信を止める（ソース漏れ防止）
  if (entry.needsRestart && entry.static !== isStaticType(effectiveTypeOf(script))) {
    sendAppHtml(res, 503, '更新中です', 'ファイルが更新されました。/runner で「再起動」を押すと表示されます。');
    return true;
  }

  const cleanSub = subPath && subPath !== '/' ? subPath : '/';

  // 静的ファイル / 静的サイト（Zip）
  if (entry.static) {
    let filePath = null;
    let fileStat = null; // 候補探索で取得したstatを配信側でも使い回す
    let statusOverride = 200;
    if (script.type === 'zip') {
      // 入口が dist/index.html 等の場合はそのフォルダを配信ルートにする
      const entryDir = path.posix.dirname(script.entry || 'index.html');
      const serveRoot = path.resolve(path.join(
        projectRootPath(script),
        entryDir === '.' ? '' : entryDir,
      ));
      const projectRoot = path.resolve(projectRootPath(script));
      let relPath;
      try { relPath = decodeURIComponent(cleanSub).replace(/^\/+/, ''); } catch {
        sendAppHtml(res, 400, '不正なURLです', 'URLを確認してください。');
        return true;
      }
      const inside = (candidate) => candidate === serveRoot
        || candidate.startsWith(serveRoot + path.sep);
      const resolveRel = (rel) => {
        const candidate = path.resolve(path.join(serveRoot, rel));
        return inside(candidate) ? candidate : null;
      };
      const statOf = (candidate) => {
        try {
          if (!candidate) return null;
          const st = fs.statSync(candidate);
          return st.isFile() ? st : null;
        } catch { return null; }
      };
      if (!relPath) relPath = path.posix.basename(script.entry || 'index.html');

      // _redirects（配信ルート→プロジェクトルートの順で探す）
      let redirectRules = parseRedirects(serveRoot);
      if (!redirectRules.length && serveRoot !== projectRoot) {
        redirectRules = parseRedirects(projectRoot);
      }
      const redirect = matchRedirect(redirectRules, `/${relPath}`);
      if (redirect && redirect.status !== 200) {
        const prefix = mode === 'public' ? `/app/${script.id}` : `/runner/app/${script.id}`;
        res.writeHead(redirect.status, { Location: prefix + redirect.to });
        res.end();
        return true;
      }
      if (redirect && redirect.status === 200) {
        relPath = redirect.to.replace(/^\/+/, '') || path.posix.basename(script.entry || 'index.html');
      }

      // 通常ファイル → ディレクトリindex → クリーンURL（/about → about.html）
      const candidates = [
        relPath,
        `${relPath.replace(/\/$/, '')}/index.html`,
        `${relPath.replace(/\/$/, '')}/index.htm`,
      ];
      if (!path.posix.extname(relPath)) {
        candidates.push(`${relPath}.html`, `${relPath}.htm`);
      }
      for (const cand of candidates) {
        const resolved = resolveRel(cand);
        const st = statOf(resolved);
        if (st) { filePath = resolved; fileStat = st; break; }
      }
      if (!filePath) {
        if (relPath.startsWith('api/')) {
          // APIパスはHTMLではなくJSONで404（フロントのfetchが壊れないように）
          res.writeHead(404, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*',
          });
          res.end(JSON.stringify({ error: 'not found', path: `/${relPath}` }));
          return true;
        }
        const accept = String(req.headers.accept || '');
        const wantsHtml = !accept || accept.includes('text/html') || accept.includes('*/*');
        if (!path.posix.extname(relPath) && wantsHtml) {
          // SPA用フォールバック: 拡張子のないパスは入口HTMLを返す
          filePath = path.join(projectRoot, script.entry);
        } else {
          // カスタム404ページがあれば使う
          const custom404 = ['404.html', '404.htm']
            .map((name) => resolveRel(name))
            .find((candidate) => statOf(candidate));
          if (custom404) {
            filePath = custom404;
            fileStat = statOf(custom404);
            statusOverride = 404;
          } else {
            sendAppHtml(res, 404, '見つかりません', 'そのファイルはありません。');
            return true;
          }
        }
      }
    } else {
      if (cleanSub !== '/' && cleanSub !== `/${script.name}`) {
        sendAppHtml(res, 404, '見つかりません', 'このページにはそのファイルがありません。');
        return true;
      }
      filePath = scriptPath(script);
    }
    let stat;
    try {
      stat = fileStat || fs.statSync(filePath);
      if (!stat.isFile()) throw new Error('not a file');
    } catch {
      sendAppHtml(res, 500, '読み込めませんでした', 'ファイルが見つかりません。');
      return true;
    }
    const ext = path.extname(filePath).toLowerCase();
    // ETagで再検証させ、変わっていなければ304（本文なし）で返す。
    // ファイル全体をメモリに読まずストリーム配信する。
    const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    // ハッシュ付きアセット（Vite等の assets/index-AbCd1234.js）は長期キャッシュ可
    const hashedAsset = /[-.][A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i.test(path.basename(filePath));
    const headers = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      ETag: etag,
      'Last-Modified': stat.mtime.toUTCString(),
      'Cache-Control': hashedAsset && statusOverride === 200
        ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'bytes',
    };
    if (ext === '.html' || ext === '.htm' || ext === '.svg') {
      // 公開ページのスクリプトから管理API等を操作できないよう隔離する
      headers['Content-Security-Policy'] =
        'sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads';
    }
    if (req.headers['if-none-match'] === etag && statusOverride === 200) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    // テキスト系はgzip結果をキャッシュして配信する（転送量を減らして速くする）。
    // Range指定時は素のバイト列が必要なので圧縮しない。
    if (statusOverride === 200 && !req.headers.range
      && (req.method === 'GET' || req.method === 'HEAD')
      && STATIC_GZIP_TYPES.has(ext)
      && stat.size >= 1024 && stat.size <= 512 * 1024
      && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
      let cachedGz = staticGzipCache.get(filePath);
      if (!cachedGz || cachedGz.etag !== etag) {
        try {
          const gz = zlib.gzipSync(fs.readFileSync(filePath), { level: 6 });
          if (cachedGz) staticGzipCacheBytes -= cachedGz.bytes;
          cachedGz = { etag, gz, bytes: gz.length };
          // キャッシュ上限を超えたら古いものから捨てる（Mapの挿入順）
          while (staticGzipCacheBytes + gz.length > STATIC_GZIP_CACHE_MAX_BYTES
            && staticGzipCache.size) {
            const oldestKey = staticGzipCache.keys().next().value;
            staticGzipCacheBytes -= staticGzipCache.get(oldestKey).bytes;
            staticGzipCache.delete(oldestKey);
          }
          staticGzipCache.set(filePath, cachedGz);
          staticGzipCacheBytes += gz.length;
        } catch { cachedGz = null; }
      }
      if (cachedGz && cachedGz.gz.length < stat.size) {
        const gzHeaders = {
          ...headers,
          'Content-Encoding': 'gzip',
          'Content-Length': cachedGz.gz.length,
          Vary: 'Accept-Encoding',
        };
        delete gzHeaders['Accept-Ranges'];
        res.writeHead(200, gzHeaders);
        res.end(req.method === 'HEAD' ? undefined : cachedGz.gz);
        return true;
      }
    }
    // Rangeリクエスト（動画・音声のシーク等）
    let startByte = 0;
    let endByte = stat.size - 1;
    let status = statusOverride;
    const range = String(req.headers.range || '').match(/^bytes=(\d*)-(\d*)$/);
    if (range && stat.size > 0 && statusOverride === 200) {
      if (range[1] === '' && range[2] !== '') {
        startByte = Math.max(0, stat.size - Number(range[2]));
      } else {
        startByte = Number(range[1]) || 0;
        if (range[2] !== '') endByte = Math.min(endByte, Number(range[2]));
      }
      if (startByte > endByte || startByte >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return true;
      }
      status = 206;
      headers['Content-Range'] = `bytes ${startByte}-${endByte}/${stat.size}`;
    }
    headers['Content-Length'] = Math.max(0, endByte - startByte + 1);
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || stat.size === 0) {
      res.end();
      return true;
    }
    const stream = fs.createReadStream(filePath, {
      start: startByte, end: endByte, highWaterMark: 256 * 1024,
    });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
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

  // リクエストサイズ上限は、Content-Lengthが分かる場合は転送前に弾く
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_PROXY_BODY_BYTES) {
    sendAppHtml(res, 413, 'リクエストが大きすぎます', '送信できるサイズの上限を超えています。');
    req.destroy();
    return true;
  }
  if (req.socket && typeof req.socket.setNoDelay === 'function') {
    req.socket.setNoDelay(true);
  }

  // リバースプロキシ（管理セッションCookie等はアプリへ渡さない）
  const headers = { ...req.headers };
  delete headers.cookie;
  delete headers.authorization;
  delete headers.connection;
  // Content-Lengthはそのまま渡す（上流がchunkedで待たずに処理できる）。
  // 転送中の実サイズも下で数えて上限を守る
  if (!Number.isFinite(declaredLength)) delete headers['content-length'];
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
    agent: proxyAgent,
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
    // 上流が詰まったら読み取りを止めてメモリに溜めない
    if (!upstream.write(chunk)) {
      req.pause();
      upstream.once('drain', () => req.resume());
    }
  });
  req.on('end', () => upstream.end());
  req.on('error', () => upstream.destroy());
  return true;
}

/**
 * WebSocket等のUpgradeリクエストを起動中Webアプリへプロキシする。
 * mode='public' は公開ONかつ起動中のみ。ownerは呼び出し側で認証済み前提。
 * 管理セッションCookie・Authorizationはアプリへ渡さない。
 */
function handleAppUpgrade(req, socket, head, id, subPath, search, mode) {
  const script = findScript(id);
  const entry = script ? running.get(script.id) : null;
  const allowed = script && scriptKind(script) === 'web' && entry && !entry.static
    && entry.child && entry.port
    && (mode !== 'public' || script.public);
  if (!allowed) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return true;
  }
  if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
  const upstream = net.connect(entry.port, '127.0.0.1', () => {
    upstream.setNoDelay(true);
    const headers = { ...req.headers };
    delete headers.cookie;
    delete headers.authorization;
    headers.host = `127.0.0.1:${entry.port}`;
    headers['x-forwarded-for'] = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '');
    headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || 'http';
    headers['x-forwarded-host'] = req.headers.host || '';
    headers['x-forwarded-prefix'] = mode === 'public' ? `/app/${script.id}` : `/runner/app/${script.id}`;
    const lines = [`${req.method} ${(subPath || '/') + (search || '')} HTTP/${req.httpVersion}`];
    for (const [name, value] of Object.entries(headers)) {
      if (Array.isArray(value)) value.forEach((v) => lines.push(`${name}: ${v}`));
      else if (value !== undefined) lines.push(`${name}: ${value}`);
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  return true;
}

module.exports = {
  listScripts,
  createSampleSite,
  uploadScript,
  uploadProject,
  createTtsBot,
  isMacMetadata,
  mediaToolsInfo,
  replaceScript,
  getScriptCode,
  updateScriptCode,
  pingScript,
  restartScript,
  installScript,
  cancelInstall,
  depsInfo,
  runScript,
  stopScript,
  configureScript,
  setPublic,
  runtimeCatalog,
  resolveRuntime,
  deleteScript,
  getScriptLogs,
  isPublicRunning,
  handleAppRequest,
  handleAppUpgrade,
  extraRuntimesInfo,
  validateBuildCommand,
  analyzePackageJson,
  scanDangerous,
  pythonInfo,
  parseZip,
  detectZipEntry,
  SUPPORTED_FORMATS,
  MAX_SCRIPT_BYTES,
  MAX_ZIP_BYTES,
};
