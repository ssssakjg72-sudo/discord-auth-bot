'use strict';

/**
 * 認証・削除ログの自動セットアップ（毎回の設定を不要にする）。
 *
 * - 管理ログチャンネル: 保存済みID → 既存の管理用チャンネル検出
 *   （名前・トピックの目印）→ 無ければ非公開「bot管理ログ」を自動作成。
 *   削除されていたら検出・作り直しして保存し直す。
 * - 削除ログ記録先: 専用指定が生きていればそのまま、消えていたら
 *   管理ログへ自動で戻す（記録が止まらない）。
 * - 認証ロール: src/auth-role.js が自動作成・再利用・作り直し。
 * - Bot起動時・サーバー参加時に ensureGuildSetup を呼ぶので、
 *   /認証設定 や /削除ログ設定 を毎回実行しなくてもそのまま使える。
 * - 設定値は Discord側バックアップ（src/config-backup.js）にも保存され、
 *   Render再デプロイでファイルが消えても復旧する。環境変数に貼れば
 *   さらに確実なため、envSnippet() で貼り付け用テキストも用意する。
 */

const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { getSettings, saveSettings } = require('./settings');
const { ensureAuthRole, authRoleActionNote } = require('./auth-role');

const LOG_CHANNEL_NAME = 'bot管理ログ';
const LOG_TOPIC_MARKER = 'tubasa-bot管理ログ';
const LOG_TOPIC = `${LOG_TOPIC_MARKER}｜認証・削除ログ・エラー詳細の記録先（設定バックアップはピン留め）`;

const KNOWN_LOG_NAMES = new Set([
  'bot管理ログ', '管理ログ', '認証ログ', '削除ログ', 'botlog', 'botログ',
  'modlog', 'auditlog', 'logs', 'log', '管理用ログ', '運営ログ',
]);

function normalizeChannelName(name) {
  return String(name || '').toLowerCase().replace(/[-_\s・]/g, '');
}

function isTextChannel(channel) {
  if (!channel) return false;
  if (typeof channel.isTextBased === 'function') return channel.isTextBased();
  return channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement;
}

function botMember(guild) {
  return (guild.members && guild.members.me) || null;
}

function channelUsable(guild, channel) {
  if (!isTextChannel(channel)) return false;
  const me = botMember(guild);
  if (!me || typeof channel.permissionsFor !== 'function') return true;
  const perms = channel.permissionsFor(me);
  if (!perms) return false;
  return perms.has([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
  ]);
}

function isPrivateChannel(guild, channel) {
  const everyone = guild.roles && guild.roles.everyone;
  if (!everyone || typeof channel.permissionsFor !== 'function') return false;
  const perms = channel.permissionsFor(everyone);
  return Boolean(perms && !perms.has(PermissionFlagsBits.ViewChannel));
}

async function fetchChannel(guild, channelId) {
  if (!channelId) return null;
  const cached = guild.channels.cache && guild.channels.cache.get(channelId);
  if (cached) return cached;
  try {
    return await guild.channels.fetch(channelId);
  } catch (err) {
    if (err && (err.code === 10003 || err.status === 404)) return null; // Unknown Channel
    throw err;
  }
}

