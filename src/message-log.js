'use strict';

/**
 * 削除・編集メッセージの記録（管理者専用）
 *   - messageDelete / messageDeleteBulk / messageUpdate を管理ログへ送信
 *   - 直近50件をメモリ＋サーバー設定（data/settings.json）に保持し、
 *     /削除履歴（管理者のみ）で後から確認できる
 *   - /削除ログ設定（管理者のみ）で ON/OFF と記録先チャンネルを指定
 *   - Bot自身のメッセージは記録しない
 *
 * 注意: Botが起動する前からあったメッセージや、キャッシュにない古い
 * メッセージは内容を取得できない場合がある（その旨を記録する）。
 * 添付ファイルはURLだけを残すため、Discord側で消えると開けなくなる。
 */

const {
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
  ChannelType,
} = require('discord.js');
const { getSettings, saveSettings } = require('./settings');

const MAX_HISTORY = 50;
const MAX_STORED_CONTENT = 1000;
const MAX_ATTACHMENTS = 10;

const messageLogCommands = [
  new SlashCommandBuilder()
    .setName('削除ログ設定')
    .setDescription('削除・編集メッセージの記録を設定します（管理者のみ）')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addBooleanOption((o) => o.setName('有効').setDescription('削除・編集ログのON/OFF（既定ON）').setRequired(false))
    .addChannelOption((o) =>
      o
        .setName('チャンネル')
        .setDescription('記録先チャンネル（省略時は管理ログチャンネル）')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(false),
    )
    .addBooleanOption((o) =>
      o.setName('記録先を管理ログに戻す').setDescription('ONで専用チャンネル指定を解除します').setRequired(false),
    )
    .addBooleanOption((o) =>
      o.setName('履歴クリア').setDescription('ONで保存済みの削除・編集履歴を消します').setRequired(false),
    ),
  new SlashCommandBuilder()
    .setName('削除履歴')
    .setDescription('直近の削除・編集メッセージ履歴を表示します（管理者のみ）')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addIntegerOption((o) =>
      o.setName('件数').setDescription('表示する件数（既定10件・最大50件）').setMinValue(1).setMaxValue(50).setRequired(false),
    )
    .addStringOption((o) =>
      o
        .setName('種類')
        .setDescription('削除だけ／編集だけに絞る')
        .setRequired(false)
        .addChoices(
          { name: 'すべて', value: 'all' },
          { name: '削除だけ', value: 'delete' },
          { name: '編集だけ', value: 'edit' },
        ),
    )
    .addUserOption((o) => o.setName('ユーザー').setDescription('このユーザーの履歴だけ表示').setRequired(false)),
].map((c) => c.toJSON());

// メモリ内キャッシュ（guildId -> entries[]）。設定ファイルにも保存するので、
// 再起動後は設定から読み直して続きを保持する。
const historyCache = new Map();

