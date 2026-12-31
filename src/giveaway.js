'use strict';

/**
 * プレゼント抽選（ギブアウェイ）
 *   /プレゼント作成（管理者）: 配布内容・締切・当選人数・参加方法
 *     （🎉リアクション or ボタン押して参加）を指定して投稿。
 *     締切時刻に自動抽選して当選者を発表する。
 *   /プレゼント管理（管理者）: 一覧・参加者確認・手動締切・再抽選・キャンセル
 *   投稿のボタンからも参加者確認・手動締切・再抽選ができる。
 *
 * 抽選データはサーバー設定に保存し、Discord側バックアップにも含まれるため、
 * Bot再起動・再デプロイ後も締切タイマーが復旧し、締切を過ぎていれば
 * 起動時に自動で抽選・発表する。
 */

const crypto = require('crypto');
const {
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');
const { getSettings, saveSettings } = require('./settings');
const { drawWinners, fetchReactors, parseEmojiInput, emojiDisplay } = require('./features');
const { isStopped, maintenanceMessage } = require('./maintenance');

const MAX_GIVEAWAYS_KEPT = 50;
const MAX_DEADLINE_DAYS = 30;
const MIN_DEADLINE_SECONDS = 30;

const giveawayCommands = [
  new SlashCommandBuilder()
    .setName('プレゼント作成')
    .setDescription('プレゼント抽選を作成します。締切時刻に自動抽選・当選発表（管理者のみ）')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) =>
      o.setName('配布内容').setDescription('配るもの（例: Nitro1ヶ月、ゲームキー）').setRequired(true).setMaxLength(200))
    .addStringOption((o) =>
      o.setName('締切').setDescription('締切時刻。例: 30分後 / 2時間後 / 今日21:00 / 明日21:00 / 12/31 21:00').setRequired(true).setMaxLength(50))
    .addIntegerOption((o) =>
      o.setName('当選人数').setDescription('当選者の人数（既定1人）').setMinValue(1).setMaxValue(50).setRequired(false))
    .addStringOption((o) =>
      o.setName('参加方法').setDescription('参加のしかた（既定はボタン）').setRequired(false)
        .addChoices(
          { name: 'ボタン押して参加', value: 'button' },
          { name: 'リアクションで参加', value: 'reaction' },
        ))
    .addStringOption((o) =>
      o.setName('絵文字').setDescription('リアクション参加の絵文字（既定🎉）').setRequired(false).setMaxLength(100))
    .addStringOption((o) =>
      o.setName('説明').setDescription('補足説明（任意）').setRequired(false).setMaxLength(1000))
    .addChannelOption((o) =>
      o.setName('チャンネル').setDescription('投稿先（省略でこのチャンネル）')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(false)),
  new SlashCommandBuilder()
    .setName('プレゼント管理')
    .setDescription('プレゼント抽選の一覧・参加者・締切・再抽選・キャンセル（管理者のみ）')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) =>
      o.setName('操作').setDescription('やること').setRequired(true)
        .addChoices(
          { name: '一覧', value: 'list' },
          { name: '参加者確認', value: 'participants' },
          { name: '今すぐ締切して抽選', value: 'end' },
          { name: '再抽選', value: 'reroll' },
          { name: 'キャンセル', value: 'cancel' },
        ))
    .addStringOption((o) =>
      o.setName('id').setDescription('プレゼントID（省略で最新のもの）').setRequired(false).setMaxLength(20)),
].map((c) => c.toJSON());

// ---------- 締切時刻の解析（日本時間） ----------

function jstParts(date) {
  const parts = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric',
  }).formatToParts(date);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

function jstToDate(year, month, day, hour, minute) {
  return new Date(Date.UTC(year, month - 1, day, hour - 9, minute));
}

