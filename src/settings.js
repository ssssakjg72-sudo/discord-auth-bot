'use strict';

const fs = require('fs');
const path = require('path');

/**
 * サーバーごとの設定。
 * Render無料枠は再起動でファイルが消えることがあるため、
 * 環境変数（AUTH_ROLE_ID / AUTH_LOG_CHANNEL_ID / MIN_ACCOUNT_AGE_DAYS）を
 * 既定値として読み、/認証設定 で変更した分は data/settings.json にも残す。
 * 認証ロールは一度指定すれば保存され以後は指定不要。未設定の場合は
 * src/auth-role.js が「認証済み」ロールを自動作成してここへ保存する。
 */

const DATA_FILE = path.join(__dirname, '..', 'data', 'settings.json');

// BotオーナーのDiscordユーザーID。ユーザーIDは公開しても問題ない識別子のため、
// 環境変数 OWNER_ID が未設定の場合はこのIDを既定値として使う。
// OWNER_ID に別のIDを入れれば差し替えでき、空文字を明示すればオーナー判定を無効化できる。
const DEFAULT_OWNER_ID = '1441346354432708658';

function resolveOwnerId() {
  if (!Object.prototype.hasOwnProperty.call(process.env, 'OWNER_ID')) return DEFAULT_OWNER_ID;
  const value = String(process.env.OWNER_ID || '').trim();
  if (!value) return null;
  if (!/^\d{17,20}$/.test(value)) {
    console.warn('環境変数 OWNER_ID がDiscordユーザーIDの形式ではないため、オーナー判定を無効化します。');
    return null;
  }
  return value;
}

const OWNER_ID = resolveOwnerId();

function isOwnerId(userId) {
  return Boolean(OWNER_ID && userId && String(userId) === OWNER_ID);
}

let store = {};
try {
  store = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
} catch {
  store = {};
}

function envBool(name, fallback) {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && process.env[name] !== undefined && process.env[name] !== ''
    ? value
    : fallback;
}

function envRoleId() {
  const value = String(process.env.AUTH_ROLE_ID || '').trim();
  if (!value) return null;
  if (!/^\d{17,20}$/.test(value)) {
    console.warn('環境変数 AUTH_ROLE_ID がDiscordロールIDの形式ではないため無視します（認証ロールは自動作成されます）。');
    return null;
  }
  return value;
}

function envChannelId(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) return null;
  if (!/^\d{17,20}$/.test(value)) {
    console.warn(`環境変数 ${name} がDiscordチャンネルIDの形式ではないため無視します（ログチャンネルは自動検出・自動作成されます）。`);
    return null;
  }
  return value;
}

// 環境変数で明示指定された設定項目。Discord側バックアップからの復旧では
// これらを上書きしない（環境変数が最優先）。
const ENV_SPECIFIED = new Set();
for (const [envName, field] of [
  ['AUTH_ROLE_ID', 'roleId'],
  ['AUTH_ROLE_NAME', 'roleName'],
  ['AUTH_LOG_CHANNEL_ID', 'logChannelId'],
  ['MIN_ACCOUNT_AGE_DAYS', 'minAccountAgeDays'],
  ['RAID_ENABLED', 'raidEnabled'],
  ['RAID_JOIN_THRESHOLD', 'raidJoinThreshold'],
  ['RAID_WINDOW_SECONDS', 'raidWindowSeconds'],
  ['RAID_DURATION_MINUTES', 'raidDurationMinutes'],
  ['RAID_AUTO_KICK_NEW_ACCOUNTS', 'raidAutoKickNewAccounts'],
  ['RAID_SPAM_ENABLED', 'raidSpamEnabled'],
  ['SPAM_MESSAGE_LIMIT', 'spamMessageLimit'],
  ['SPAM_WINDOW_SECONDS', 'spamWindowSeconds'],
  ['SPAM_MENTION_LIMIT', 'spamMentionLimit'],
  ['SPAM_TIMEOUT_MINUTES', 'spamTimeoutMinutes'],
  ['WELCOME_ENABLED', 'welcomeEnabled'],
  ['WELCOME_CHANNEL_ID', 'welcomeChannelId'],
  ['WELCOME_MESSAGE', 'welcomeMessage'],
  ['MESSAGE_LOG_ENABLED', 'messageLogEnabled'],
  ['MESSAGE_LOG_CHANNEL_ID', 'messageLogChannelId'],
]) {
  if (process.env[envName] !== undefined && process.env[envName] !== '') ENV_SPECIFIED.add(field);
}

