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
const { ensureLogChannel, envSnippet } = require('./auto-setup');

const MAX_HISTORY = 50;
const MAX_STORED_CONTENT = 1000;
const MAX_ATTACHMENTS = 10;
const MAX_EMBEDS = 10;
const MAX_STICKERS = 10;
const MAX_REACTIONS = 20;
const MAX_COMPONENTS = 25;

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

function collectionValues(value) {
  if (!value) return [];
  if (typeof value.values === 'function') {
    try { return [...value.values()]; } catch { return []; }
  }
  return Array.isArray(value) ? value : [];
}

function httpsUrl(value) {
  const url = typeof value === 'string' ? value : null;
  return url && /^https:\/\//i.test(url) ? url : null;
}

function attachmentList(message) {
  return collectionValues(message && message.attachments)
    .slice(0, MAX_ATTACHMENTS)
    .map((a) => ({
      name: truncate(a.name || '添付ファイル', 100),
      url: httpsUrl(a.url || a.proxyURL),
      contentType: a.contentType || null,
      size: Number.isFinite(a.size) ? a.size : null,
      width: Number.isFinite(a.width) ? a.width : null,
      height: Number.isFinite(a.height) ? a.height : null,
      description: a.description ? truncate(a.description, 200) : null,
      spoiler: Boolean(a.spoiler),
      ephemeral: Boolean(a.ephemeral),
      duration: Number.isFinite(a.duration) ? a.duration : null,
    }))
    .filter((a) => a.url);
}

function embedList(message) {
  return collectionValues(message && message.embeds)
    .slice(0, MAX_EMBEDS)
    .map((embed) => {
      const e = embed && embed.data && typeof embed.data === 'object' ? { ...embed.data, ...embed } : (embed || {});
      const author = e.author || null;
      const footer = e.footer || null;
      const image = e.image || null;
      const thumbnail = e.thumbnail || null;
      const video = e.video || null;
      const provider = e.provider || null;
      return {
        title: e.title ? truncate(e.title, 256) : null,
        description: e.description ? truncate(e.description, 600) : null,
        url: httpsUrl(e.url),
        color: Number.isFinite(e.color) ? e.color : null,
        authorName: author && author.name ? truncate(author.name, 150) : null,
        authorUrl: author ? httpsUrl(author.url) : null,
        authorIconUrl: author ? httpsUrl(author.iconURL || author.icon_url) : null,
        footerText: footer && footer.text ? truncate(footer.text, 200) : null,
        footerIconUrl: footer ? httpsUrl(footer.iconURL || footer.icon_url) : null,
        imageUrl: image ? httpsUrl(image.url || image.proxyURL || image.proxy_url) : null,
        thumbnailUrl: thumbnail ? httpsUrl(thumbnail.url || thumbnail.proxyURL || thumbnail.proxy_url) : null,
        videoUrl: video ? httpsUrl(video.url || video.proxyURL || video.proxy_url) : null,
        providerName: provider && provider.name ? truncate(provider.name, 100) : null,
        timestamp: e.timestamp ? new Date(e.timestamp).toISOString() : null,
        fields: collectionValues(e.fields).slice(0, 10).map((f) => ({
          name: truncate(f.name || '項目', 150),
          value: truncate(f.value || '', 400),
          inline: Boolean(f.inline),
        })),
      };
    })
    .filter((e) => e.title || e.description || e.url || e.authorName || e.footerText
      || e.imageUrl || e.thumbnailUrl || e.videoUrl || e.fields.length > 0);
}

function stickerList(message) {
  return collectionValues(message && message.stickers)
    .slice(0, MAX_STICKERS)
    .map((s) => ({
      id: s.id ? String(s.id) : null,
      name: truncate(s.name || 'スタンプ', 100),
      description: s.description ? truncate(s.description, 200) : null,
      tags: s.tags ? truncate(s.tags, 100) : null,
      formatType: Number.isFinite(s.formatType) ? s.formatType : null,
      url: httpsUrl(s.url),
    }));
}

