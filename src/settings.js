'use strict';

const fs = require('fs');
const path = require('path');

/**
 * サーバーごとの設定。
 * Render無料枠は再起動でファイルが消えることがあるため、
 * 環境変数（AUTH_ROLE_ID / AUTH_LOG_CHANNEL_ID / MIN_ACCOUNT_AGE_DAYS）を
 * 既定値として読み、/認証設定 で変更した分は data/settings.json にも残す。
 */

const DATA_FILE = path.join(__dirname, '..', 'data', 'settings.json');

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

function envDefaults() {
  return {
    roleId: process.env.AUTH_ROLE_ID || null,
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
  };
}

function getSettings(guildId) {
  return { ...envDefaults(), ...(store[guildId] || {}) };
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

module.exports = { getSettings, saveSettings };
