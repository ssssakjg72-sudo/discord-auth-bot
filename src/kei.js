'use strict';

/**
 * /計（オーナー専用）: データを「追加」して、その追加分も稼働させる仕組み。
 *
 * 既存設定を上書きするのではなく、ルール／対象をリストへ1件ずつ積み上げる。
 * 追加されたものは保存直後から動作に反映される（再起動不要）:
 *   - 禁止ワード追加      : その言葉を含むメッセージを削除してログ
 *   - キーワード応答追加  : 「キーワード=>返信文」の形で追加。含むメッセージにBotが返信
 *   - 許可ユーザー追加    : 嵐対策・スパム対策・新規垢対策の対象外にする
 *   - 許可ロール追加      : そのロール保持者をスパム対策の対象外にする
 *   - 禁止ユーザー追加    : 参加時にキック、メッセージ削除、認証拒否
 *   - 認証追加ロール      : Web認証成功時にメインの認証ロールへ加えて付与
 *   - 参加時付与ロール    : サーバー参加時に自動付与
 *   - 追加ログチャンネル  : 管理ログをそのチャンネルにも送る
 *
 * 引数なしの /計 は、追加済みデータの一覧と合計（計）を表示する。
 * 間違えて追加したものは /計 操作:削除 種類:… 値:… で同じ指定をして取り除ける。
 *
 * データは settings の keiEntries（サーバーごと）に保存される。
 * 禁止ワード／キーワード応答には Discord Developer Portal の
 * Message Content Intent（メッセージ内容インテント）の有効化が必要。
 */

const { EmbedBuilder } = require('discord.js');
const { getSettings, saveSettings, isOwnerId } = require('./settings');
const { isStopped } = require('./maintenance');

const KEI_TYPES = [
  { value: 'ng_word', name: '禁止ワード追加', kind: 'word', hint: '禁止したい言葉（例: 宣伝URL）' },
  { value: 'keyword_response', name: 'キーワード応答追加', kind: 'response', hint: 'キーワード=>返信文（例: おはよう=>おはよう！）' },
  { value: 'allow_user', name: '許可ユーザー追加', kind: 'user', hint: 'ユーザーID、または @ユーザー' },
  { value: 'allow_role', name: '許可ロール追加', kind: 'role', hint: 'ロールID、または @ロール' },
  { value: 'block_user', name: '禁止ユーザー追加', kind: 'user', hint: 'ユーザーID、または @ユーザー' },
  { value: 'extra_role', name: '認証追加ロール', kind: 'role', hint: 'ロールID、または @ロール' },
  { value: 'join_role', name: '参加時付与ロール', kind: 'role', hint: 'ロールID、または @ロール' },
  { value: 'extra_log_channel', name: '追加ログチャンネル', kind: 'channel', hint: 'チャンネルID、または #チャンネル' },
];

function keiTypeByValue(value) {
  return KEI_TYPES.find((type) => type.value === value) || null;
}

function extractSnowflake(raw) {
  const match = String(raw ?? '').match(/\d{17,20}/);
  return match ? match[0] : null;
}