function reactionList(message) {
  return collectionValues(message && message.reactions && message.reactions.cache
    ? message.reactions.cache
    : message && message.reactions)
    .slice(0, MAX_REACTIONS)
    .map((r) => {
      const emoji = r.emoji || {};
      return {
        emojiId: emoji.id ? String(emoji.id) : null,
        emojiName: truncate(emoji.name || '絵文字', 80),
        animated: Boolean(emoji.animated),
        emojiUrl: httpsUrl(emoji.url),
        count: Number.isFinite(r.count) ? r.count : 0,
        burstCount: r.countDetails && Number.isFinite(r.countDetails.burst)
          ? r.countDetails.burst : null,
        me: Boolean(r.me),
      };
    })
    .filter((r) => r.count > 0);
}

function componentList(message) {
  const items = [];
  const visit = (component) => {
    if (!component || items.length >= MAX_COMPONENTS) return;
    const c = component.data && typeof component.data === 'object'
      ? { ...component.data, ...component } : component;
    const label = c.label || c.placeholder || null;
    const options = collectionValues(c.options).slice(0, 10)
      .map((o) => truncate(o.label || o.value || '', 80)).filter(Boolean);
    if (label || c.customId || c.custom_id || c.url || options.length > 0) {
      items.push({
        type: Number.isFinite(c.type) ? c.type : null,
        label: label ? truncate(label, 100) : null,
        customId: c.customId || c.custom_id ? truncate(c.customId || c.custom_id, 100) : null,
        url: httpsUrl(c.url),
        emojiName: c.emoji && c.emoji.name ? truncate(c.emoji.name, 80) : null,
        options,
      });
    }
    for (const child of collectionValues(c.components)) visit(child);
  };
  for (const row of collectionValues(message && message.components)) visit(row);
  return items;
}

function pollSummary(message) {
  const poll = message && message.poll;
  if (!poll) return null;
  const question = poll.question && (poll.question.text || poll.question);
  const answers = collectionValues(poll.answers).slice(0, 10).map((a) => ({
    text: truncate((a && (a.text || (a.pollMedia && a.pollMedia.text))) || '選択肢', 150),
    voteCount: Number.isFinite(a && a.voteCount) ? a.voteCount : null,
  }));
  if (!question && answers.length === 0) return null;
  return {
    question: question ? truncate(question, 300) : null,
    answers,
    allowMultiselect: Boolean(poll.allowMultiselect),
    expiresAt: poll.expiresAt ? new Date(poll.expiresAt).toISOString() : null,
  };
}

function snapshotList(message) {
  return collectionValues(message && message.messageSnapshots)
    .slice(0, 3)
    .map((snapshot) => {
      const s = snapshot && snapshot.message ? snapshot.message : snapshot;
      return {
        content: s && s.content ? truncate(s.content, 500) : '',
        attachments: attachmentList(s),
        embeds: embedList(s),
        stickers: stickerList(s),
      };
    })
    .filter((s) => s.content || s.attachments.length > 0 || s.embeds.length > 0 || s.stickers.length > 0);
}