// Discord側バックアップ（src/config-backup.js）へ保存する中核設定。
// これらを変更したら coreUpdatedAt を進め、復旧時の新旧判定に使う。
const CORE_SETTING_KEYS = new Set([
  'roleId', 'roleName', 'roleAutoCreated',
  'logChannelId', 'logChannelName', 'minAccountAgeDays',
  'raidEnabled', 'raidJoinThreshold', 'raidWindowSeconds', 'raidDurationMinutes',
  'raidAutoKickNewAccounts', 'raidSpamEnabled',
  'spamMessageLimit', 'spamWindowSeconds', 'spamMentionLimit', 'spamTimeoutMinutes',
  'welcomeEnabled', 'welcomeChannelId', 'welcomeMessage',
  'messageLogEnabled', 'messageLogChannelId', 'messageLogChannelName',
  'giveaways',
]);

function envDefaults() {
  return {
    ownerId: OWNER_ID,
    // 既定の認証ロール。/認証設定 で指定・保存した分があればそちらが優先される。
    roleId: envRoleId(),
    // 自動作成する認証ロールの名前。指定済みロールの名前もここに覚えて、
    // 削除されたときに同じ名前で作り直す。
    roleName: String(process.env.AUTH_ROLE_NAME || '').trim().slice(0, 100) || '認証済み',
    roleAutoCreated: false,
    logChannelId: envChannelId('AUTH_LOG_CHANNEL_ID'),
    logChannelName: null,
    minAccountAgeDays: envNumber('MIN_ACCOUNT_AGE_DAYS', 7),
    // 嵐（レイド）対策
    raidEnabled: envBool('RAID_ENABLED', true),
    raidJoinThreshold: envNumber('RAID_JOIN_THRESHOLD', 10),
    raidWindowSeconds: envNumber('RAID_WINDOW_SECONDS', 60),
    raidDurationMinutes: envNumber('RAID_DURATION_MINUTES', 10),
    raidAutoKickNewAccounts: envBool('RAID_AUTO_KICK_NEW_ACCOUNTS', false),
    raidSpamEnabled: envBool('RAID_SPAM_ENABLED', true),
    spamMessageLimit: envNumber('SPAM_MESSAGE_LIMIT', 5),
    spamWindowSeconds: envNumber('SPAM_WINDOW_SECONDS', 5),
    spamMentionLimit: envNumber('SPAM_MENTION_LIMIT', 5),
    spamTimeoutMinutes: envNumber('SPAM_TIMEOUT_MINUTES', 5),
    // /計 で追加されたデータ（ルール・対象のリスト）。保存分があればそちらを使う。
    keiEntries: [],
    // 便利機能: ウェルカムメッセージとレベル
    welcomeEnabled: envBool('WELCOME_ENABLED', true),
    welcomeChannelId: envChannelId('WELCOME_CHANNEL_ID'),
    welcomeMessage: process.env.WELCOME_MESSAGE || null,
    levels: {},
    // 削除・編集メッセージの記録（管理者のみ閲覧）。記録先未指定なら管理ログへ。
    // 管理ログ自体も未指定なら自動検出・自動作成される（src/auto-setup.js）。
    messageLogEnabled: envBool('MESSAGE_LOG_ENABLED', true),
    messageLogChannelId: envChannelId('MESSAGE_LOG_CHANNEL_ID'),
    messageLogChannelName: null,
    messageHistory: [],
    // プレゼント抽選（ギブアウェイ）。Discord側バックアップにも含める。
    giveaways: [],
    // 中核設定を最後に変更した時刻（Discord側バックアップとの新旧判定用）
    coreUpdatedAt: null,
  };
}