function truncate(text, maxLength) {
  const value = String(text ?? '');
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function getHistory(guildId) {
  if (!historyCache.has(guildId)) {
    const saved = getSettings(guildId).messageHistory;
    historyCache.set(guildId, Array.isArray(saved) ? saved.slice(-MAX_HISTORY) : []);
  }
  return historyCache.get(guildId);
}

function pushHistory(guildId, entry) {
  const entries = [...getHistory(guildId), entry].slice(-MAX_HISTORY);
  historyCache.set(guildId, entries);
  saveSettings(guildId, { messageHistory: entries });
  return entries;
}

function clearHistory(guildId) {
  historyCache.set(guildId, []);
  saveSettings(guildId, { messageHistory: [] });
}

function attachmentList(message) {
  if (!message || !message.attachments) return [];
  const values =
    typeof message.attachments.values === 'function'
      ? [...message.attachments.values()]
      : Array.isArray(message.attachments)
        ? message.attachments
        : [];
  return values.slice(0, MAX_ATTACHMENTS).map((a) => ({
    name: truncate(a.name || '添付ファイル', 100),
    url: a.url || a.proxyURL || null,
  })).filter((a) => a.url);
}

function isOwnMessage(message) {
  const selfId = message && message.client && message.client.user && message.client.user.id;
  return Boolean(selfId && message.author && message.author.id === selfId);
}

function buildEntry(type, message, extra = {}) {
  const author = message.author || null;
  return {
    type, // 'delete' | 'edit'
    at: new Date().toISOString(),
    messageId: message.id || null,
    channelId: message.channelId || (message.channel && message.channel.id) || null,
    authorId: author ? author.id : null,
    authorTag: author ? author.tag || author.username || null : null,
    content: truncate(message.content || '', MAX_STORED_CONTENT),
    before: extra.before !== undefined ? truncate(extra.before || '', MAX_STORED_CONTENT) : null,
    after: extra.after !== undefined ? truncate(extra.after || '', MAX_STORED_CONTENT) : null,
    attachments: attachmentList(message),
    stickerCount: message.stickers && typeof message.stickers.size === 'number' ? message.stickers.size : 0,
    messageCreatedAt: message.createdAt ? new Date(message.createdAt).toISOString() : null,
    url: message.url || null,
    partial: Boolean(message.partial),
  };
}

function formatTime(iso) {
  if (!iso) return '不明';
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? '不明'
    : date.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
}

function contentOrNote(entry, text) {
  if (text) return truncate(text, 1024);
  if (entry.attachments.length > 0) return '（本文なし・添付ファイルのみ）';
  if (entry.stickerCount > 0) return '（本文なし・スタンプのみ）';
  if (entry.partial) return '（内容を取得できませんでした。Bot起動前・古いメッセージの可能性があります）';
  return '（本文なし）';
}

function entryEmbed(entry) {
  const isDelete = entry.type === 'delete';
  const fields = [
    {
      name: '投稿者',
      value: entry.authorId
        ? `<@${entry.authorId}>${entry.authorTag ? ` (${entry.authorTag})` : ''}\nID: ${entry.authorId}`
        : '不明（取得できませんでした）',
      inline: true,
    },
    {
      name: 'チャンネル',
      value: entry.channelId ? `<#${entry.channelId}>` : '不明',
      inline: true,
    },
    { name: '投稿時刻', value: formatTime(entry.messageCreatedAt), inline: true },
  ];
  if (isDelete) {
    fields.push({ name: '削除された内容', value: contentOrNote(entry, entry.content) });
  } else {
    fields.push({ name: '編集前', value: contentOrNote(entry, entry.before) });
    fields.push({ name: '編集後', value: contentOrNote(entry, entry.after) });
  }
  if (entry.attachments.length > 0) {
    fields.push({
      name: '添付ファイル',
      value: truncate(entry.attachments.map((a) => `[${a.name}](${a.url})`).join('\n'), 1024),
    });
  }
  if (!isDelete && entry.url) {
    fields.push({ name: 'メッセージへ', value: entry.url });
  }
  return new EmbedBuilder()
    .setTitle(isDelete ? '🗑️ メッセージ削除' : '✏️ メッセージ編集')
    .setColor(isDelete ? 0xed4245 : 0xfee75c)
    .addFields(fields)
    .setFooter({ text: entry.messageId ? `メッセージID: ${entry.messageId}` : 'メッセージID不明' })
    .setTimestamp(new Date(entry.at));
}

/**
 * 記録先へ送信。専用チャンネル指定があればそこへ、なければ管理ログ
 * （sendLog: メイン＋/計の追加ログチャンネル）へ送る。
 */
async function sendEntry(guild, settings, entry, sendLog) {
  const embed = entryEmbed(entry);
  if (settings.messageLogChannelId) {
    try {
      const channel = await guild.channels.fetch(settings.messageLogChannelId);
      if (channel && channel.isTextBased()) {
        await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
        return true;
      }
      console.warn(
        `削除ログの記録先がテキストチャンネルではありません: guild=${guild.id} channel=${settings.messageLogChannelId}`,
      );
    } catch (err) {
      console.error(
        `削除ログの送信に失敗: guild=${guild.id} channel=${settings.messageLogChannelId}`,
        err,
      );
    }
    return false;
  }
  if (typeof sendLog === 'function') return sendLog(guild, settings, embed);
  return false;
}

async function recordEntry(guild, entry, ctx) {
  const settings = getSettings(guild.id);
  if (settings.messageLogEnabled === false) return false;
  pushHistory(guild.id, entry);
  await sendEntry(guild, settings, entry, ctx && ctx.sendLog);
  return true;
}

/** messageDelete ハンドラ。ctx: { sendLog, reportError } */
async function handleMessageDelete(message, ctx) {
  if (!message || !message.guild) return;
  if (isOwnMessage(message)) return;
  await recordEntry(message.guild, buildEntry('delete', message), ctx);
}

/** messageDeleteBulk ハンドラ（一括削除も1件ずつ記録）。 */
async function handleMessageDeleteBulk(messages, ctx) {
  const list = messages && typeof messages.values === 'function' ? [...messages.values()] : [];
  for (const message of list) {
    // eslint-disable-next-line no-await-in-loop
    await handleMessageDelete(message, ctx);
  }
}

/** messageUpdate ハンドラ。本文が変わったときだけ記録（埋め込み展開などは除外）。 */
async function handleMessageUpdate(oldMessage, newMessage, ctx) {
  if (!newMessage || !newMessage.guild) return;
  if (isOwnMessage(newMessage)) return;
  const before = oldMessage ? oldMessage.content : null;
  const after = newMessage.content;
  if (before !== null && before !== undefined && before === after) return;
  if ((before === null || before === undefined) && !after) return;
  const entry = buildEntry('edit', newMessage, { before: before || '', after: after || '' });
  if (oldMessage && oldMessage.partial) entry.partial = true;
  await recordEntry(newMessage.guild, entry, ctx);
}

function formatHistoryLine(entry) {
  const icon = entry.type === 'delete' ? '🗑️削除' : '✏️編集';
  const author = entry.authorId ? `<@${entry.authorId}>` : '不明な投稿者';
  const channel = entry.channelId ? `<#${entry.channelId}>` : '不明なチャンネル';
  const mainText =
    entry.type === 'delete'
      ? contentOrNote(entry, entry.content)
      : `前: ${contentOrNote(entry, entry.before)}\n後: ${contentOrNote(entry, entry.after)}`;
  const attachments =
    entry.attachments.length > 0
      ? `\n添付: ${entry.attachments.map((a) => `[${a.name}](${a.url})`).join(' ')}`
      : '';
  return truncate(
    `**${icon}** ${formatTime(entry.at)}｜${author}｜${channel}\n${mainText}${attachments}`,
    700,
  );
}

/**
 * /削除ログ設定 と /削除履歴 の処理。処理したら true。
 * ctx: { canManage(interaction), denyIfCannotManage(interaction) }
 */
async function handleMessageLogCommand(interaction, ctx) {
  if (!interaction.isChatInputCommand()) return false;
  const name = interaction.commandName;
  if (name !== '削除ログ設定' && name !== '削除履歴') return false;

  if (!interaction.guildId || !interaction.guild) {
    await interaction.reply({ ephemeral: true, content: 'このコマンドはサーバー内でのみ実行できます。' });
    return true;
  }
  // プライバシー配慮: 管理者（またはオーナー）のみ
  if (await ctx.denyIfCannotManage(interaction)) return true;

  if (name === '削除ログ設定') {
    const enabled = interaction.options.getBoolean('有効');
    const channel = interaction.options.getChannel('チャンネル');
    const resetChannel = interaction.options.getBoolean('記録先を管理ログに戻す');
    const clear = interaction.options.getBoolean('履歴クリア');
    const patch = {};
    if (enabled !== null) patch.messageLogEnabled = enabled;
    if (channel) patch.messageLogChannelId = channel.id;
    if (resetChannel) patch.messageLogChannelId = null;
    const settings = saveSettings(interaction.guildId, patch);
    if (clear) clearHistory(interaction.guildId);

    let permissionNote = '';
    const destinationId = settings.messageLogChannelId || settings.logChannelId;
    if (destinationId) {
      const destination = await interaction.guild.channels.fetch(destinationId).catch(() => null);
      const me = interaction.guild.members.me;
      if (destination && me && typeof destination.permissionsFor === 'function') {
        const perms = destination.permissionsFor(me);
        const missing = [
          ['閲覧', PermissionFlagsBits.ViewChannel],
          ['送信', PermissionFlagsBits.SendMessages],
          ['埋め込みリンク', PermissionFlagsBits.EmbedLinks],
        ]
          .filter(([, flag]) => perms && !perms.has(flag))
          .map(([label]) => label);
        if (missing.length > 0) {
          permissionNote =
            `\n⚠️ 記録先 <#${destinationId}> でBotに「${missing.join('・')}」権限がありません。` +
            'チャンネル権限でBotのロールに許可してください。';
        }
      } else if (!destination) {
        permissionNote = `\n⚠️ 記録先チャンネル（${destinationId}）が見つかりません。設定を確認してください。`;
      }
    }

    await interaction.reply({
      ephemeral: true,
      content:
        `削除・編集ログの設定です。\n` +
        `・有効: ${settings.messageLogEnabled === false ? 'OFF' : 'ON'}\n` +
        `・記録先: ${
          settings.messageLogChannelId
            ? `<#${settings.messageLogChannelId}>（専用チャンネル）`
            : settings.logChannelId
              ? `<#${settings.logChannelId}>（管理ログ）`
              : '未設定（/認証設定 のログチャンネル、またはこのコマンドのチャンネル指定が必要です）'
        }\n` +
        `・保存中の履歴: ${getHistory(interaction.guildId).length}件（直近${MAX_HISTORY}件まで、/削除履歴 で確認）` +
        (clear ? '\n・履歴をクリアしました。' : '') +
        permissionNote,
    });
    return true;
  }

  // /削除履歴
  const count = interaction.options.getInteger('件数') || 10;
  const kind = interaction.options.getString('種類') || 'all';
  const user = interaction.options.getUser('ユーザー');
  let entries = [...getHistory(interaction.guildId)].reverse(); // 新しい順
  if (kind !== 'all') entries = entries.filter((e) => e.type === kind);
  if (user) entries = entries.filter((e) => e.authorId === user.id);
  const shown = entries.slice(0, count);

  if (shown.length === 0) {
    await interaction.reply({
      ephemeral: true,
      content:
        '削除・編集の履歴はまだありません。\n' +
        '※ Bot起動前の削除や、Botが内容を取得できなかったメッセージは残りません。/削除ログ設定 でONになっているかも確認してください。',
    });
    return true;
  }

  // Embedの文字数上限に合わせて分割（最大10個まで）
  const chunks = [];
  let current = '';
  for (const entry of shown) {
    const line = formatHistoryLine(entry);
    if (current && current.length + line.length + 2 > 3800) {
      chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n\n${line}` : line;
    }
  }
  if (current) chunks.push(current);

  await interaction.reply({
    ephemeral: true,
    allowedMentions: { parse: [] },
    embeds: chunks.slice(0, 10).map((description, index) =>
      new EmbedBuilder()
        .setTitle(index === 0 ? `🗑️ 削除・編集履歴（直近${shown.length}件）` : '🗑️ 削除・編集履歴（続き）')
        .setColor(0x5865f2)
        .setDescription(description)
        .setFooter({ text: `保存は直近${MAX_HISTORY}件まで／管理者のみ閲覧可` })
        .setTimestamp(),
    ),
  });
  return true;
}

module.exports = {
  messageLogCommands,
  handleMessageLogCommand,
  handleMessageDelete,
  handleMessageDeleteBulk,
  handleMessageUpdate,
  // テスト用
  getHistory,
  clearHistory,
  buildEntry,
  MAX_HISTORY,
};
