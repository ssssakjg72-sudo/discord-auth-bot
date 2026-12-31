'use strict';

const fs = require('fs');
const path = require('path');

/**
 * メンテナンスモード（何だけ停止するかカテゴリごとに選べる）。
 * 管理ページでカテゴリごとに「停止する／しない」を選んでONにする。
 * 認証（パネル・コード照合・ロール付与）と管理系（/計・管理ページ・
 * オーナー確認・認証設定など）は常時稼働で、選択不可（固定）。
 * オーナーは停止カテゴリでも通常どおり使える。
 * 状態は data/maintenance.json に残す（Render無料枠の再起動で消える場合あり。
 * その場合は環境変数 MAINTENANCE_MODE=1 で起動時からONにできる）。
 */

const DATA_FILE = path.join(__dirname, '..', 'data', 'maintenance.json');

/** 停止を選べるカテゴリ。defaultStop は既定で停止にチェックが入るもの。 */
const MAINTENANCE_CATEGORIES = [
  { value: 'features', name: '便利コマンド', note: '/ヘルプ /投票 /抽選 /リアクション抽選 /プレゼント作成 /リマインダー /サーバー情報 など（開催中のプレゼント抽選の自動締切・発表は継続）', defaultStop: true },
  { value: 'autoResponse', name: '自動応答', note: 'キーワード応答（禁止ワード・禁止ユーザーは止まりません）', defaultStop: true },
  { value: 'level', name: 'レベル', note: 'XP加算・レベルアップ通知・/レベル /ランク', defaultStop: true },
  { value: 'welcome', name: 'ウェルカム', note: '参加時ウェルカムメッセージ', defaultStop: true },
  { value: 'messageLog', name: '削除ログ', note: '削除・編集メッセージの記録（/削除履歴の閲覧は管理系として継続）', defaultStop: false },
  { value: 'raid', name: '嵐対策', note: '参加ラッシュ検知・スパム対策・新規垢チェック', defaultStop: false },
  { value: 'messageSend', name: 'メッセージ送信', note: '管理ページからBot経由で送るメッセージ', defaultStop: false },
];

function defaultStopped() {
  const stopped = {};
  for (const category of MAINTENANCE_CATEGORIES) stopped[category.value] = category.defaultStop;
  return stopped;
}

function normalizeStopped(input) {
  const stopped = defaultStopped();
  if (input && typeof input === 'object') {
    for (const category of MAINTENANCE_CATEGORIES) {
      if (typeof input[category.value] === 'boolean') stopped[category.value] = input[category.value];
    }
  }
  return stopped;
}

function envBool(name) {
  const value = process.env[name];
  if (value === undefined || value === '') return null;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

let state = {
  enabled: false,
  reason: '',
  stopped: defaultStopped(),
  updatedAt: null,
  updatedBy: null,
};

try {
  const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (saved && typeof saved === 'object') {
    state = {
      enabled: saved.enabled === true,
      reason: String(saved.reason || '').slice(0, 500),
      stopped: normalizeStopped(saved.stopped),
      updatedAt: saved.updatedAt || null,
      updatedBy: saved.updatedBy ? String(saved.updatedBy) : null,
    };
  }
} catch {
  // 保存ファイルがなければ既定（OFF）
}

// 環境変数が明示されていれば起動時の状態として優先する
const envEnabled = envBool('MAINTENANCE_MODE');
if (envEnabled !== null) state.enabled = envEnabled;
if (process.env.MAINTENANCE_REASON) {
  state.reason = String(process.env.MAINTENANCE_REASON).slice(0, 500);
}

function getMaintenance() {
  return {
    ...state,
    stopped: { ...state.stopped },
    categories: MAINTENANCE_CATEGORIES,
    stoppedNames: MAINTENANCE_CATEGORIES
      .filter((category) => state.stopped[category.value])
      .map((category) => category.name),
  };
}

function isMaintenance() {
  return state.enabled === true;
}

/** そのカテゴリが今停止中か（メンテナンスOFFなら常にfalse） */
function isStopped(category) {
  return state.enabled === true && state.stopped[category] === true;
}

function setMaintenance(enabled, reason, updatedBy, stopped) {
  state = {
    enabled: enabled === true,
    reason: enabled ? String(reason || '').trim().slice(0, 500) : '',
    // OFFにしても選択は覚えておき、次回ONのときにそのまま使える
    stopped: stopped === undefined ? { ...state.stopped } : normalizeStopped(stopped),
    updatedAt: new Date().toISOString(),
    updatedBy: updatedBy ? String(updatedBy) : null,
  };
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.warn('メンテナンス状態の保存に失敗しました（メモリ上では有効です）:', err.message);
  }
  const stoppedNames = getMaintenance().stoppedNames;
  console.log(
    `メンテナンスモード: ${state.enabled ? 'ON' : 'OFF'}`
    + (state.enabled ? ` 停止中: ${stoppedNames.join('、') || 'なし'}` : '')
    + (state.reason ? ` 理由: ${state.reason}` : '')
    + (state.updatedBy ? ` 実行: ${state.updatedBy}` : ''),
  );
  return getMaintenance();
}

/** 実行者に見せる案内文 */
function maintenanceMessage() {
  return '🛠️ 現在メンテナンス中のため、この機能は一時停止しています。しばらく待ってから再度お試しください。'
    + (state.reason ? `\n理由: ${state.reason}` : '');
}

module.exports = {
  MAINTENANCE_CATEGORIES,
  getMaintenance,
  isMaintenance,
  isStopped,
  setMaintenance,
  maintenanceMessage,
};
