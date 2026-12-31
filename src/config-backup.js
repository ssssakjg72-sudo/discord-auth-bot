'use strict';

/**
 * 設定のDiscord側バックアップ（Render再デプロイでファイルが消えても復旧）。
 *
 * 認証・削除ログ・嵐対策などの中核設定とプレゼント抽選を、
 * 管理ログチャンネル（非公開）のピン留めメッセージへ保存する。
 * 起動時・サーバー参加時にピン留めを読んで復旧し、設定変更時と
 * 定期的に書き戻す。管理ログのトピックにも目印を入れるので、
 * 設定ファイルが消えてもチャンネル自体を見つけ直せる。
 *
 * 優先順位: 環境変数 > 新しい方（ローカル設定 / Discord側バックアップ）。
 * /計 の追加データ・レベル・削除履歴は対象外（容量と秘匿のため）。
 * それらも含め絶対に固定したい項目は環境変数へ（envSnippet 参照）。
 */

const crypto = require('crypto');
const { getSettings, saveSettings, ENV_SPECIFIED } = require('./settings');
const { LOG_TOPIC, LOG_TOPIC_MARKER, normalizeChannelName, KNOWN_LOG_NAMES } = require('./auto-setup');

const MARKER = 'TUBASA_CONFIG_BACKUP_V1';
const CHUNK_SIZE = 1500;

// バックアップする中核設定（認証・削除ログ・嵐対策・ウェルカム・プレゼント）
const BACKUP_FIELDS = [
  'roleId', 'roleName', 'roleAutoCreated',
  'logChannelId', 'logChannelName', 'minAccountAgeDays',
  'raidEnabled', 'raidJoinThreshold', 'raidWindowSeconds', 'raidDurationMinutes',
  'raidAutoKickNewAccounts', 'raidSpamEnabled',
  'spamMessageLimit', 'spamWindowSeconds', 'spamMentionLimit', 'spamTimeoutMinutes',
  'welcomeEnabled', 'welcomeChannelId', 'welcomeMessage',
  'messageLogEnabled', 'messageLogChannelId', 'messageLogChannelName',
  'giveaways',
];

function snapshotSettings(guildId, deps = {}) {
  const settings = (deps.getSettings || getSettings)(guildId);
  const snapshot = {
    version: 1,
    guildId,
    coreUpdatedAt: settings.coreUpdatedAt || null,
    savedAt: new Date().toISOString(),
    settings: {},
  };
  for (const field of BACKUP_FIELDS) {
    if (settings[field] !== undefined) snapshot.settings[field] = settings[field];
  }
  return snapshot;
}

function snapshotHash(snapshot) {
  // savedAt は含めない（内容が同じなら再保存しないため）
  const basis = JSON.stringify({
    guildId: snapshot.guildId,
    coreUpdatedAt: snapshot.coreUpdatedAt || null,
    settings: snapshot.settings,
  });
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 16);
}

function encodeSnapshot(snapshot) {
  const json = JSON.stringify(snapshot);
  const hash = snapshotHash(snapshot);
  const payload = Buffer.from(json, 'utf8').toString('base64url');
  const chunks = [];
  for (let i = 0; i < payload.length; i += CHUNK_SIZE) {
    chunks.push(payload.slice(i, i + CHUNK_SIZE));
  }
  if (chunks.length === 0) chunks.push('');
  return { hash, chunks };
}

function chunkMessage(guildId, hash, index, total, chunk) {
  return [
    `📌 ${MARKER} guild=${guildId} part=${index + 1}/${total} hash=${hash}`,
    'Bot設定の自動バックアップです（消さないでください。再デプロイ時の復旧に使います）。',
    '```',
    chunk,
    '```',
  ].join('\n');
}

const MARKER_RE = new RegExp(
  `${MARKER}\\s+guild=(\\d{17,20})\\s+part=(\\d+)\\/(\\d+)\\s+hash=([0-9a-f]{16})`,
);

function parseBackupMessage(message, guildId) {
  const content = String((message && message.content) || '');
  const match = content.match(MARKER_RE);
  if (!match || match[1] !== guildId) return null;
  const code = content.match(/```\n?([\s\S]*?)\n?```/);
  if (!code) return null;
  return {
    message,
    part: Number(match[2]),
    total: Number(match[3]),
    hash: match[4],
    payload: code[1].replace(/\s+/g, ''),
    createdTimestamp: message.createdTimestamp || 0,
  };
}

