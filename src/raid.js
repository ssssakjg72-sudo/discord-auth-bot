'use strict';

/**
 * 嵐（レイド）対策
 *
 * - 参加ラッシュ検知: 時間窓（既定60秒）内にしきい値（既定10人）以上の参加で嵐モード発動
 * - 嵐モード中: 認証を一時停止（index.js側で isRaidActive を確認）、
 *   可能ならサーバーの認証レベルを一時的に「高」へ引き上げ、一定時間後に自動解除
 * - 新規アカウント対策: 作成日が浅いアカウントの参加をログ、設定で自動キックも可能（既定OFF）
 * - メッセージスパム対策: 短時間の連投・メンション連打を検知して削除＋タイムアウト
 *
 * 状態はプロセス内メモリのみ（再起動でリセット）。設定は settings.js 経由。
 */

const { EmbedBuilder, GuildVerificationLevel, PermissionFlagsBits } = require('discord.js');
const { accountAgeDays, accountCreatedAt } = require('./auth-code');
const { getSettings, isOwnerId } = require('./settings');
const { hasKeiEntry, entriesOfType } = require('./kei');

// guildId -> { joins: number[], raidUntil: number, prevVerificationLevel: number|null, timer }
const guildState = new Map();
// `${guildId}:${userId}` -> { times: number[], mentions: number[], lastActionAt: number }
const messageHistory = new Map();

function stateFor(guildId) {
  if (!guildState.has(guildId)) {
    guildState.set(guildId, { joins: [], raidUntil: 0, prevVerificationLevel: null, timer: null });
  }
  return guildState.get(guildId);
}

function isRaidActive(guildId) {
  const state = guildState.get(guildId);
  return Boolean(state && state.raidUntil > Date.now());
}

function raidRemainingMinutes(guildId) {
  const state = guildState.get(guildId);
  if (!state || state.raidUntil <= Date.now()) return 0;
  return Math.ceil((state.raidUntil - Date.now()) / 60000);
}

/**
 * @param {{
 *   sendLog: (guild, settings, embed) => Promise<boolean>,
 *   reportError?: (context: string, err: unknown, options?: object) => Promise<string>,
 * }} deps
 */