// 環境変数の既定値は起動時に一度だけ解決する（メッセージ毎の再計算を避ける）。
// keiEntries / levels / messageHistory はサーバーごとに差し替えるため、
// 既定オブジェクト自体は共有せず、生成時に新しい空コレクションを付ける。
const ENV_DEFAULTS = envDefaults();
const settingsCache = new Map(); // guildId -> マージ済み設定（saveSettingsで更新）

function buildSettings(guildId) {
  // ownerId は環境変数（または既定値）だけで決め、サーバーごとの保存設定では上書きできないようにする。
  const settings = {
    ...ENV_DEFAULTS,
    keiEntries: [],
    levels: {},
    messageHistory: [],
    giveaways: [],
    ...(store[guildId] || {}),
    ownerId: OWNER_ID,
  };
  if (!Array.isArray(settings.keiEntries)) settings.keiEntries = [];
  if (!settings.levels || typeof settings.levels !== 'object' || Array.isArray(settings.levels)) settings.levels = {};
  if (!Array.isArray(settings.messageHistory)) settings.messageHistory = [];
  if (!Array.isArray(settings.giveaways)) settings.giveaways = [];
  if (settings.messageHistory.length > 50) {
    settings.messageHistory = settings.messageHistory.slice(-50);
  }
  return settings;
}

function getSettings(guildId) {
  let settings = settingsCache.get(guildId);
  if (!settings) {
    settings = buildSettings(guildId);
    settingsCache.set(guildId, settings);
  }
  return settings;
}

// 保存は短時間にまとめる（レベルXPや削除ログ等で連続保存されても
// 同期書き込みでイベント処理を止めない）。書き込みは一時ファイル経由で
// 原子的に置き換え、途中で落ちても壊れたJSONを残さない。
let saveTimer = null;
let savePending = false;
let dirReady = false;

function writeStoreSync() {
  savePending = false;
  try {
    if (!dirReady) {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      dirReady = true;
    }
    const tmp = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store));
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.warn('設定ファイルの保存に失敗しました（環境変数の既定値で動作します）:', err.message);
  }
}

function scheduleSave() {
  savePending = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (savePending) writeStoreSync();
  }, 250);
  if (saveTimer.unref) saveTimer.unref();
}

/** 未保存分を今すぐ書き出す（終了時・テスト用） */
function flushSettings() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (savePending) writeStoreSync();
}

process.once('beforeExit', flushSettings);

/**
 * 設定を保存する。中核設定（認証・削除ログ・嵐対策・プレゼント等）を
 * 変更したときは coreUpdatedAt を進める（Discord側バックアップとの新旧判定用）。
 * options.preserveCoreUpdatedAt を渡すと、その時刻のまま保存する（復旧時用）。
 */
function saveSettings(guildId, patch, options = {}) {
  const next = { ...(store[guildId] || {}), ...patch };
  const touchesCore = Object.keys(patch || {}).some((key) => CORE_SETTING_KEYS.has(key));
  if (options.preserveCoreUpdatedAt !== undefined) {
    next.coreUpdatedAt = options.preserveCoreUpdatedAt;
  } else if (touchesCore) {
    next.coreUpdatedAt = new Date().toISOString();
  }
  store[guildId] = next;
  settingsCache.set(guildId, buildSettings(guildId));
  scheduleSave();
  return settingsCache.get(guildId);
}

module.exports = {
  getSettings, saveSettings, flushSettings, OWNER_ID, DEFAULT_OWNER_ID, isOwnerId,
  CORE_SETTING_KEYS, ENV_SPECIFIED,
};