/** ピン留め一覧から最新のバックアップ一式を取り出す。 */
function extractBackup(messages, guildId) {
  const parts = (messages || [])
    .map((message) => parseBackupMessage(message, guildId))
    .filter(Boolean);
  if (parts.length === 0) return null;
  // hashごとにまとめ、最も新しい一式（全パート揃っているもの）を選ぶ
  const byHash = new Map();
  for (const part of parts) {
    if (!byHash.has(part.hash)) byHash.set(part.hash, []);
    byHash.get(part.hash).push(part);
  }
  const complete = [...byHash.entries()]
    .filter(([, list]) => {
      const total = list[0].total;
      const numbers = new Set(list.map((p) => p.part));
      return total >= 1 && numbers.size === total
        && [...numbers].every((n) => n >= 1 && n <= total);
    })
    .sort((a, b) => Math.max(...b[1].map((p) => p.createdTimestamp))
      - Math.max(...a[1].map((p) => p.createdTimestamp)));
  if (complete.length === 0) return null;
  const [hash, list] = complete[0];
  const payload = list.sort((a, b) => a.part - b.part).map((p) => p.payload).join('');
  let snapshot;
  try {
    const json = Buffer.from(payload, 'base64url').toString('utf8');
    snapshot = JSON.parse(json);
  } catch {
    return null;
  }
  if (!snapshot || snapshot.guildId !== guildId || !snapshot.settings) return null;
  if (snapshotHash(snapshot) !== hash) return null;
  return { snapshot, hash, messages: list.map((p) => p.message) };
}

async function fetchPinned(channel) {
  if (!channel || !channel.messages || typeof channel.messages.fetchPinned !== 'function') return [];
  const pinned = await channel.messages.fetchPinned();
  if (!pinned) return [];
  if (typeof pinned.values === 'function') return [...pinned.values()];
  return Array.isArray(pinned) ? pinned : [];
}

/** バックアップがありそうなチャンネル候補（環境変数→トピック目印→既知の名前）。 */
function backupChannelCandidates(guild, settings) {
  const seen = new Set();
  const candidates = [];
  const add = (channel) => {
    if (channel && !seen.has(channel.id)) {
      seen.add(channel.id);
      candidates.push(channel);
    }
  };
  const cache = guild.channels.cache;
  if (settings) {
    if (cache && settings.logChannelId) add(cache.get(settings.logChannelId));
    if (cache && settings.messageLogChannelId) add(cache.get(settings.messageLogChannelId));
  }
  if (cache) {
    const all = [...cache.values()];
    for (const channel of all) {
      if (channel.topic && String(channel.topic).includes(LOG_TOPIC_MARKER)) add(channel);
    }
    for (const channel of all) {
      if (KNOWN_LOG_NAMES.has(normalizeChannelName(channel.name))) add(channel);
    }
  }
  return candidates;
}

/**
 * Discord側バックアップから設定を復旧する。
 * ローカルより新しい場合だけ適用し、環境変数指定項目は上書きしない。
 * 戻り値: { restored, channel, snapshot } / { restored:false, reason }
 */
async function restoreConfigFromDiscord(guild, deps = {}) {
  if (!guild) return { restored: false, reason: 'no-guild' };
  const get = deps.getSettings || getSettings;
  const save = deps.saveSettings || saveSettings;
  const settings = get(guild.id);
  for (const channel of backupChannelCandidates(guild, settings)) {
    let pinned;
    try {
      pinned = await fetchPinned(channel);
    } catch {
      continue; // 読めないチャンネルは飛ばす
    }
    const backup = extractBackup(pinned, guild.id);
    if (!backup) continue;
    const backupTime = backup.snapshot.coreUpdatedAt
      ? Date.parse(backup.snapshot.coreUpdatedAt) : 0;
    const localTime = settings.coreUpdatedAt ? Date.parse(settings.coreUpdatedAt) : 0;
    if (localTime && backupTime && localTime >= backupTime) {
      return { restored: false, reason: 'local-newer', channel, snapshot: backup.snapshot };
    }
    const patch = {};
    for (const field of BACKUP_FIELDS) {
      if (ENV_SPECIFIED.has(field)) continue; // 環境変数が最優先
      if (backup.snapshot.settings[field] !== undefined) {
        patch[field] = backup.snapshot.settings[field];
      }
    }
    // バックアップ先チャンネル自体も管理ログとして引き継ぐ
    if (!ENV_SPECIFIED.has('logChannelId') && !patch.logChannelId) {
      patch.logChannelId = channel.id;
      patch.logChannelName = channel.name;
    }
    save(guild.id, patch, {
      preserveCoreUpdatedAt: backup.snapshot.coreUpdatedAt || settings.coreUpdatedAt || null,
    });
    console.log(
      `設定をDiscord側バックアップから復旧しました: guild=${guild.id} channel=${channel.id}`,
    );
    return { restored: true, channel, snapshot: backup.snapshot };
  }
  return { restored: false, reason: 'not-found' };
}