function parseDeadline(input, now = new Date()) {
  const text = String(input || '').trim();
  let date = null;
  const relative = text.match(/^(\d+)\s*(分|時間|日|m|h|d)(後)?$/i);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2].toLowerCase();
    const ms = unit === '分' || unit === 'm' ? amount * 60 * 1000
      : unit === '時間' || unit === 'h' ? amount * 60 * 60 * 1000
        : amount * 24 * 60 * 60 * 1000;
    date = new Date(now.getTime() + ms);
  } else {
    const timeMatch = text.match(/(\d{1,2})[:時](\d{1,2})?分?/);
    if (!timeMatch) {
      return { error: '締切の書き方が分かりませんでした。例: `30分後` / `2時間後` / `今日21:00` / `明日21:00` / `12/31 21:00`' };
    }
    const hour = Number(timeMatch[1]);
    const minute = Number(timeMatch[2] || 0);
    if (hour > 23 || minute > 59) return { error: '時刻は 0:00〜23:59 で指定してください。' };
    const today = jstParts(now);
    const full = text.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    const monthDay = text.match(/(?:^|\s)(\d{1,2})\/(\d{1,2})(?:\s|$)/);
    if (full) {
      date = jstToDate(Number(full[1]), Number(full[2]), Number(full[3]), hour, minute);
    } else if (monthDay) {
      date = jstToDate(today.year, Number(monthDay[1]), Number(monthDay[2]), hour, minute);
      if (date.getTime() <= now.getTime()) {
        date = jstToDate(today.year + 1, Number(monthDay[1]), Number(monthDay[2]), hour, minute);
      }
    } else if (/明後日/.test(text)) {
      date = jstToDate(today.year, today.month, today.day + 2, hour, minute);
    } else if (/明日/.test(text)) {
      date = jstToDate(today.year, today.month, today.day + 1, hour, minute);
    } else {
      // 今日（時刻だけ指定で過ぎていたら明日）
      date = jstToDate(today.year, today.month, today.day, hour, minute);
      if (!/今日/.test(text) && date.getTime() <= now.getTime()) {
        date = jstToDate(today.year, today.month, today.day + 1, hour, minute);
      }
    }
  }
  if (!date || Number.isNaN(date.getTime())) {
    return { error: '締切の書き方が分かりませんでした。例: `30分後` / `今日21:00` / `明日21:00`' };
  }
  if (date.getTime() - now.getTime() < MIN_DEADLINE_SECONDS * 1000) {
    return { error: `締切は${MIN_DEADLINE_SECONDS}秒以上先にしてください（例: 5分後）。` };
  }
  if (date.getTime() - now.getTime() > MAX_DEADLINE_DAYS * 24 * 60 * 60 * 1000) {
    return { error: `締切は${MAX_DEADLINE_DAYS}日以内にしてください。` };
  }
  return { date };
}

function formatJst(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? '不明'
    : date.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
}

// ---------- 保存 ----------

function getGiveaways(guildId) {
  const list = getSettings(guildId).giveaways;
  return Array.isArray(list) ? list : [];
}

function saveGiveaway(guildId, record) {
  const list = getGiveaways(guildId).filter((g) => g.id !== record.id);
  list.push(record);
  // 開催中は残し、終了・キャンセル済みは新しい順に上限まで保持
  const active = list.filter((g) => g.status === 'active');
  const finished = list.filter((g) => g.status !== 'active').slice(-MAX_GIVEAWAYS_KEPT);
  saveSettings(guildId, { giveaways: [...finished, ...active] });
  return record;
}

function findGiveaway(guildId, id, { activeOnly = false } = {}) {
  const list = getGiveaways(guildId);
  if (id) return list.find((g) => g.id === String(id).trim()) || null;
  const sorted = [...list].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  if (activeOnly) return sorted.find((g) => g.status === 'active') || null;
  return sorted.find((g) => g.status === 'active') || sorted[0] || null;
}

// ---------- 表示 ----------

function participantCount(record) {
  if (record.method === 'button') return (record.participants || []).length;
  if (Array.isArray(record.participantIds)) return record.participantIds.length;
  return null; // リアクション式は締切まで未集計
}