/** 既存の管理用チャンネルを探す（トピックの目印 > 既知の名前、非公開を優先）。 */
function findExistingLogChannel(guild) {
  const cache = guild.channels.cache;
  if (!cache) return null;
  const candidates = [...cache.values()].filter((channel) => channelUsable(guild, channel));
  const scored = candidates
    .map((channel) => {
      let score = 0;
      if (channel.topic && String(channel.topic).includes(LOG_TOPIC_MARKER)) score += 100;
      if (KNOWN_LOG_NAMES.has(normalizeChannelName(channel.name))) score += 50;
      if (score > 0 && isPrivateChannel(guild, channel)) score += 10;
      return { channel, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.length ? scored[0].channel : null;
}

const locks = new Map();
function withGuildLock(guildId, fn) {
  const previous = locks.get(guildId) || Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  locks.set(guildId, run);
  return run.finally(() => {
    if (locks.get(guildId) === run) locks.delete(guildId);
  });
}

async function ensureLogChannelInner(guild, deps) {
  let settings = deps.getSettings(guild.id);

  // 1. 保存済み（または環境変数）の管理ログが生きていればそのまま使う
  const configured = await fetchChannel(guild, settings.logChannelId).catch(() => null);
  if (configured && channelUsable(guild, configured)) {
    if (settings.logChannelName !== configured.name) {
      settings = deps.saveSettings(guild.id, { logChannelName: configured.name });
    }
    return { channel: configured, settings, action: 'existing' };
  }

  // 2. 削除ログ専用チャンネルが生きていれば、管理ログとしても使う
  const messageLogChannel = settings.messageLogChannelId
    ? await fetchChannel(guild, settings.messageLogChannelId).catch(() => null)
    : null;
  if (messageLogChannel && channelUsable(guild, messageLogChannel)) {
    settings = deps.saveSettings(guild.id, {
      logChannelId: messageLogChannel.id,
      logChannelName: messageLogChannel.name,
    });
    return { channel: messageLogChannel, settings, action: 'reused' };
  }

  // 3. 既存の管理用チャンネル（名前・トピック）を検出して再利用
  //    （再デプロイで設定ファイルが消えても、同じチャンネルに戻れる）
  const found = findExistingLogChannel(guild);
  if (found) {
    const patch = { logChannelId: found.id, logChannelName: found.name };
    // 消えた削除ログ専用指定は解除して管理ログへ戻す
    if (settings.messageLogChannelId && settings.messageLogChannelId !== found.id) {
      patch.messageLogChannelId = null;
      patch.messageLogChannelName = null;
    }
    settings = deps.saveSettings(guild.id, patch);
    return { channel: found, settings, action: settings.logChannelId === found.id ? 'reused' : 'reused' };
  }

  // 4. 無ければ非公開チャンネルを自動作成
  const me = botMember(guild);
  const overwrites = [];
  if (guild.roles && guild.roles.everyone) {
    overwrites.push({
      id: guild.roles.everyone.id,
      deny: [PermissionFlagsBits.ViewChannel],
    });
  }
  if (me) {
    overwrites.push({
      id: me.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageMessages,
      ],
    });
  }
  let created;
  try {
    created = await guild.channels.create({
      name: LOG_CHANNEL_NAME,
      type: ChannelType.GuildText,
      topic: LOG_TOPIC,
      permissionOverwrites: overwrites,
      reason: '管理ログ（認証・削除ログ）の自動セットアップ',
    });
  } catch (err) {
    return { channel: null, settings, action: 'failed', error: err };
  }
  const patch = { logChannelId: created.id, logChannelName: created.name };
  if (settings.messageLogChannelId) {
    patch.messageLogChannelId = null;
    patch.messageLogChannelName = null;
  }
  settings = deps.saveSettings(guild.id, patch);
  return { channel: created, settings, action: 'created' };
}

/**
 * 管理ログチャンネルを用意して返す（検出・自動作成・作り直し）。
 * 戻り値: { channel|null, settings, action: 'existing'|'reused'|'created'|'failed', error? }
 */
async function ensureLogChannel(guild, deps = {}) {
  if (!guild) return { channel: null, settings: null, action: 'failed' };
  const effectiveDeps = {
    getSettings: deps.getSettings || getSettings,
    saveSettings: deps.saveSettings || saveSettings,
  };
  return withGuildLock(guild.id, () => ensureLogChannelInner(guild, effectiveDeps));
}

function logChannelActionNote(result) {
  if (!result) return '';
  if (result.action === 'created') {
    return `管理ログチャンネルが未設定だったため、非公開の <#${result.channel.id}> を自動作成して保存しました。以後は設定不要です。`;
  }
  if (result.action === 'reused') {
    return `既存の管理用チャンネル <#${result.channel.id}> を管理ログとして保存しました。以後は設定不要です。`;
  }
  if (result.action === 'failed') {
    return '⚠️ 管理ログチャンネルを自動作成できませんでした。Botに「チャンネルの管理」権限を付けるか、/認証設定 でログチャンネルを指定してください。';
  }
  return '';
}

/**
 * サーバー全体の自動セットアップ（認証ロール＋管理ログ＋削除ログ記録先）。
 * 起動時・参加時・/認証パネル などで呼ぶ。失敗しても例外にせず notes に残す。
 */
async function ensureGuildSetup(guild, deps = {}) {
  const notes = [];
  let roleResult = null;
  let logResult = null;
  try {
    roleResult = await ensureAuthRole(guild, deps);
    const note = authRoleActionNote(roleResult);
    if (note) notes.push(note);
  } catch (err) {
    notes.push('⚠️ 認証ロールを自動作成できませんでした。Botに「ロールの管理」権限があるか確認してください。');
    console.warn(`認証ロールの自動セットアップ失敗: guild=${guild && guild.id}`, err.message);
  }
  try {
    logResult = await ensureLogChannel(guild, deps);
    const note = logChannelActionNote(logResult);
    if (note) notes.push(note);
  } catch (err) {
    notes.push('⚠️ 管理ログチャンネルの自動セットアップに失敗しました。');
    console.warn(`管理ログの自動セットアップ失敗: guild=${guild && guild.id}`, err.message);
  }
  const settings = (deps.getSettings || getSettings)(guild.id);
  return { roleResult, logResult, settings, notes };
}

/**
 * Renderの環境変数へ貼れば再デプロイでも絶対に変わらない設定テキスト。
 * Discord側バックアップでも復旧するが、環境変数が最優先で最も確実。
 */
function envSnippet(settings) {
  if (!settings) return '';
  const lines = [];
  const push = (name, value) => {
    if (value !== null && value !== undefined && value !== '') lines.push(`${name}=${value}`);
  };
  push('AUTH_ROLE_ID', settings.roleId);
  push('AUTH_ROLE_NAME', settings.roleName);
  push('AUTH_LOG_CHANNEL_ID', settings.logChannelId);
  push('MIN_ACCOUNT_AGE_DAYS', settings.minAccountAgeDays);
  push('MESSAGE_LOG_ENABLED', settings.messageLogEnabled === false ? 'false' : 'true');
  push('MESSAGE_LOG_CHANNEL_ID', settings.messageLogChannelId);
  push('RAID_ENABLED', settings.raidEnabled === false ? 'false' : 'true');
  push('RAID_JOIN_THRESHOLD', settings.raidJoinThreshold);
  push('RAID_WINDOW_SECONDS', settings.raidWindowSeconds);
  push('RAID_DURATION_MINUTES', settings.raidDurationMinutes);
  push('RAID_AUTO_KICK_NEW_ACCOUNTS', settings.raidAutoKickNewAccounts ? 'true' : 'false');
  push('RAID_SPAM_ENABLED', settings.raidSpamEnabled === false ? 'false' : 'true');
  push('SPAM_MESSAGE_LIMIT', settings.spamMessageLimit);
  push('SPAM_WINDOW_SECONDS', settings.spamWindowSeconds);
  push('SPAM_MENTION_LIMIT', settings.spamMentionLimit);
  push('SPAM_TIMEOUT_MINUTES', settings.spamTimeoutMinutes);
  return lines.join('\n');
}

module.exports = {
  ensureLogChannel,
  ensureGuildSetup,
  findExistingLogChannel,
  logChannelActionNote,
  envSnippet,
  LOG_CHANNEL_NAME,
  LOG_TOPIC,
  LOG_TOPIC_MARKER,
  KNOWN_LOG_NAMES,
  normalizeChannelName,
};
