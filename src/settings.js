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

function envDefaults() {
  return {
    ownerId: OWNER_ID,
    // 既定の認証ロール。/認証設定 で指定・保存した分があればそちらが優先される。
    roleId: envRoleId(),
    // 自動作成する認証ロールの名前。指定済みロールの名前もここに覚えて、
    // 削除されたときに同じ名前で作り直す。
    roleName: String(process.env.AUTH_ROLE_NAME || '').trim().slice(0, 100) || '認証済み',
    roleAutoCreated: false,
    logChannelId: process.env.AUTH_LOG_CHANNEL_ID || null,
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
    welcomeChannelId: process.env.WELCOME_CHANNEL_ID || null,
    welcomeMessage: process.env.WELCOME_MESSAGE || null,
    levels: {},
    // 削除・編集メッセージの記録（管理者のみ閲覧）。記録先未指定なら管理ログへ。
    messageLogEnabled: envBool('MESSAGE_LOG_ENABLED', true),
    messageLogChannelId: process.env.MESSAGE_LOG_CHANNEL_ID || null,
    messageHistory: [],
  };
}

function getSettings(guildId) {
  // ownerId は環境変数（または既定値）だけで決め、サーバーごとの保存設定では上書きできないようにする。
  const settings = { ...envDefaults(), ...(store[guildId] || {}), ownerId: OWNER_ID };
  if (!Array.isArray(settings.keiEntries)) settings.keiEntries = [];
  if (!settings.levels || typeof settings.levels !== 'object' || Array.isArray(settings.levels)) settings.levels = {};
  if (!Array.isArray(settings.messageHistory)) settings.messageHistory = [];
  settings.messageHistory = settings.messageHistory.slice(-50);
  return settings;
}

function saveSettings(guildId, patch) {
  store[guildId] = { ...(store[guildId] || {}), ...patch };
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2));
  } catch (err) {
    console.warn('設定ファイルの保存に失敗しました（環境変数の既定値で動作します）:', err.message);
  }
  return getSettings(guildId);
}

module.exports = { getSettings, saveSettings, OWNER_ID, DEFAULT_OWNER_ID, isOwnerId };