function createRaidProtection({ sendLog, reportError }) {
  async function report(context, err, guild, settings, details) {
    if (reportError) {
      await reportError(context, err, { guild, settings, details });
    } else {
      console.error(`${context}エラー:`, err);
    }
  }
  async function startRaidMode(guild, settings, joinCount) {
    const state = stateFor(guild.id);
    const durationMs = Math.max(1, settings.raidDurationMinutes) * 60 * 1000;
    state.raidUntil = Date.now() + durationMs;

    // 認証レベルを一時的に「高」へ（権限がある場合のみ。失敗しても嵐モード自体は続行）
    let levelNote = '認証レベルは変更していません（Botに「サーバー管理」権限がないか、すでに高い設定です）';
    try {
      const me = guild.members.me;
      if (
        me &&
        me.permissions.has(PermissionFlagsBits.ManageGuild) &&
        guild.verificationLevel < GuildVerificationLevel.High
      ) {
        state.prevVerificationLevel = guild.verificationLevel;
        await guild.setVerificationLevel(GuildVerificationLevel.High, '嵐対策: 参加ラッシュ検知');
        levelNote = 'サーバーの認証レベルを一時的に「高」に上げました（解除時に戻します）';
      }
    } catch (err) {
      await report('嵐対策: 認証レベルの引き上げ', err, guild, settings);
      state.prevVerificationLevel = null;
    }

    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      endRaidMode(guild, '時間経過による自動解除').catch((err) =>
        report('嵐対策: 嵐モードの自動解除', err, guild, settings),
      );
    }, durationMs);
    if (state.timer.unref) state.timer.unref();

    await sendLog(
      guild,
      settings,
      new EmbedBuilder()
        .setTitle('🚨 嵐（レイド）検知: 嵐モード発動')
        .setColor(0xed4245)
        .setDescription(
          `${settings.raidWindowSeconds}秒以内に${joinCount}人が参加しました。\n` +
            `・認証ロール付与を一時停止します（約${settings.raidDurationMinutes}分）\n` +
            `・${levelNote}\n` +
            '・すぐ解除したい場合は /嵐対策設定 の「嵐モード解除」をONにしてください',
        )
        .setTimestamp(),
    );
  }

  async function endRaidMode(guild, reason) {
    const state = stateFor(guild.id);
    const wasActive = state.raidUntil > 0;
    state.raidUntil = 0;
    state.joins = [];
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }

    // 上げた認証レベルを元に戻す（管理者が手動で変えていたら触らない）
    if (state.prevVerificationLevel !== null) {
      try {
        if (guild.verificationLevel === GuildVerificationLevel.High) {
          await guild.setVerificationLevel(state.prevVerificationLevel, '嵐対策: 嵐モード解除');
        }
      } catch (err) {
        await report('嵐対策: 認証レベルの復元', err, guild, getSettings(guild.id));
      }
      state.prevVerificationLevel = null;
    }

    if (wasActive) {
      const settings = getSettings(guild.id);
      await sendLog(
        guild,
        settings,
        new EmbedBuilder()
          .setTitle('✅ 嵐モード解除')
          .setColor(0x57f287)
          .setDescription(`認証を再開しました。\n理由: ${reason}`)
          .setTimestamp(),
      );
    }
    return wasActive;
  }

  /** メンバー参加時: 新規アカウント対策＋参加ラッシュ検知 */
  async function handleMemberAdd(member) {
    const guild = member.guild;
    const settings = getSettings(guild.id);
    // オーナーと /計 の許可ユーザーは新規アカウント対策の対象外で、参加ラッシュの人数にも数えない。
    if (!settings.raidEnabled || member.user.bot || isOwnerId(member.user.id)) return;
    if (hasKeiEntry(settings, 'allow_user', member.user.id)) return;

    // ---- 新規アカウント対策 ----
    const ageDays = accountAgeDays(member.user.id);
    if (ageDays < settings.minAccountAgeDays) {
      let action = 'ログのみ（自動キックOFF）';
      if (settings.raidAutoKickNewAccounts) {
        try {
          if (member.kickable) {
            await member.kick(`嵐対策: アカウント作成から${ageDays}日（しきい値${settings.minAccountAgeDays}日未満）`);
            action = '自動キックしました';
          } else {
            action = '自動キックできませんでした（Botのロール順位・権限を確認してください）';
          }
        } catch (err) {
          const errorId = reportError
            ? await reportError('嵐対策: 新規アカウントの自動キック', err, {
                guild,
                settings,
                details: `対象: <@${member.user.id}> (${member.user.tag})`,
              })
            : null;
          if (!reportError) console.error('嵐対策: 新規アカウントの自動キックエラー:', err);
          action = `自動キックに失敗しました${errorId ? `（エラーID: ${errorId}）` : ''}`;
        }
      }
      await sendLog(
        guild,
        settings,
        new EmbedBuilder()
          .setTitle('⚠️ 新規アカウントが参加')
          .setColor(0xfee75c)
          .setDescription(
            `<@${member.user.id}> (${member.user.tag})\n` +
              `アカウント作成日: ${accountCreatedAt(member.user.id).toLocaleDateString('ja-JP')}（${ageDays}日目／しきい値${settings.minAccountAgeDays}日）\n` +
              `対応: ${action}`,
          )
          .setTimestamp(),
      );
    }

    // ---- 参加ラッシュ検知 ----
    const state = stateFor(guild.id);
    const now = Date.now();
    const windowMs = Math.max(5, settings.raidWindowSeconds) * 1000;
    // joinsは時系列順なので、古い分を先頭から落とすだけ（配列を作り直さない）
    let drop = 0;
    while (drop < state.joins.length && now - state.joins[drop] >= windowMs) drop += 1;
    if (drop) state.joins.splice(0, drop);
    state.joins.push(now);

    if (!isRaidActive(guild.id) && state.joins.length >= Math.max(2, settings.raidJoinThreshold)) {
      await startRaidMode(guild, settings, state.joins.length);
    }
  }

  /** メッセージ送信時: 連投・メンション連打の検知 */
  async function handleMessage(message) {
    if (!message.guild || message.author.bot || !message.member) return;
    // オーナーはスパム対策の対象外。
    if (isOwnerId(message.author.id)) return;
    const settings = getSettings(message.guild.id);
    if (!settings.raidEnabled || !settings.raidSpamEnabled) return;
    // /計 の許可ユーザー・許可ロールはスパム対策の対象外。
    if (hasKeiEntry(settings, 'allow_user', message.author.id)) return;
    const allowRoles = entriesOfType(settings, 'allow_role');
    if (allowRoles.some((entry) => message.member.roles.cache.has(entry.value))) return;

    // 管理者・モデレーターは対象外
    const perms = message.member.permissions;
    if (perms.has(PermissionFlagsBits.Administrator) || perms.has(PermissionFlagsBits.ManageMessages)) return;

    const key = `${message.guild.id}:${message.author.id}`;
    const now = Date.now();
    const windowMs = Math.max(1, settings.spamWindowSeconds) * 1000;
    // 古い履歴キーをたまに掃除（長時間稼働でメモリが増え続けないように）
    if (messageHistory.size > 2000) {
      for (const [k, h] of messageHistory) {
        const last = h.times.length ? h.times[h.times.length - 1] : 0;
        if (now - Math.max(last, h.lastActionAt || 0) > 10 * 60 * 1000) {
          messageHistory.delete(k);
        }
      }
    }
    const history = messageHistory.get(key) || { times: [], mentions: [], lastActionAt: 0 };
    // 時系列順なので先頭から落とすだけにする
    let dropTimes = 0;
    while (dropTimes < history.times.length && now - history.times[dropTimes] >= windowMs) dropTimes += 1;
    if (dropTimes) history.times.splice(0, dropTimes);
    let dropMentions = 0;
    while (dropMentions < history.mentions.length
      && now - history.mentions[dropMentions] >= windowMs) dropMentions += 1;
    if (dropMentions) history.mentions.splice(0, dropMentions);
    history.times.push(now);

    const mentionCount =
      (message.mentions.users ? message.mentions.users.size : 0) +
      (message.mentions.roles ? message.mentions.roles.size : 0) +
      (message.mentions.everyone ? 3 : 0);
    for (let i = 0; i < mentionCount; i += 1) history.mentions.push(now);
    messageHistory.set(key, history);

    const tooManyMessages = history.times.length >= Math.max(2, settings.spamMessageLimit);
    const tooManyMentions = history.mentions.length >= Math.max(1, settings.spamMentionLimit);
    if (!tooManyMessages && !tooManyMentions) return;

    // 同じ人への連続アクションを抑える（1分に1回まで）
    if (now - history.lastActionAt < 60 * 1000) {
      await message.delete().catch(() => {});
      return;
    }
    history.lastActionAt = now;
    history.times = [];
    history.mentions = [];

    const reason = tooManyMentions
      ? `${settings.spamWindowSeconds}秒以内にメンション${settings.spamMentionLimit}回以上`
      : `${settings.spamWindowSeconds}秒以内に${settings.spamMessageLimit}通以上の連投`;

    await message.delete().catch(() => {});

    let action = 'メッセージ削除のみ（タイムアウト権限なし）';
    try {
      if (message.member.moderatable) {
        await message.member.timeout(
          Math.max(1, settings.spamTimeoutMinutes) * 60 * 1000,
          `嵐対策: スパム検知（${reason}）`,
        );
        action = `メッセージ削除＋${settings.spamTimeoutMinutes}分タイムアウト`;
      }
    } catch (err) {
      const errorId = reportError
        ? await reportError('嵐対策: スパム対策のタイムアウト', err, {
            guild: message.guild,
            settings,
            details: `対象: <@${message.author.id}> (${message.author.tag}) / チャンネル: <#${message.channel.id}>`,
          })
        : null;
      if (!reportError) console.error('嵐対策: スパム対策のタイムアウトエラー:', err);
      action = `メッセージ削除のみ（タイムアウトに失敗${errorId ? `、エラーID: ${errorId}` : ''}）`;
    }

    await sendLog(
      message.guild,
      settings,
      new EmbedBuilder()
        .setTitle('🛡️ スパム検知')
        .setColor(0xfee75c)
        .setDescription(
          `<@${message.author.id}> (${message.author.tag}) in <#${message.channel.id}>\n` +
            `理由: ${reason}\n対応: ${action}`,
        )
        .setTimestamp(),
    );
  }

  return { handleMemberAdd, handleMessage, endRaidMode };
}

module.exports = { createRaidProtection, isRaidActive, raidRemainingMinutes };
