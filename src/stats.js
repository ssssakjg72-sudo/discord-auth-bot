'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Bot稼働状況（管理ページ表示用）の統計。
 * - プロセス起動時刻・Discordログイン完了時刻（メモリ上）
 * - 認証成功/失敗数、エラー総数と直近エラー（data/stats.json に保存。
 *   Render無料枠の再起動で消える場合があり、その場合は0から数え直す）
 * 個人情報（ユーザーID等）は保存しない。エラーの発生箇所とエラーIDだけ残す。
 */

const DATA_FILE = process.env.STATS_DATA_FILE
  || path.join(__dirname, '..', 'data', 'stats.json');
const MAX_RECENT_ERRORS = 100;

const processStartedAt = Date.now();
let botReadyAt = null;

let counters = {
  authSuccess: 0,
  authFailure: 0,
  errorTotal: 0,
  lastAuthSuccessAt: null,
  lastErrorAt: null,
  recentErrors: [],
};

try {
  const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (saved && typeof saved === 'object') {
    counters = {
      authSuccess: Number(saved.authSuccess) || 0,
      authFailure: Number(saved.authFailure) || 0,
      errorTotal: Number(saved.errorTotal) || 0,
      lastAuthSuccessAt: saved.lastAuthSuccessAt || null,
      lastErrorAt: saved.lastErrorAt || null,
      recentErrors: Array.isArray(saved.recentErrors)
        ? saved.recentErrors.slice(-MAX_RECENT_ERRORS)
        : [],
    };
  }
} catch {
  // 保存ファイルがなければ0から
}

// 認証・エラーが連続しても同期書き込みで処理を止めないよう、
// 短時間にまとめて一時ファイル経由で原子的に保存する。
let saveTimer = null;
let savePending = false;
let dirReady = false;

function writeSync() {
  savePending = false;
  try {
    if (!dirReady) {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      dirReady = true;
    }
    const tmp = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(counters));
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.warn('稼働統計の保存に失敗しました（メモリ上では有効です）:', err.message);
  }
}

function save() {
  savePending = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (savePending) writeSync();
  }, 500);
  if (saveTimer.unref) saveTimer.unref();
}

function flushStats() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (savePending) writeSync();
}

process.once('beforeExit', flushStats);

/** Discordログイン完了（ready）時に呼ぶ */
function markReady() {
  if (!botReadyAt) botReadyAt = Date.now();
}

function recordAuthSuccess() {
  counters.authSuccess += 1;
  counters.lastAuthSuccessAt = new Date().toISOString();
  save();
}

function recordAuthFailure() {
  counters.authFailure += 1;
  save();
}

/** reportError から呼ぶ。context は発生箇所の説明（秘密情報は含めないこと） */
function recordError(context, errorId) {
  const now = new Date();
  counters.errorTotal += 1;
  counters.lastErrorAt = now.toISOString();
  counters.recentErrors.push({
    at: now.toISOString(),
    context: String(context || '不明').slice(0, 200),
    errorId: errorId ? String(errorId).slice(0, 32) : null,
  });
  if (counters.recentErrors.length > MAX_RECENT_ERRORS) {
    counters.recentErrors = counters.recentErrors.slice(-MAX_RECENT_ERRORS);
  }
  save();
}

function countSince(ms) {
  const from = Date.now() - ms;
  let count = 0;
  // 時系列順に積まれているので、新しい方から見て範囲外で打ち切る
  for (let i = counters.recentErrors.length - 1; i >= 0; i -= 1) {
    const at = Date.parse(counters.recentErrors[i].at);
    if (!Number.isFinite(at)) continue;
    if (at < from) break;
    count += 1;
  }
  return count;
}

/** 管理ページ表示用のスナップショット */
function getStats() {
  return {
    processStartedAt: new Date(processStartedAt).toISOString(),
    uptimeMs: Date.now() - processStartedAt,
    botReadyAt: botReadyAt ? new Date(botReadyAt).toISOString() : null,
    botUptimeMs: botReadyAt ? Date.now() - botReadyAt : null,
    authSuccess: counters.authSuccess,
    authFailure: counters.authFailure,
    lastAuthSuccessAt: counters.lastAuthSuccessAt,
    errorTotal: counters.errorTotal,
    errorsLastHour: countSince(60 * 60 * 1000),
    errorsLastDay: countSince(24 * 60 * 60 * 1000),
    lastErrorAt: counters.lastErrorAt,
    // 直近エラー（新しい順・最大10件）。詳細はオーナー表示用
    recentErrors: counters.recentErrors.slice(-10).reverse(),
  };
}

module.exports = {
  markReady,
  recordAuthSuccess,
  recordAuthFailure,
  recordError,
  getStats,
  flushStats,
};