function giveawayEmbed(record) {
  const endsUnix = Math.floor(new Date(record.endsAt).getTime() / 1000);
  const count = participantCount(record);
  const lines = [];
  if (record.description) lines.push(record.description, '');
  if (record.status === 'active') {
    lines.push(
      record.method === 'button'
        ? '🎉 下の「参加する」ボタンを押すと参加できます（もう一度押すと取消）'
        : `${record.emojiDisplay || '🎉'} このメッセージにリアクションすると参加できます`,
      `⏰ 締切: <t:${endsUnix}:F>（<t:${endsUnix}:R>）`,
      `🏆 当選: ${record.winnerCount}人`,
      `👥 参加者: ${count === null ? '集計は締切時' : `${count}人`}`,
    );
  } else if (record.status === 'ended') {
    lines.push(
      `⏰ 締切: ${formatJst(record.endsAt)}`,
      `👥 参加者: ${count === null ? 0 : count}人`,
      '',
      record.winners && record.winners.length
        ? `🏆 **当選者**\n${record.winners.map((id, i) => `${i + 1}. <@${id}>`).join('\n')}`
        : '参加者がいなかったため、当選者はいません。',
    );
    if (record.rerollCount) lines.push('', `（再抽選 ${record.rerollCount}回）`);
  } else {
    lines.push('このプレゼント抽選はキャンセルされました。');
  }
  return new EmbedBuilder()
    .setTitle(`🎁 プレゼント抽選: ${record.prize}`)
    .setDescription(lines.join('\n'))
    .setColor(record.status === 'active' ? 0xeb459e : record.status === 'ended' ? 0x57f287 : 0x99aab5)
    .setFooter({ text: `ID: ${record.id}｜作成: ${record.createdByTag || record.createdBy}` })
    .setTimestamp(new Date(record.createdAt));
}

function giveawayButtons(record) {
  const buttons = [];
  if (record.status === 'active' && record.method === 'button') {
    buttons.push(new ButtonBuilder()
      .setCustomId(`giveaway:join:${record.id}`)
      .setLabel('🎉 参加する')
      .setStyle(ButtonStyle.Success));
  }
  buttons.push(new ButtonBuilder()
    .setCustomId(`giveaway:list:${record.id}`)
    .setLabel('👥 参加者')
    .setStyle(ButtonStyle.Secondary));
  if (record.status === 'active') {
    buttons.push(new ButtonBuilder()
      .setCustomId(`giveaway:end:${record.id}`)
      .setLabel('⏰ 締切して抽選（管理者）')
      .setStyle(ButtonStyle.Primary));
  }
  if (record.status === 'ended') {
    buttons.push(new ButtonBuilder()
      .setCustomId(`giveaway:reroll:${record.id}`)
      .setLabel('🔁 再抽選（管理者）')
      .setStyle(ButtonStyle.Secondary));
  }
  return [new ActionRowBuilder().addComponents(buttons)];
}

function giveawayPayload(record) {
  return { embeds: [giveawayEmbed(record)], components: giveawayButtons(record) };
}

// ---------- タイマー・抽選実行 ----------

const timers = new Map(); // `${guildId}:${id}` -> timeout
let runtimeCtx = null;

function clearTimer(guildId, id) {
  const key = `${guildId}:${id}`;
  if (timers.has(key)) {
    clearTimeout(timers.get(key));
    timers.delete(key);
  }
}