function normalizeText(raw) {
  return String(raw ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * 「種類」と「値」から追加データ1件を作る（実在確認は呼び出し側）。
 * 戻り値: { ok:true, type, entry:{type,value,keyword?,response?}, key } / { ok:false, error }
 * key は重複判定用（同じ種類＋同じ値は二重に追加しない）。
 */
function parseKeiEntry(typeValue, rawValue) {
  const type = keiTypeByValue(typeValue);
  if (!type) return { ok: false, error: 'その種類はありません。一覧から選んでください。' };
  const raw = String(rawValue ?? '').trim();
  if (!raw) return { ok: false, error: `「${type.name}」の値を指定してください（${type.hint}）。` };

  if (type.kind === 'user' || type.kind === 'role' || type.kind === 'channel') {
    const id = extractSnowflake(raw);
    if (!id) return { ok: false, error: `「${type.name}」は${type.hint}の形で指定してください。受け取った値: ${raw}` };
    return { ok: true, type, entry: { type: type.value, value: id }, key: `${type.value}:${id}` };
  }

  if (type.kind === 'word') {
    const word = normalizeText(raw);
    if (word.length < 1 || word.length > 100) {
      return { ok: false, error: '禁止ワードは1〜100文字で指定してください。' };
    }
    return { ok: true, type, entry: { type: type.value, value: word }, key: `${type.value}:${word.toLowerCase()}` };
  }

  if (type.kind === 'response') {
    const separator = raw.includes('=>') ? '=>' : raw.includes('=') ? '=' : null;
    if (!separator) {
      return { ok: false, error: 'キーワード応答は「キーワード=>返信文」の形で指定してください（例: おはよう=>おはよう！）。' };
    }
    const index = raw.indexOf(separator);
    const keyword = normalizeText(raw.slice(0, index));
    const response = raw.slice(index + separator.length).trim();
    if (keyword.length < 1 || keyword.length > 50) {
      return { ok: false, error: 'キーワードは1〜50文字で指定してください。' };
    }
    if (response.length < 1 || response.length > 500) {
      return { ok: false, error: '返信文は1〜500文字で指定してください。' };
    }
    return {
      ok: true,
      type,
      entry: { type: type.value, value: keyword, keyword, response },
      key: `${type.value}:${keyword.toLowerCase()}`,
    };
  }

  return { ok: false, error: 'その種類は追加できません。' };
}

function entryKey(entry) {
  if (!entry) return '';
  const value = entry.type === 'ng_word' || entry.type === 'keyword_response'
    ? String(entry.value || '').toLowerCase()
    : String(entry.value || '');
  return `${entry.type}:${value}`;
}

function getKeiEntries(settings) {
  return settings && Array.isArray(settings.keiEntries) ? settings.keiEntries : [];
}

// 設定オブジェクト（settings.jsのキャッシュ）ごとに、種類別リスト・
// 値セット・小文字化済みキーワードを一度だけ作って使い回す。
// メッセージ毎に全件filter＋toLowerCaseするのを避ける。
// keiEntries配列が差し替わったら（追加・削除時）作り直す。
const keiIndexCache = new WeakMap();

function keiIndex(settings) {
  const entries = getKeiEntries(settings);
  const cached = settings && typeof settings === 'object'
    ? keiIndexCache.get(settings) : null;
  if (cached && cached.entries === entries) return cached;
  const byType = new Map();
  const valueSets = new Map();
  for (const entry of entries) {
    if (!entry || entry.enabled === false) continue;
    if (!byType.has(entry.type)) {
      byType.set(entry.type, []);
      valueSets.set(entry.type, new Set());
    }
    byType.get(entry.type).push(entry);
    valueSets.get(entry.type).add(String(entry.value));
  }
  const index = {
    entries,
    byType,
    valueSets,
    // 禁止ワード／キーワードは小文字化を済ませておく
    ngWords: (byType.get('ng_word') || []).map((entry) => ({
      entry, needle: String(entry.value).toLowerCase(),
    })),
    keywords: (byType.get('keyword_response') || []).map((entry) => ({
      entry, needle: String(entry.keyword || entry.value).toLowerCase(),
    })),
  };
  if (settings && typeof settings === 'object') keiIndexCache.set(settings, index);
  return index;
}

function entriesOfType(settings, typeValue) {
  return keiIndex(settings).byType.get(typeValue) || [];
}

function hasKeiEntry(settings, typeValue, value) {
  const set = keiIndex(settings).valueSets.get(typeValue);
  return Boolean(set && set.has(String(value)));
}

/** 追加する。重複なら追加せず既存を返す。 */
function addKeiEntry(guildId, parsed, addedBy) {
  const settings = getSettings(guildId);
  const entries = getKeiEntries(settings);
  const existing = entries.find((entry) => entryKey(entry) === parsed.key);
  if (existing) return { added: false, entry: existing, entries, settings };

  const nextId = entries.reduce((max, entry) => Math.max(max, Number(entry.id) || 0), 0) + 1;
  const entry = {
    id: nextId,
    ...parsed.entry,
    enabled: true,
    addedBy: addedBy || null,
    addedAt: new Date().toISOString(),
  };
  const nextEntries = [...entries, entry];
  const nextSettings = saveSettings(guildId, { keiEntries: nextEntries });
  return { added: true, entry, entries: nextEntries, settings: nextSettings };
}

/** 同じ種類＋値の追加データを取り除く（間違えたとき用）。 */
function removeKeiEntry(guildId, parsed) {
  const settings = getSettings(guildId);
  const entries = getKeiEntries(settings);
  const target = entries.find((entry) => entryKey(entry) === parsed.key);
  if (!target) return { removed: false, entry: null, entries, settings };
  const nextEntries = entries.filter((entry) => entry !== target);
  const nextSettings = saveSettings(guildId, { keiEntries: nextEntries });
  return { removed: true, entry: target, entries: nextEntries, settings: nextSettings };
}

function formatKeiEntry(entry) {
  const type = keiTypeByValue(entry.type);
  const typeName = type ? type.name : entry.type;
  let value;
  if (entry.type === 'allow_user' || entry.type === 'block_user') value = `<@${entry.value}>`;
  else if (entry.type === 'allow_role' || entry.type === 'extra_role' || entry.type === 'join_role') value = `<@&${entry.value}>`;
  else if (entry.type === 'extra_log_channel') value = `<#${entry.value}>`;
  else if (entry.type === 'keyword_response') value = `「${entry.keyword}」→「${entry.response}」`;
  else value = `「${entry.value}」`;
  return `#${entry.id} ${typeName}: ${value}`;
}

function keiCounts(entries) {
  const counts = {};
  for (const type of KEI_TYPES) counts[type.value] = 0;
  for (const entry of entries) {
    if (counts[entry.type] === undefined) counts[entry.type] = 0;
    counts[entry.type] += 1;
  }
  return counts;
}

/**
 * 追加データの稼働部分。
 * @param {{ sendLog: Function, reportError?: Function }} deps
 */
function createKeiRuntime({ sendLog, reportError }) {
  // キーワード応答の連打防止: `${guildId}:${entryId}:${channelId}` -> 最終応答時刻
  const responseCooldown = new Map();
  // 禁止ワード／禁止ユーザーのログ連打防止
  const logCooldown = new Map();

  async function report(context, err, guild, settings, details) {
    if (reportError) await reportError(context, err, { guild, settings, details });
    else console.error(`${context}エラー:`, err);
  }

  function pruneCooldowns(now) {
    // たまに古いキーを掃除して、長時間稼働でもメモリが増え続けないようにする
    if (responseCooldown.size > 1000) {
      for (const [k, at] of responseCooldown) {
        if (now - at > 60 * 1000) responseCooldown.delete(k);
      }
    }
    if (logCooldown.size > 1000) {
      for (const [k, at] of logCooldown) {
        if (now - at > 60 * 1000) logCooldown.delete(k);
      }
    }
  }

  function shouldLog(key) {
    const now = Date.now();
    pruneCooldowns(now);
    if (now - (logCooldown.get(key) || 0) < 60 * 1000) return false;
    logCooldown.set(key, now);
    return true;
  }

  /** メンバー参加時: 禁止ユーザーならキック、参加時付与ロールを付ける */
  async function handleMemberAdd(member) {
    if (!member || !member.guild || member.user.bot) return { blocked: false };
    const settings = getSettings(member.guild.id);

    if (!isOwnerId(member.user.id) && hasKeiEntry(settings, 'block_user', member.user.id)) {
      let action = 'キックできませんでした（Botのロール順位・権限を確認してください）';
      try {
        if (member.kickable) {
          await member.kick('/計: 禁止ユーザー追加リストに一致');
          action = '自動キックしました';
        }
      } catch (err) {
        await report('/計: 禁止ユーザーのキック', err, member.guild, settings,
          `対象: <@${member.user.id}> (${member.user.tag})`);
        action = 'キックに失敗しました（詳細は管理ログ／Render Logs）';
      }
      await sendLog(member.guild, settings, new EmbedBuilder()
        .setTitle('⛔ 禁止ユーザーが参加（/計）')
        .setColor(0xed4245)
        .setDescription(`<@${member.user.id}> (${member.user.tag})\n対応: ${action}`)
        .setTimestamp());
      return { blocked: true };
    }

    const joinRoles = entriesOfType(settings, 'join_role').map((entry) => entry.value);
    const rolesToAdd = joinRoles.filter((roleId) => !member.roles.cache.has(roleId));
    if (rolesToAdd.length > 0) {
      try {
        await member.roles.add(rolesToAdd, '/計: 参加時付与ロール');
      } catch (err) {
        await report('/計: 参加時付与ロール', err, member.guild, settings,
          `対象: <@${member.user.id}> (${member.user.tag})\nロール: ${rolesToAdd.map((id) => `<@&${id}>`).join(' ')}`);
      }
    }
    return { blocked: false };
  }

  /**
   * メッセージ時: 禁止ユーザー・禁止ワードなら削除、キーワード応答なら返信。
   * 戻り値 true = 削除済み（後続のスパム対策は不要）
   */
  async function handleMessage(message) {
    if (!message.guild || message.author.bot) return false;
    const settings = getSettings(message.guild.id);
    const entries = getKeiEntries(settings);
    if (entries.length === 0) return false;
    const owner = isOwnerId(message.author.id);
    const content = String(message.content || '');

    if (!owner && hasKeiEntry(settings, 'block_user', message.author.id)) {
      await message.delete().catch(() => {});
      if (shouldLog(`block:${message.guild.id}:${message.author.id}`)) {
        await sendLog(message.guild, settings, new EmbedBuilder()
          .setTitle('⛔ 禁止ユーザーのメッセージを削除（/計）')
          .setColor(0xed4245)
          .setDescription(`<@${message.author.id}> (${message.author.tag}) in <#${message.channel.id}>`)
          .setTimestamp());
      }
      return true;
    }

    const index = keiIndex(settings);
    const lower = content ? content.toLowerCase() : '';
    if (!owner && content && index.ngWords.length) {
      const found = index.ngWords.find(({ needle }) => lower.includes(needle));
      const hit = found ? found.entry : null;
      if (hit) {
        await message.delete().catch(() => {});
        if (shouldLog(`ng:${message.guild.id}:${message.author.id}:${hit.id}`)) {
          await sendLog(message.guild, settings, new EmbedBuilder()
            .setTitle('🛡️ 禁止ワードを削除（/計）')
            .setColor(0xfee75c)
            .setDescription(
              `<@${message.author.id}> (${message.author.tag}) in <#${message.channel.id}>\n` +
              `一致した追加データ: ${formatKeiEntry(hit)}`)
            .setTimestamp());
        }
        return true;
      }
    }

    if (content && index.keywords.length && !(isStopped('autoResponse') && !owner)) {
      const found = index.keywords.find(({ needle }) => lower.includes(needle));
      const hit = found ? found.entry : null;
      if (hit) {
        const key = `${message.guild.id}:${hit.id}:${message.channel.id}`;
        const now = Date.now();
        if (now - (responseCooldown.get(key) || 0) >= 5 * 1000) {
          responseCooldown.set(key, now);
          await message.reply({
            content: hit.response,
            allowedMentions: { repliedUser: false, parse: [] },
          }).catch((err) => report('/計: キーワード応答', err, message.guild, settings,
            `追加データ: ${formatKeiEntry(hit)}\nチャンネル: <#${message.channel.id}>`));
        }
      }
    }
    return false;
  }

  /** Web認証成功時: 認証追加ロールを全部付ける。失敗したロールID一覧を返す。 */
  async function grantExtraRoles(member, settings) {
    const roleIds = entriesOfType(settings, 'extra_role')
      .map((entry) => entry.value)
      .filter((roleId) => roleId !== settings.roleId && !member.roles.cache.has(roleId));
    if (roleIds.length === 0) return [];
    try {
      await member.roles.add(roleIds, '/計: 認証追加ロール');
      return [];
    } catch (err) {
      await report('/計: 認証追加ロール付与', err, member.guild, settings,
        `対象: <@${member.user.id}> (${member.user.tag})\nロール: ${roleIds.map((id) => `<@&${id}>`).join(' ')}`);
      return roleIds;
    }
  }

  return { handleMemberAdd, handleMessage, grantExtraRoles };
}

module.exports = {
  KEI_TYPES,
  keiTypeByValue,
  extractSnowflake,
  parseKeiEntry,
  entryKey,
  getKeiEntries,
  entriesOfType,
  hasKeiEntry,
  addKeiEntry,
  removeKeiEntry,
  formatKeiEntry,
  keiCounts,
  createKeiRuntime,
};