const syncLocks = new Map();
const syncTimers = new Map();

async function syncConfigInner(guild, channel, deps) {
  if (!channel || typeof channel.send !== 'function') {
    return { synced: false, reason: 'no-channel' };
  }
  const snapshot = snapshotSettings(guild.id, deps);
  const { hash, chunks } = encodeSnapshot(snapshot);

  // トピックの目印（設定ファイル消失時にもチャンネルを見つけ直せるように）
  if (channel.topic !== LOG_TOPIC && typeof channel.setTopic === 'function') {
    await channel.setTopic(LOG_TOPIC, '管理ログの目印（設定復旧用）').catch(() => null);
  }

  const pinned = await fetchPinned(channel).catch(() => []);
  const existing = pinned
    .map((message) => parseBackupMessage(message, guild.id))
    .filter(Boolean)
    .sort((a, b) => a.part - b.part);
  if (existing.length === chunks.length && existing.every((p) => p.hash === hash)) {
    return { synced: true, unchanged: true, hash };
  }

  for (let i = 0; i < chunks.length; i += 1) {
    const content = chunkMessage(guild.id, hash, i, chunks.length, chunks[i]);
    const current = existing[i];
    if (current && typeof current.message.edit === 'function') {
      await current.message.edit(content);
    } else {
      const sent = await channel.send(content);
      if (sent && typeof sent.pin === 'function') {
        await sent.pin('Bot設定バックアップ').catch((err) => {
          console.warn(`設定バックアップのピン留め失敗: guild=${guild.id}`, err.message);
        });
      }
    }
  }
  // 余った旧パートは消す
  for (const extra of existing.slice(chunks.length)) {
    if (typeof extra.message.delete === 'function') {
      await extra.message.delete().catch(() => null);
    }
  }
  return { synced: true, hash, parts: chunks.length };
}

/** 現在の設定を管理ログチャンネルのピン留めへ保存する。 */
async function syncConfigToDiscord(guild, channel, deps = {}) {
  if (!guild) return { synced: false, reason: 'no-guild' };
  const previous = syncLocks.get(guild.id) || Promise.resolve();
  const run = previous.catch(() => {}).then(() => syncConfigInner(guild, channel, deps));
  syncLocks.set(guild.id, run);
  try {
    return await run;
  } catch (err) {
    console.warn(`設定バックアップの保存失敗: guild=${guild.id}`, err.message);
    return { synced: false, reason: 'error', error: err };
  } finally {
    if (syncLocks.get(guild.id) === run) syncLocks.delete(guild.id);
  }
}

/** 設定変更が続いてもまとめて保存する（既定5秒後）。 */
function scheduleConfigSync(guild, getChannel, delayMs = 5000) {
  if (!guild) return;
  const existing = syncTimers.get(guild.id);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(async () => {
    syncTimers.delete(guild.id);
    try {
      const channel = typeof getChannel === 'function' ? await getChannel() : getChannel;
      await syncConfigToDiscord(guild, channel);
    } catch (err) {
      console.warn(`設定バックアップの保存失敗: guild=${guild.id}`, err.message);
    }
  }, delayMs);
  if (timer.unref) timer.unref();
  syncTimers.set(guild.id, timer);
}

module.exports = {
  MARKER,
  BACKUP_FIELDS,
  snapshotSettings,
  encodeSnapshot,
  extractBackup,
  restoreConfigFromDiscord,
  syncConfigToDiscord,
  scheduleConfigSync,
};