function scheduleGiveaway(client, guild, record, ctx) {
  if (ctx) runtimeCtx = ctx;
  clearTimer(record.guildId, record.id);
  if (record.status !== 'active') return;
  const delay = new Date(record.endsAt).getTime() - Date.now();
  const fire = async () => {
    timers.delete(`${record.guildId}:${record.id}`);
    const latest = findGiveaway(record.guildId, record.id);
    if (!latest || latest.status !== 'active') return;
    const targetGuild = guild || (client.guilds.cache && client.guilds.cache.get(record.guildId));
    if (!targetGuild) return;
    await endGiveaway(client, targetGuild, latest, runtimeCtx || {}).catch((err) => {
      console.error(`プレゼント抽選の自動締切失敗: guild=${record.guildId} id=${record.id}`, err);
    });
  };
  if (delay <= 0) {
    setTimeout(fire, 1000).unref?.();
    return;
  }
  // setTimeout上限（約24.8日）を超える場合は分割して待つ
  const wait = Math.min(delay, 24 * 60 * 60 * 1000);
  const timer = setTimeout(() => {
    if (new Date(record.endsAt).getTime() - Date.now() > 0) {
      scheduleGiveaway(client, guild, record, ctx);
    } else {
      fire();
    }
  }, wait);
  if (timer.unref) timer.unref();
  timers.set(`${record.guildId}:${record.id}`, timer);
}

async function fetchGiveawayMessage(guild, record) {
  const channel = guild.channels.cache.get(record.channelId)
    || await guild.channels.fetch(record.channelId).catch(() => null);
  if (!channel || !channel.isTextBased()) return { channel: null, message: null };
  const message = await channel.messages.fetch(record.messageId).catch(() => null);
  return { channel, message };
}

async function collectParticipantIds(client, record) {
  if (record.method === 'button') {
    return [...new Set(record.participants || [])];
  }
  const { pool } = await fetchReactors(client, record.channelId, record.messageId, record.emojiApi);
  return pool.map((user) => user.id);
}

/**
 * 締切して抽選・発表する。reroll=true なら終了済みを抽選し直す。
 * 戻り値: { record, winners } / { error }
 */
async function endGiveaway(client, guild, record, ctx = {}, { reroll = false } = {}) {
  if (!reroll && record.status !== 'active') {
    return { error: 'このプレゼント抽選はすでに終了しています。' };
  }
  if (reroll && record.status !== 'ended') {
    return { error: '再抽選は終了済みのプレゼント抽選だけできます。' };
  }
  let participantIds;
  if (reroll && Array.isArray(record.participantIds)) {
    participantIds = record.participantIds;
  } else {
    try {
      participantIds = await collectParticipantIds(client, record);
    } catch (err) {
      return { error: `参加者を取得できませんでした（${err.message}）。Botの権限とメッセージの有無を確認してください。` };
    }
  }
  const winners = drawWinners(participantIds, record.winnerCount);
  const updated = {
    ...record,
    status: 'ended',
    participantIds,
    winners,
    endedAt: new Date().toISOString(),
    rerollCount: (record.rerollCount || 0) + (reroll ? 1 : 0),
  };
  saveGiveaway(guild.id, updated);
  clearTimer(guild.id, record.id);

  const { channel, message } = await fetchGiveawayMessage(guild, updated);
  if (message) await message.edit(giveawayPayload(updated)).catch(() => null);
  if (channel) {
    const announcement = winners.length
      ? `🎉 **プレゼント抽選「${updated.prize}」当選発表**${reroll ? '（再抽選）' : ''}\n`
        + `おめでとうございます！ ${winners.map((id) => `<@${id}>`).join(' ')}\n`
        + `（参加者${participantIds.length}人から${winners.length}人当選）`
      : `🎁 プレゼント抽選「${updated.prize}」は、参加者がいなかったため当選者なしで終了しました。`;
    await channel.send({
      content: announcement,
      allowedMentions: { users: winners },
    }).catch((err) => console.warn('当選発表の送信失敗:', err.message));
  }
  if (ctx.syncConfig) ctx.syncConfig(guild);
  return { record: updated, winners };
}

async function cancelGiveaway(guild, record, ctx = {}) {
  if (record.status !== 'active') return { error: '開催中のプレゼント抽選だけキャンセルできます。' };
  const updated = { ...record, status: 'cancelled', endedAt: new Date().toISOString() };
  saveGiveaway(guild.id, updated);
  clearTimer(guild.id, record.id);
  const { message } = await fetchGiveawayMessage(guild, updated);
  if (message) await message.edit(giveawayPayload(updated)).catch(() => null);
  if (ctx.syncConfig) ctx.syncConfig(guild);
  return { record: updated };
}