/** 文字以外の内容（添付・Embed・スタンプ等）を表示用に取り出す。 */
function messageDetails(message) {
  const stickers = stickerList(message);
  const interaction = message && (message.interactionMetadata || message.interaction);
  return {
    attachments: attachmentList(message),
    embeds: embedList(message),
    stickers,
    stickerCount: stickers.length
      || (message && message.stickers && typeof message.stickers.size === 'number'
        ? message.stickers.size : 0),
    reactions: reactionList(message),
    components: componentList(message),
    poll: pollSummary(message),
    snapshots: snapshotList(message),
    system: Boolean(message && message.system),
    messageType: message && Number.isFinite(message.type) ? message.type : null,
    pinned: Boolean(message && message.pinned),
    interactionName: interaction && interaction.commandName
      ? truncate(interaction.commandName, 100) : null,
  };
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function detailParts(detail) {
  if (!detail || typeof detail !== 'object') return [];
  const parts = [];
  const attachments = asArray(detail.attachments);
  if (attachments.length > 0) {
    const names = attachments.map((a) => a && a.name).filter(Boolean).slice(0, 3).join('、');
    parts.push(`📎 添付ファイル${attachments.length}件${names ? `（${names}${attachments.length > 3 ? ' など' : ''}）` : ''}`);
  }
  const embeds = asArray(detail.embeds);
  if (embeds.length > 0) {
    const first = embeds[0] || {};
    const label = first.title || first.authorName || first.description || first.providerName;
    parts.push(`🖼️ 埋め込み${embeds.length}件${label ? `「${truncate(label, 80)}」` : ''}`);
  }
  const stickers = asArray(detail.stickers);
  const stickerCount = stickers.length || detail.stickerCount || 0;
  if (stickerCount > 0) {
    const names = stickers.map((s) => s && s.name).filter(Boolean).slice(0, 3).join('、');
    parts.push(`🏷️ スタンプ${stickerCount}件${names ? `「${names}」` : ''}`);
  }
  if (detail.poll && (detail.poll.question || asArray(detail.poll.answers).length > 0)) {
    parts.push(`📊 投票${detail.poll.question ? `「${truncate(detail.poll.question, 80)}」` : ''}`);
  }
  const snapshots = asArray(detail.snapshots);
  if (snapshots.length > 0) {
    const first = snapshots[0] || {};
    parts.push(`↪️ 転送メッセージ${first.content ? `「${truncate(first.content, 80)}」` : `${snapshots.length}件`}`);
  }
  const components = asArray(detail.components);
  if (components.length > 0) {
    const labels = components.map((c) => c && c.label).filter(Boolean).slice(0, 3).join('、');
    parts.push(`🔘 ボタン・メニュー${components.length}件${labels ? `（${labels}）` : ''}`);
  }
  const reactions = asArray(detail.reactions);
  if (reactions.length > 0) {
    const label = reactions.slice(0, 5)
      .map((r) => `${r.emojiName || '絵文字'}×${r.count || 0}`).join(' ');
    parts.push(`💬 リアクション ${label}`);
  }
  if (detail.interactionName) parts.push(`⌨️ /${detail.interactionName} の実行結果`);
  if (detail.system) parts.push('ℹ️ システムメッセージ');
  return parts;
}

/**
 * 表示用の本文。文字があればそのまま、なければ添付・Embed・スタンプ等の
 * 内容を言葉で表す（空欄や意味の分からない表記にしない）。
 */
function summarizeMessage(detail, text) {
  if (text) return truncate(text, 1024);
  const parts = detailParts(detail);
  if (parts.length > 0) return truncate(parts.join('\n'), 1024);
  if (detail && detail.partial) {
    return '（内容を取得できませんでした。Bot起動前・古いメッセージの可能性があります）';
  }
  return '🫧 文字・添付・埋め込み・スタンプのないメッセージです';
}

function isOwnMessage(message) {
  const selfId = message && message.client && message.client.user && message.client.user.id;
  return Boolean(selfId && message.author && message.author.id === selfId);
}

function buildEntry(type, message, extra = {}) {
  const author = message.author || null;
  const details = messageDetails(message);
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
    // 文字以外の内容も残す（添付のみ・Embedのみ・スタンプ等の表示用）
    ...details,
    beforeDetails: extra.beforeMessage ? messageDetails(extra.beforeMessage) : null,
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

function contentOrNote(entry, text, detail) {
  return summarizeMessage(detail || entry, text);
}

function formatBytes(size) {
  if (!Number.isFinite(size)) return null;
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`;
  return `${(size / (1024 * 1024)).toFixed(1)}MB`;
}

function attachmentDetailLines(attachments) {
  return asArray(attachments).map((a) => {
    const meta = [
      a.contentType || null,
      formatBytes(a.size),
      a.width && a.height ? `${a.width}×${a.height}` : null,
      a.spoiler ? 'ネタバレ表示' : null,
      a.description ? `説明: ${a.description}` : null,
    ].filter(Boolean).join(' / ');
    return `[${a.name || '添付ファイル'}](${a.url})${meta ? `（${meta}）` : ''}`;
  });
}

function embedDetailLines(embeds) {
  return asArray(embeds).map((e, index) => {
    const lines = [`**埋め込み${index + 1}**${e.title ? `: ${e.url ? `[${e.title}](${e.url})` : e.title}` : ''}`];
    if (e.authorName) lines.push(`投稿元: ${e.authorName}`);
    if (e.description) lines.push(truncate(e.description, 300));
    for (const field of asArray(e.fields).slice(0, 5)) {
      lines.push(`${field.name}: ${truncate(field.value, 200)}`);
    }
    if (e.imageUrl) lines.push(`画像: ${e.imageUrl}`);
    if (e.thumbnailUrl) lines.push(`サムネイル: ${e.thumbnailUrl}`);
    if (e.videoUrl) lines.push(`動画: ${e.videoUrl}`);
    if (e.footerText) lines.push(`フッター: ${e.footerText}`);
    return lines.join('\n');
  });
}

function otherDetailLines(entry) {
  const lines = [];
  const stickers = asArray(entry.stickers);
  if (stickers.length > 0) {
    lines.push(stickers.map((s) => (s.url ? `[🏷️ ${s.name}](${s.url})` : `🏷️ ${s.name}`)).join(' '));
  } else if (entry.stickerCount > 0) {
    lines.push(`🏷️ スタンプ${entry.stickerCount}件`);
  }
  if (entry.poll) {
    const answers = asArray(entry.poll.answers)
      .map((a) => `${a.text}${a.voteCount != null ? `（${a.voteCount}票）` : ''}`).join(' / ');
    lines.push(`📊 投票${entry.poll.question ? `「${entry.poll.question}」` : ''}${answers ? `\n選択肢: ${answers}` : ''}`);
  }
  for (const snapshot of asArray(entry.snapshots)) {
    const parts = detailParts(snapshot);
    lines.push(`↪️ 転送メッセージ${snapshot.content ? `: ${truncate(snapshot.content, 300)}` : ''}`
      + `${parts.length > 0 ? `\n${parts.join('\n')}` : ''}`);
  }
  const components = asArray(entry.components);
  if (components.length > 0) {
    lines.push(`🔘 ${components.map((c) => c.label || c.customId || 'ボタン・メニュー').join('、')}`);
  }
  const reactions = asArray(entry.reactions);
  if (reactions.length > 0) {
    lines.push(`💬 ${reactions.map((r) => `${r.emojiName}×${r.count}`).join(' ')}`);
  }
  return lines;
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
    fields.push({
      name: '編集前',
      value: contentOrNote(entry, entry.before, entry.beforeDetails || entry),
    });
    fields.push({ name: '編集後', value: contentOrNote(entry, entry.after) });
  }
  if (asArray(entry.attachments).length > 0) {
    fields.push({
      name: '📎 添付ファイル',
      value: truncate(attachmentDetailLines(entry.attachments).join('\n'), 1024),
    });
  }
  if (asArray(entry.embeds).length > 0) {
    fields.push({
      name: '🖼️ 埋め込み',
      value: truncate(embedDetailLines(entry.embeds).join('\n\n'), 1024),
    });
  }
  const otherLines = otherDetailLines(entry);
  if (otherLines.length > 0) {
    fields.push({
      name: 'その他の内容',
      value: truncate(otherLines.join('\n'), 1024),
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
      const channel = guild.channels.cache.get(settings.messageLogChannelId)
        || await guild.channels.fetch(settings.messageLogChannelId);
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
    // 専用記録先が消えた・送れない場合は、管理ログへ自動で戻して記録を止めない
    saveSettings(guild.id, { messageLogChannelId: null, messageLogChannelName: null });
    settings = getSettings(guild.id);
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

/** messageUpdate ハンドラ。文字・添付・スタンプ等が変わったときだけ記録（埋め込み展開などは除外）。 */
async function handleMessageUpdate(oldMessage, newMessage, ctx) {
  if (!newMessage || !newMessage.guild) return;
  if (isOwnMessage(newMessage)) return;
  const before = oldMessage ? oldMessage.content : null;
  const after = newMessage.content;
  const beforeDetails = oldMessage && !oldMessage.partial ? messageDetails(oldMessage) : null;
  const afterDetails = messageDetails(newMessage);
  const detailKey = (d) => JSON.stringify(d ? {
    attachments: asArray(d.attachments).map((a) => a.url),
    stickers: asArray(d.stickers).map((s) => s.id || s.name),
    components: asArray(d.components).map((c) => c.label || c.customId),
    poll: d.poll,
  } : null);
  const detailsChanged = Boolean(beforeDetails)
    && detailKey(beforeDetails) !== detailKey(afterDetails);
  if (before !== null && before !== undefined && before === after && !detailsChanged) return;
  if ((before === null || before === undefined) && !after && !detailsChanged) return;
  const entry = buildEntry('edit', newMessage, {
    before: before || '',
    after: after || '',
    beforeMessage: beforeDetails ? oldMessage : null,
  });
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
      : `前: ${contentOrNote(entry, entry.before, entry.beforeDetails || entry)}\n後: ${contentOrNote(entry, entry.after)}`;
  const detailLines = [
    ...attachmentDetailLines(entry.attachments),
    ...embedDetailLines(entry.embeds),
    ...otherDetailLines(entry),
  ];
  const details = detailLines.length > 0 ? `\n${detailLines.join('\n')}` : '';
  return truncate(
    `**${icon}** ${formatTime(entry.at)}｜${author}｜${channel}\n${mainText}${details}`,
    900,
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
    if (channel) {
      patch.messageLogChannelId = channel.id;
      patch.messageLogChannelName = channel.name;
    }
    if (resetChannel) {
      patch.messageLogChannelId = null;
      patch.messageLogChannelName = null;
    }
    if (Object.keys(patch).length) saveSettings(interaction.guildId, patch);
    if (clear) clearHistory(interaction.guildId);
    // 引数なしでもワンタップ: 記録先（管理ログ）を自動検出・自動作成して保存。
    // 専用記録先が消えていた場合も管理ログへ自動で戻る。
    await interaction.deferReply({ ephemeral: true });
    const ensured = await ensureLogChannel(interaction.guild).catch(() => null);
    const settings = getSettings(interaction.guildId);
    if (ctx.syncConfig) ctx.syncConfig(interaction.guild);

    let permissionNote = '';
    const destinationId = settings.messageLogChannelId || settings.logChannelId;
    if (destinationId) {
      const destination = interaction.guild.channels.cache.get(destinationId)
        || await interaction.guild.channels.fetch(destinationId).catch(() => null);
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

    await interaction.editReply({
      content:
        `削除・編集ログの設定です（以後は毎回の設定不要です。再デプロイしてもDiscord側バックアップから自動復旧します）。\n` +
        `・有効: ${settings.messageLogEnabled === false ? 'OFF' : 'ON'}\n` +
        `・記録先: ${
          settings.messageLogChannelId
            ? `<#${settings.messageLogChannelId}>（専用チャンネル）`
            : settings.logChannelId
              ? `<#${settings.logChannelId}>（管理ログ）`
              : '未設定（Botの「チャンネルの管理」権限を確認してください）'
        }\n` +
        `・保存中の履歴: ${getHistory(interaction.guildId).length}件（直近${MAX_HISTORY}件まで、/削除履歴 で確認）` +
        (clear ? '\n・履歴をクリアしました。' : '') +
        (ensured && ensured.action === 'created'
          ? `\n管理ログ <#${ensured.channel.id}> を自動作成して保存しました。` : '') +
        permissionNote +
        `\n\n📌 環境変数で固定する場合はRenderへ:\n\`\`\`\n${envSnippet(settings)}\n\`\`\``,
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
  // 管理ページのメッセージログ表示でも使う
  messageDetails,
  summarizeMessage,
  // テスト用
  getHistory,
  clearHistory,
  buildEntry,
  formatHistoryLine,
  MAX_HISTORY,
};