function participantsText(record, participantIds) {
  if (!participantIds.length) return '参加者はまだいません。';
  const shown = participantIds.slice(0, 100);
  return `👥 参加者 ${participantIds.length}人\n`
    + shown.map((id, i) => `${i + 1}. <@${id}>`).join('\n')
    + (participantIds.length > shown.length ? `\n…ほか${participantIds.length - shown.length}人` : '');
}

/** 起動時・参加時に開催中プレゼントのタイマーを復旧（締切超過は即抽選）。 */
function restoreGiveaways(client, guild, ctx) {
  if (ctx) runtimeCtx = ctx;
  let restored = 0;
  for (const record of getGiveaways(guild.id)) {
    if (record.status === 'active') {
      scheduleGiveaway(client, guild, record, ctx);
      restored += 1;
    }
  }
  if (restored) console.log(`プレゼント抽選タイマー復旧: guild=${guild.id} ${restored}件`);
  return restored;
}

function initGiveaways(client, ctx) {
  runtimeCtx = ctx;
  for (const guild of client.guilds.cache.values()) {
    restoreGiveaways(client, guild, ctx);
  }
}

// ---------- コマンド・ボタン処理 ----------

/**
 * ctx: { canManage, denyIfCannotManage, isOwnerId, syncConfig(guild) }
 * 処理したら true。
 */
async function handleGiveawayInteraction(interaction, ctx) {
  if (ctx) runtimeCtx = ctx;

  if (interaction.isButton && interaction.isButton()
    && typeof interaction.customId === 'string'
    && interaction.customId.startsWith('giveaway:')) {
    if (!interaction.guild) {
      await interaction.reply({ ephemeral: true, content: 'サーバー内でのみ実行できます。' });
      return true;
    }
    const [, action, id] = interaction.customId.split(':');
    const record = findGiveaway(interaction.guild.id, id);
    if (!record) {
      await interaction.reply({ ephemeral: true, content: 'このプレゼント抽選は見つかりませんでした（終了・削除済みの可能性があります）。' });
      return true;
    }

    if (action === 'join') {
      const isOwner = ctx.isOwnerId && ctx.isOwnerId(interaction.user.id);
      if (isStopped('features') && !isOwner) {
        await interaction.reply({ ephemeral: true, content: maintenanceMessage() });
        return true;
      }
      if (record.status !== 'active') {
        await interaction.reply({ ephemeral: true, content: 'このプレゼント抽選はすでに終了しています。' });
        return true;
      }
      if (interaction.user.bot) {
        await interaction.reply({ ephemeral: true, content: 'Botは参加できません。' });
        return true;
      }
      const participants = [...(record.participants || [])];
      const index = participants.indexOf(interaction.user.id);
      let joined;
      if (index >= 0) {
        participants.splice(index, 1);
        joined = false;
      } else {
        participants.push(interaction.user.id);
        joined = true;
      }
      const updated = saveGiveaway(interaction.guild.id, { ...record, participants });
      await interaction.reply({
        ephemeral: true,
        content: joined
          ? `🎉 「${record.prize}」に参加しました！（参加者${participants.length}人・締切 ${formatJst(record.endsAt)}）`
          : `参加を取り消しました。（参加者${participants.length}人）`,
      });
      if (interaction.message) {
        await interaction.message.edit(giveawayPayload(updated)).catch(() => null);
      }
      if (ctx.syncConfig) ctx.syncConfig(interaction.guild);
      return true;
    }

    if (action === 'list') {
      await interaction.deferReply({ ephemeral: true });
      let participantIds;
      try {
        participantIds = record.status === 'active' || !Array.isArray(record.participantIds)
          ? await collectParticipantIds(interaction.client, record)
          : record.participantIds;
      } catch (err) {
        await interaction.editReply(`参加者を取得できませんでした（${err.message}）。`);
        return true;
      }
      await interaction.editReply({
        content: `🎁 「${record.prize}」（ID: ${record.id}）\n${participantsText(record, participantIds)}`,
        allowedMentions: { parse: [] },
      });
      return true;
    }

    if (action === 'end' || action === 'reroll') {
      if (!ctx.canManage(interaction)) {
        await interaction.reply({ ephemeral: true, content: 'この操作は管理者またはBotオーナーだけが実行できます。' });
        return true;
      }
      await interaction.deferReply({ ephemeral: true });
      const result = await endGiveaway(
        interaction.client, interaction.guild, record, ctx, { reroll: action === 'reroll' },
      );
      await interaction.editReply(result.error
        ? `❌ ${result.error}`
        : `✅ ${action === 'reroll' ? '再抽選' : '締切して抽選'}しました。当選: ${result.winners.length ? result.winners.map((w) => `<@${w}>`).join(' ') : 'なし'}`);
      return true;
    }
    return true;
  }

  if (!interaction.isChatInputCommand()) return false;
  const name = interaction.commandName;
  if (name !== 'プレゼント作成' && name !== 'プレゼント管理') return false;
  if (!interaction.guild) {
    await interaction.reply({ ephemeral: true, content: 'サーバー内でのみ実行できます。' });
    return true;
  }
  if (await ctx.denyIfCannotManage(interaction)) return true;

  if (name === 'プレゼント作成') {
    const prize = interaction.options.getString('配布内容');
    const deadline = parseDeadline(interaction.options.getString('締切'));
    if (deadline.error) {
      await interaction.reply({ ephemeral: true, content: `❌ ${deadline.error}` });
      return true;
    }
    const method = interaction.options.getString('参加方法') || 'button';
    const emojiInput = interaction.options.getString('絵文字') || '🎉';
    const parsedEmoji = parseEmojiInput(emojiInput);
    if (method === 'reaction' && (!parsedEmoji || parsedEmoji.error || !parsedEmoji.api)) {
      await interaction.reply({
        ephemeral: true,
        content: `❌ 絵文字が使えません。実際の絵文字（例: 🎉）を指定してください。${parsedEmoji && parsedEmoji.error ? `\n${parsedEmoji.error}` : ''}`,
      });
      return true;
    }
    const channel = interaction.options.getChannel('チャンネル') || interaction.channel;
    const record = {
      id: crypto.randomBytes(4).toString('hex'),
      guildId: interaction.guild.id,
      channelId: channel.id,
      messageId: null,
      prize,
      description: interaction.options.getString('説明') || '',
      winnerCount: interaction.options.getInteger('当選人数') || 1,
      method,
      emojiApi: method === 'reaction' ? parsedEmoji.api : null,
      emojiDisplay: method === 'reaction' ? emojiDisplay(parsedEmoji) : null,
      participants: [],
      participantIds: null,
      winners: [],
      status: 'active',
      createdAt: new Date().toISOString(),
      createdBy: interaction.user.id,
      createdByTag: interaction.user.tag,
      endsAt: deadline.date.toISOString(),
      endedAt: null,
      rerollCount: 0,
    };
    await interaction.deferReply({ ephemeral: true });
    let message;
    try {
      message = await channel.send(giveawayPayload(record));
    } catch (err) {
      await interaction.editReply(
        `❌ <#${channel.id}> に投稿できませんでした（${err.message}）。Botの閲覧・送信・埋め込みリンク権限を確認してください。`,
      );
      return true;
    }
    record.messageId = message.id;
    saveGiveaway(interaction.guild.id, record);
    scheduleGiveaway(interaction.client, interaction.guild, record, ctx);
    let reactionNote = '';
    if (method === 'reaction') {
      const reacted = await message.react(record.emojiApi).catch(() => null);
      if (!reacted) {
        reactionNote = '\n⚠️ Botがリアクションを付けられませんでした。チャンネルで「リアクションの追加」権限を確認してください（参加者自身がリアクションすれば抽選対象になります）。';
      }
    }
    if (ctx.syncConfig) ctx.syncConfig(interaction.guild);
    await interaction.editReply(
      `🎁 プレゼント抽選を作成しました（ID: ${record.id}）\n`
      + `・配布内容: ${prize}\n・投稿先: <#${channel.id}>\n`
      + `・参加方法: ${method === 'button' ? 'ボタン押して参加' : `${record.emojiDisplay} リアクションで参加`}\n`
      + `・締切: ${formatJst(record.endsAt)}（自動抽選・当選発表）\n・当選: ${record.winnerCount}人\n`
      + '管理は投稿のボタン、または `/プレゼント管理` でできます。'
      + reactionNote,
    );
    return true;
  }

  // /プレゼント管理
  const operation = interaction.options.getString('操作');
  const id = interaction.options.getString('id');
  if (operation === 'list') {
    const list = [...getGiveaways(interaction.guild.id)]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 10);
    await interaction.reply({
      ephemeral: true,
      allowedMentions: { parse: [] },
      content: list.length
        ? '🎁 プレゼント抽選一覧（新しい順）\n' + list.map((g) => {
          const status = g.status === 'active' ? '開催中' : g.status === 'ended' ? '終了' : 'キャンセル';
          const count = participantCount(g);
          return `・[${status}] ${g.prize}（ID: ${g.id}／締切 ${formatJst(g.endsAt)}／参加者 ${count === null ? '締切時集計' : `${count}人`}／当選 ${g.winnerCount}人）`;
        }).join('\n')
        : 'プレゼント抽選はまだありません。`/プレゼント作成` で作れます。',
    });
    return true;
  }

  const record = findGiveaway(interaction.guild.id, id, { activeOnly: operation === 'end' || operation === 'cancel' });
  if (!record) {
    await interaction.reply({
      ephemeral: true,
      content: id
        ? `ID ${id} のプレゼント抽選が見つかりません。/プレゼント管理 操作:一覧 で確認してください。`
        : '対象のプレゼント抽選がありません。/プレゼント作成 で作ってください。',
    });
    return true;
  }
  await interaction.deferReply({ ephemeral: true });
  if (operation === 'participants') {
    let participantIds;
    try {
      participantIds = record.status === 'active' || !Array.isArray(record.participantIds)
        ? await collectParticipantIds(interaction.client, record)
        : record.participantIds;
    } catch (err) {
      await interaction.editReply(`参加者を取得できませんでした（${err.message}）。`);
      return true;
    }
    await interaction.editReply({
      content: `🎁 「${record.prize}」（ID: ${record.id}）\n${participantsText(record, participantIds)}`,
      allowedMentions: { parse: [] },
    });
    return true;
  }
  if (operation === 'end' || operation === 'reroll') {
    const result = await endGiveaway(
      interaction.client, interaction.guild, record, ctx, { reroll: operation === 'reroll' },
    );
    await interaction.editReply(result.error
      ? `❌ ${result.error}`
      : `✅ ${operation === 'reroll' ? '再抽選' : '締切して抽選'}しました。当選: ${result.winners.length ? result.winners.map((w) => `<@${w}>`).join(' ') : 'なし'}`);
    return true;
  }
  if (operation === 'cancel') {
    const result = await cancelGiveaway(interaction.guild, record, ctx);
    await interaction.editReply(result.error ? `❌ ${result.error}` : `🗑️ 「${record.prize}」をキャンセルしました。`);
    return true;
  }
  return true;
}

module.exports = {
  giveawayCommands,
  handleGiveawayInteraction,
  initGiveaways,
  restoreGiveaways,
  // テスト・再利用用
  parseDeadline,
  formatJst,
  getGiveaways,
  findGiveaway,
  saveGiveaway,
  endGiveaway,
  cancelGiveaway,
  giveawayEmbed,
  giveawayButtons,
};
