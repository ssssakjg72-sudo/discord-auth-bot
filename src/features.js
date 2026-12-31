'use strict';

/**
 * 便利機能コマンド集（認証・嵐対策・/計 とは独立）
 *   /ヘルプ /サーバー情報 /ユーザー情報 /お知らせ /投票 /抽選
 *   /リアクション抽選 /リマインダー /レベル /ランク /ウェルカム設定
 * レベルとウェルカム設定はサーバーごとの設定（settings.js）に保存する。
 * リマインダーはメモリ内タイマーのため、Bot再起動で消える。
 */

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
const { accountCreatedAt } = require('./auth-code');
const { isStopped, maintenanceMessage } = require('./maintenance');

const VOTE_EMOJIS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣'];
const XP_COOLDOWN_MS = 30 * 1000;
const xpCooldowns = new Map(); // `${guildId}:${userId}` -> last xp time

const featureCommands = [
  new SlashCommandBuilder()
    .setName('ヘルプ')
    .setDescription('使えるコマンドの一覧を表示します'),
  new SlashCommandBuilder()
    .setName('サーバー情報')
    .setDescription('このサーバーのメンバー数・作成日などを表示します'),
  new SlashCommandBuilder()
    .setName('ユーザー情報')
    .setDescription('ユーザーの参加日・アカウント作成日などを表示します')
    .addUserOption((o) => o.setName('ユーザー').setDescription('調べるユーザー（省略で自分）').setRequired(false)),
  new SlashCommandBuilder()
    .setName('お知らせ')
    .setDescription('Embedのお知らせを投稿します（管理者のみ）')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) => o.setName('タイトル').setDescription('お知らせのタイトル').setRequired(true).setMaxLength(200))
    .addStringOption((o) => o.setName('内容').setDescription('お知らせの本文').setRequired(true).setMaxLength(2000))
    .addChannelOption((o) =>
      o.setName('チャンネル').setDescription('投稿先（省略でこのチャンネル）').addChannelTypes(ChannelType.GuildText).setRequired(false),
    )
    .addBooleanOption((o) => o.setName('全体メンション').setDescription('ONで @everyone を付けます').setRequired(false)),
  new SlashCommandBuilder()
    .setName('投票')
    .setDescription('リアクション投票を作成します')
    .addStringOption((o) => o.setName('質問').setDescription('投票の質問').setRequired(true).setMaxLength(300))
    .addStringOption((o) => o.setName('選択肢1').setDescription('選択肢1').setRequired(true).setMaxLength(100))
    .addStringOption((o) => o.setName('選択肢2').setDescription('選択肢2').setRequired(true).setMaxLength(100))
    .addStringOption((o) => o.setName('選択肢3').setDescription('選択肢3').setRequired(false).setMaxLength(100))
    .addStringOption((o) => o.setName('選択肢4').setDescription('選択肢4').setRequired(false).setMaxLength(100))
    .addStringOption((o) => o.setName('選択肢5').setDescription('選択肢5').setRequired(false).setMaxLength(100)),
  new SlashCommandBuilder()
    .setName('抽選')
    .setDescription('メンバーからランダムに当選者を抽選します（管理者のみ）')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addIntegerOption((o) =>
      o.setName('当選人数').setDescription('当選者の人数（既定1人）').setMinValue(1).setMaxValue(50).setRequired(false),
    )
    .addRoleOption((o) => o.setName('対象ロール').setDescription('このロールの保持者だけから抽選（省略で全員）').setRequired(false)),
  new SlashCommandBuilder()
    .setName('リアクション抽選')
    .setDescription('指定メッセージにリアクションした人から抽選します（管理者のみ）')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) =>
      o
        .setName('メッセージ')
        .setDescription('メッセージリンク、またはメッセージID（IDのときはこのチャンネル内を探します）')
        .setRequired(true)
        .setMaxLength(300),
    )
    .addStringOption((o) =>
      o
        .setName('絵文字')
        .setDescription('抽選対象のリアクション絵文字（例: 🎉）。省略時は1種類だけなら自動、複数なら候補を表示')
        .setRequired(false)
        .setMaxLength(100),
    )
    .addIntegerOption((o) =>
      o.setName('当選人数').setDescription('当選者の人数（既定1人）').setMinValue(1).setMaxValue(50).setRequired(false),
    )
    .addChannelOption((o) =>
      o
        .setName('チャンネル')
        .setDescription('メッセージID指定時の対象チャンネル（省略でこのチャンネル。リンク指定時は不要）')
        .addChannelTypes(
          ChannelType.GuildText,
          ChannelType.GuildAnnouncement,
          ChannelType.PublicThread,
          ChannelType.PrivateThread,
        )
        .setRequired(false),
    ),
  new SlashCommandBuilder()
    .setName('リマインダー')
    .setDescription('指定した分後にこのチャンネルでお知らせします')
    .addIntegerOption((o) =>
      o.setName('分後').setDescription('何分後にお知らせするか（1〜10080分＝7日）').setMinValue(1).setMaxValue(10080).setRequired(true),
    )
    .addStringOption((o) => o.setName('内容').setDescription('お知らせする内容').setRequired(true).setMaxLength(500)),
  new SlashCommandBuilder()
    .setName('レベル')
    .setDescription('メッセージ数で上がるレベルを表示します')
    .addUserOption((o) => o.setName('ユーザー').setDescription('調べるユーザー（省略で自分）').setRequired(false)),
  new SlashCommandBuilder()
    .setName('ランク')
    .setDescription('レベルとサーバー内順位を表示します')
    .addUserOption((o) => o.setName('ユーザー').setDescription('調べるユーザー（省略で自分）').setRequired(false)),
  new SlashCommandBuilder()
    .setName('ウェルカム設定')
    .setDescription('参加時ウェルカムメッセージを設定します（管理者のみ）')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addChannelOption((o) =>
      o.setName('チャンネル').setDescription('ウェルカムを送るチャンネル').addChannelTypes(ChannelType.GuildText).setRequired(false),
    )
    .addStringOption((o) =>
      o
        .setName('メッセージ')
        .setDescription('文面。{user}=参加者 {server}=サーバー名 {count}=メンバー数')
        .setRequired(false)
        .setMaxLength(1000),
    )
    .addBooleanOption((o) => o.setName('有効').setDescription('ウェルカムのON/OFF').setRequired(false)),
].map((c) => c.toJSON());

function levelFromXp(xp) {
  return Math.floor(Math.sqrt(Math.max(0, xp) / 100)) + 1;
}
function xpForLevel(level) {
  return (level - 1) * (level - 1) * 100;
}

function getLevelEntry(settings, userId) {
  const levels = settings.levels && typeof settings.levels === 'object' ? settings.levels : {};
  return levels[userId] || { xp: 0, messages: 0 };
}

/** メッセージでXPを貯める（30秒クールダウン、Bot除外）。レベルアップしたら通知。 */
async function handleMessageForLevel(message) {
  if (!message.guild || message.author.bot) return;
  const key = `${message.guild.id}:${message.author.id}`;
  const now = Date.now();
  if (now - (xpCooldowns.get(key) || 0) < XP_COOLDOWN_MS) return;
  xpCooldowns.set(key, now);
  if (xpCooldowns.size > 5000) {
    for (const [k, at] of xpCooldowns) {
      if (now - at >= XP_COOLDOWN_MS) xpCooldowns.delete(k);
    }
  }

  const settings = getSettings(message.guild.id);
  const levels = { ...(settings.levels || {}) };
  const entry = { ...(levels[message.author.id] || { xp: 0, messages: 0 }) };
  const before = levelFromXp(entry.xp);
  entry.xp += 10 + Math.floor(Math.random() * 11); // 10〜20 XP
  entry.messages += 1;
  levels[message.author.id] = entry;
  saveSettings(message.guild.id, { levels });

  const after = levelFromXp(entry.xp);
  if (after > before) {
    await message.channel
      .send(`🎉 <@${message.author.id}> がレベル **${after}** になりました！`)
      .catch(() => null);
  }
}

/** 参加時ウェルカムメッセージ。 */
async function handleMemberAddWelcome(member) {
  const settings = getSettings(member.guild.id);
  if (!settings.welcomeEnabled || !settings.welcomeChannelId) return;
  const channel = member.guild.channels.cache.get(settings.welcomeChannelId)
    || await member.guild.channels.fetch(settings.welcomeChannelId).catch(() => null);
  if (!channel || !channel.isTextBased()) return;
  const template =
    settings.welcomeMessage || 'ようこそ {user} さん！ **{server}** へ 🎉（メンバー {count} 人目）';
  const text = template
    .replaceAll('{user}', `<@${member.user.id}>`)
    .replaceAll('{server}', member.guild.name)
    .replaceAll('{count}', String(member.guild.memberCount));
  await channel.send({
    embeds: [
      new EmbedBuilder()
        .setTitle('👋 ウェルカム！')
        .setDescription(text)
        .setThumbnail(member.user.displayAvatarURL())
        .setColor(0x57f287)
        .setTimestamp(),
    ],
  });
}

function formatDate(date) {
  return date ? date.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) : '不明';
}

/** /抽選 と /リアクション抽選 で共通の抽選（当選人数分だけ部分シャッフル）。 */
function drawWinners(pool, count, random = Math.random) {
  const shuffled = [...pool];
  const winnerCount = Math.min(Math.max(0, count || 0), shuffled.length);
  for (let i = 0; i < winnerCount; i += 1) {
    const j = i + Math.floor(random() * (shuffled.length - i));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, winnerCount);
}

/**
 * メッセージ指定を解析する。
 * 対応: メッセージリンク / メッセージID / チャンネルID-メッセージID
 * IDだけのときは指定チャンネル（なければ実行チャンネル）内を探す。
 */
function parseMessageReference(input, { guildId, defaultChannelId, specifiedChannelId } = {}) {
  const text = String(input || '').trim().replace(/^<|>$/g, '');
  const link = text.match(
    /^(?:https?:\/\/)?(?:canary\.|ptb\.)?discord(?:app)?\.com\/channels\/(@me|\d{17,20})\/(\d{17,20})\/(\d{17,20})(?:[/?#].*)?$/i,
  );
  if (link) {
    if (link[1] === '@me') {
      return { error: 'DMのメッセージからは抽選できません。このサーバーのメッセージリンクを指定してください。' };
    }
    if (guildId && link[1] !== guildId) {
      return { error: '別のサーバーのメッセージです。このサーバーのメッセージリンクを指定してください。' };
    }
    return { channelId: link[2], messageId: link[3] };
  }
  const pair = text.match(/^(\d{17,20})[-/](\d{17,20})$/);
  if (pair) return { channelId: pair[1], messageId: pair[2] };
  if (/^\d{17,20}$/.test(text)) {
    const channelId = specifiedChannelId || defaultChannelId;
    if (!channelId) return { error: 'チャンネルを特定できません。メッセージリンクで指定してください。' };
    return { channelId, messageId: text };
  }
  return {
    error:
      'メッセージの指定が分かりませんでした。メッセージを右クリック（スマホは長押し）→「メッセージリンクをコピー」で貼るか、メッセージIDを入れてください。',
  };
}

/**
 * 絵文字入力を解析する。
 * 対応: 🎉 / 1️⃣ / <:名前:ID> / <a:名前:ID> / 名前:ID / カスタム絵文字名
 * 戻り値: { kind: 'unicode'|'custom', name, id?, api } api はDiscord API用の識別子。
 */
function parseEmojiInput(input) {
  const text = String(input || '').trim();
  if (!text) return null;
  const custom = text.match(/^<a?:([^:\s>]{1,64}):(\d{17,20})>$/) || text.match(/^([^:\s]{1,64}):(\d{17,20})$/);
  if (custom) {
    return { kind: 'custom', name: custom[1], id: custom[2], api: `${custom[1]}:${custom[2]}` };
  }
  if (/^:[^:\s]+:$/.test(text)) {
    return { error: '`:名前:` 形式では指定できません。実際の絵文字（例: 🎉）かカスタム絵文字そのものを貼ってください。' };
  }
  // 「🎉」単体、または先頭に絵文字がある入力は先頭の1文字（結合絵文字含む）を使う
  let first = text.split(/\s+/)[0];
  try {
    const segment = new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(first);
    first = [...segment][0]?.segment || first;
  } catch {
    // Segmenterが無い環境ではそのまま使う
  }
  if (/^[0-9#*]$/.test(first)) {
    // キーキャップ絵文字（1️⃣ 等）の土台だけの入力。照合時に実物へ寄せる
    return { kind: 'unicode', name: first, api: first };
  }
  if (/^[\p{L}\p{N}_-]{1,64}$/u.test(first) && !/\p{Extended_Pictographic}/u.test(first)) {
    // カスタム絵文字の名前だけの指定（メッセージのリアクション一覧と照合する）
    return { kind: 'custom', name: first, id: null, api: null };
  }
  return { kind: 'unicode', name: first, api: first };
}

function emojiDisplay(emoji) {
  if (!emoji) return '';
  if (emoji.id) return `<${emoji.animated ? 'a' : ''}:${emoji.name}:${emoji.id}>`;
  return emoji.name || '';
}

/** メッセージに付いているリアクション一覧から、指定絵文字に一致するものを探す。 */
function matchReaction(reactions, parsed) {
  const list = Array.isArray(reactions) ? reactions : [];
  if (!parsed) return null;
  if (parsed.id) {
    return list.find((r) => r.emoji && r.emoji.id === parsed.id) || null;
  }
  if (parsed.kind === 'custom') {
    const byName = list.filter((r) => r.emoji && r.emoji.id && r.emoji.name === parsed.name);
    return byName.length === 1 ? byName[0] : null;
  }
  const stripVs = (s) => String(s || '').replace(/[\uFE0F\u20E3]/g, '');
  return (
    list.find((r) => r.emoji && !r.emoji.id && r.emoji.name === parsed.name)
    || list.find((r) => r.emoji && !r.emoji.id && stripVs(r.emoji.name) === stripVs(parsed.name))
    || null
  );
}

const REACTION_LOTTERY_MAX_REACTORS = 10000;

/**
 * リアクションした人を全員取得する（100人ずつページング、重複・Bot除外）。
 * ReactionManagerのキャッシュは無効化しているため、REST APIで直接取る。
 */
async function fetchReactors(client, channelId, messageId, emojiApi) {
  const byId = new Map();
  let after = null;
  let rawCount = 0;
  let truncated = false;
  for (;;) {
    const query = new URLSearchParams({ limit: '100' });
    if (after) query.set('after', after);
    const batch = await client.rest.get(
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emojiApi)}`,
      { query },
    );
    const users = Array.isArray(batch) ? batch : [];
    rawCount += users.length;
    for (const user of users) {
      if (!user || !user.id || user.bot) continue; // Bot自身・他のBotは除外
      if (!byId.has(user.id)) byId.set(user.id, user);
    }
    if (users.length < 100) break;
    after = users[users.length - 1].id;
    if (rawCount >= REACTION_LOTTERY_MAX_REACTORS) {
      truncated = true;
      break;
    }
  }
  return { pool: [...byId.values()], rawCount, truncated };
}

function reactionLotteryButton(channelId, messageId, emojiApi, count) {
  const customId = `reaction-lottery:${channelId}:${messageId}:${count}:${encodeURIComponent(emojiApi)}`;
  if (customId.length > 100) return null;
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(customId)
      .setLabel('🔁 再抽選')
      .setStyle(ButtonStyle.Secondary),
  );
}

/**
 * リアクション抽選の本体。成功時は送信ペイロード、失敗時は { error } を返す。
 * interaction はコマンド／ボタンどちらでもよい（guild・client・user・member を使う）。
 */
async function runReactionLottery(interaction, { channelId, messageId, emojiInput, count }) {
  const guild = interaction.guild;
  const channel = guild.channels.cache.get(channelId)
    || await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || channel.guildId !== guild.id || !channel.isTextBased()) {
    return { error: 'そのチャンネルが見つかりませんでした。メッセージリンクが正しいか確認してください。' };
  }
  const botMember = (guild.members && guild.members.me) || interaction.client.user;
  const botPerms = channel.permissionsFor(botMember);
  if (!botPerms || !botPerms.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
    return {
      error:
        `Botに <#${channel.id}> の「チャンネルを見る」「メッセージ履歴を読む」権限がありません。`
        + 'チャンネル設定でBotのロールにこの2つを許可してください。',
    };
  }
  // 実行者が見られないチャンネルのリアクション一覧を漏らさない
  // （管理者権限がある場合はDiscord上も全チャンネル閲覧可なので通す）
  const isAdmin = interaction.memberPermissions
    && interaction.memberPermissions.has(PermissionFlagsBits.Administrator);
  if (!isAdmin && interaction.member) {
    const memberPerms = channel.permissionsFor(interaction.member);
    if (!memberPerms || !memberPerms.has(PermissionFlagsBits.ViewChannel)) {
      return { error: 'そのチャンネルを見る権限がないため、抽選できません。' };
    }
  }

  let messageData;
  try {
    messageData = await interaction.client.rest.get(`/channels/${channelId}/messages/${messageId}`);
  } catch (err) {
    if (err && (err.status === 404 || err.code === 10008)) {
      return { error: 'そのメッセージが見つかりませんでした。削除されていないか、リンク／IDが正しいか確認してください。' };
    }
    if (err && (err.status === 403 || err.code === 50001 || err.code === 50013)) {
      return { error: 'Botにそのメッセージを見る権限がありません。チャンネルの権限設定を確認してください。' };
    }
    throw err;
  }

  const reactions = Array.isArray(messageData.reactions) ? messageData.reactions : [];
  const availableText = reactions.length
    ? reactions.map((r) => `${emojiDisplay(r.emoji)}×${r.count}`).join(' ')
    : '（リアクションなし）';
  const parsed = emojiInput ? parseEmojiInput(emojiInput) : null;
  if (parsed && parsed.error) return { error: parsed.error };

  let target = null;
  if (parsed) {
    target = matchReaction(reactions, parsed);
    if (!target) {
      // 一覧に無くても、名前:ID 指定ならそのまま試す（キャッシュ遅れ対策）
      if (parsed.api && parsed.id) {
        target = { emoji: { id: parsed.id, name: parsed.name, animated: false }, count: 0 };
      } else {
        return {
          error:
            `そのメッセージに ${emojiInput} のリアクションがありません。\n`
            + `付いているリアクション: ${availableText}\n`
            + '絵文字オプションにその絵文字を指定して、もう一度実行してください。',
        };
      }
    }
  } else if (reactions.length === 1) {
    target = reactions[0];
  } else if (reactions.length === 0) {
    return { error: 'そのメッセージにはまだリアクションがありません。先にリアクションしてもらってください。' };
  } else {
    return {
      error:
        `リアクションが複数付いています: ${availableText}\n`
        + '絵文字オプションで、抽選対象の絵文字を指定してください（例: 絵文字:🎉）。',
    };
  }

  const emoji = target.emoji;
  const emojiApi = emoji.id ? `${emoji.name}:${emoji.id}` : emoji.name;
  const { pool, truncated } = await fetchReactors(interaction.client, channelId, messageId, emojiApi);
  if (pool.length === 0) {
    return {
      error:
        `${emojiDisplay(emoji)} を押した人の中に抽選対象がいませんでした（Botは除外されます）。`,
    };
  }

  const winners = drawWinners(pool, count);
  const messageUrl = `https://discord.com/channels/${guild.id}/${channelId}/${messageId}`;
  const notes = [];
  if (winners.length < count) notes.push(`※ 対象が${pool.length}人のため、当選は${winners.length}人です。`);
  if (truncated) notes.push(`※ リアクションが多いため、先頭${REACTION_LOTTERY_MAX_REACTORS}人までを対象にしました。`);
  const button = reactionLotteryButton(channelId, messageId, emojiApi, count);
  return {
    payload: {
      content: `🎉 当選: ${winners.map((u) => `<@${u.id}>`).join(' ')}`,
      allowedMentions: { users: winners.map((u) => u.id) },
      embeds: [
        new EmbedBuilder()
          .setTitle('🎉 リアクション抽選結果')
          .setDescription(
            `対象: [このメッセージ](${messageUrl}) に ${emojiDisplay(emoji)} を押した人（${pool.length}人／Bot・重複除外）\n\n`
            + winners.map((u, i) => `${i + 1}. <@${u.id}>`).join('\n')
            + (notes.length ? `\n\n${notes.join('\n')}` : ''),
          )
          .setColor(0x57f287)
          .setFooter({ text: `抽選実行: ${interaction.user.tag}｜再抽選は下のボタン（管理者のみ）` })
          .setTimestamp(),
      ],
      components: button ? [button] : [],
    },
  };
}

/**
 * 便利機能コマンドの処理。処理したら true、関係なければ false。
 * ctx: { canManage(interaction), denyIfCannotManage(interaction), isOwnerId?(userId) }
 */
async function handleFeatureCommand(interaction, ctx) {
  // リアクション抽選の「再抽選」ボタン（管理者のみ、最新リアクションで抽選し直す）
  if (interaction.isButton && interaction.isButton()
    && typeof interaction.customId === 'string'
    && interaction.customId.startsWith('reaction-lottery:')) {
    if (!interaction.guild) {
      await interaction.reply({ ephemeral: true, content: 'サーバー内でのみ実行できます。' });
      return true;
    }
    if (!ctx.canManage(interaction)) {
      await interaction.reply({ ephemeral: true, content: '再抽選は管理者またはBotオーナーだけが実行できます。' });
      return true;
    }
    const isOwner = ctx.isOwnerId && ctx.isOwnerId(interaction.user.id);
    if (isStopped('features') && !isOwner) {
      await interaction.reply({ ephemeral: true, content: maintenanceMessage() });
      return true;
    }
    const parts = interaction.customId.split(':');
    const channelId = parts[1];
    const messageId = parts[2];
    const count = Math.min(50, Math.max(1, parseInt(parts[3], 10) || 1));
    const emojiApi = decodeURIComponent(parts.slice(4).join(':'));
    await interaction.deferUpdate();
    const result = await runReactionLottery(interaction, {
      channelId,
      messageId,
      emojiInput: emojiApi,
      count,
    });
    if (result.error) {
      await interaction.followUp({ ephemeral: true, content: result.error });
    } else {
      await interaction.followUp(result.payload);
    }
    return true;
  }

  if (!interaction.isChatInputCommand()) return false;
  const name = interaction.commandName;

  if (name === 'ヘルプ') {
    await interaction.reply({
      ephemeral: true,
      embeds: [
        new EmbedBuilder()
          .setTitle('🤖 コマンド一覧')
          .setColor(0x5865f2)
          .setDescription(
            [
              '**みんな用**',
              '`/ヘルプ` この一覧',
              '`/サーバー情報` メンバー数・作成日など',
              '`/ユーザー情報` 参加日・アカウント作成日',
              '`/投票` リアクション投票を作る',
              '`/リマインダー` 指定分後にお知らせ',
              '`/レベル` `/ランク` メッセージ数レベルと順位',
              '',
              '**管理者用**',
              '`/認証設定` `/認証パネル` Web認証の設定・パネル投稿',
              '`/嵐対策設定` 嵐（レイド）対策の設定',
              '`/お知らせ` Embedお知らせを投稿',
              '`/抽選` メンバーからランダム抽選',
              '`/リアクション抽選` メッセージにリアクションした人から抽選（リンク／ID＋絵文字＋当選人数）',
              '`/プレゼント作成` 配布内容・締切・参加方法（ボタン／リアクション）で抽選を作成、締切に自動発表',
              '`/プレゼント管理` プレゼント抽選の一覧・参加者・締切・再抽選・キャンセル',
              '`/ウェルカム設定` 参加時メッセージの設定',
              '`/削除ログ設定` 削除・編集メッセージ記録の設定',
              '`/削除履歴` 直近の削除・編集履歴を見る',
              '',
              '**オーナー専用**',
              '`/計` データを追加して稼働（一覧・合計表示）',
              '`/オーナー確認` オーナー判定・設定確認',
              '`/メンテナンス` 機能カテゴリごとの一時停止（管理ページでも可）',
            ].join('\n'),
          )
          .setTimestamp(),
      ],
    });
    return true;
  }

  if (name === 'サーバー情報') {
    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ ephemeral: true, content: 'サーバー内でのみ実行できます。' });
      return true;
    }
    const owner = await guild.fetchOwner().catch(() => null);
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setTitle(`🏠 ${guild.name}`)
          .setThumbnail(guild.iconURL())
          .setColor(0x5865f2)
          .addFields(
            { name: 'メンバー数', value: `${guild.memberCount}人`, inline: true },
            { name: '作成日', value: formatDate(guild.createdAt), inline: true },
            { name: 'オーナー', value: owner ? `<@${owner.user.id}>` : '不明', inline: true },
            { name: 'チャンネル数', value: `${guild.channels.cache.size}`, inline: true },
            { name: 'ロール数', value: `${guild.roles.cache.size}`, inline: true },
            { name: 'サーバーID', value: guild.id, inline: true },
          )
          .setTimestamp(),
      ],
    });
    return true;
  }

  if (name === 'ユーザー情報') {
    const user = interaction.options.getUser('ユーザー') || interaction.user;
    const member = interaction.guild
      ? await interaction.guild.members.fetch(user.id).catch(() => null)
      : null;
    const fields = [
      { name: 'アカウント作成日', value: formatDate(accountCreatedAt(user.id)), inline: true },
      { name: 'ユーザーID', value: user.id, inline: true },
    ];
    if (member) {
      fields.push({ name: 'サーバー参加日', value: formatDate(member.joinedAt), inline: true });
      const roles = member.roles.cache
        .filter((r) => r.id !== interaction.guild.id)
        .map((r) => `<@&${r.id}>`)
        .slice(0, 20);
      fields.push({ name: 'ロール', value: roles.length ? roles.join(' ') : 'なし' });
    }
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setTitle(`👤 ${user.tag}`)
          .setThumbnail(user.displayAvatarURL())
          .setColor(0x5865f2)
          .addFields(fields)
          .setTimestamp(),
      ],
    });
    return true;
  }

  if (name === 'お知らせ') {
    if (await ctx.denyIfCannotManage(interaction)) return true;
    const title = interaction.options.getString('タイトル');
    const content = interaction.options.getString('内容');
    const channel = interaction.options.getChannel('チャンネル') || interaction.channel;
    const mentionAll = interaction.options.getBoolean('全体メンション');
    await channel.send({
      content: mentionAll ? '@everyone' : undefined,
      allowedMentions: mentionAll ? { parse: ['everyone'] } : { parse: [] },
      embeds: [
        new EmbedBuilder()
          .setTitle(`📢 ${title}`)
          .setDescription(content)
          .setColor(0xfee75c)
          .setFooter({ text: `投稿: ${interaction.user.tag}` })
          .setTimestamp(),
      ],
    });
    await interaction.reply({ ephemeral: true, content: `<#${channel.id}> にお知らせを投稿しました。` });
    return true;
  }

  if (name === '投票') {
    const question = interaction.options.getString('質問');
    const choices = [1, 2, 3, 4, 5]
      .map((i) => interaction.options.getString(`選択肢${i}`))
      .filter(Boolean);
    const message = await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setTitle(`🗳️ ${question}`)
          .setDescription(choices.map((c, i) => `${VOTE_EMOJIS[i]} ${c}`).join('\n'))
          .setColor(0x5865f2)
          .setFooter({ text: `投票作成: ${interaction.user.tag}｜リアクションで投票してください` })
          .setTimestamp(),
      ],
      fetchReply: true,
    });
    for (let i = 0; i < choices.length; i += 1) {
      await message.react(VOTE_EMOJIS[i]).catch(() => null);
    }
    return true;
  }

  if (name === '抽選') {
    if (await ctx.denyIfCannotManage(interaction)) return true;
    const count = interaction.options.getInteger('当選人数') || 1;
    const role = interaction.options.getRole('対象ロール');
    await interaction.deferReply();
    // 全メンバーがキャッシュ済みならAPI呼び出しを省く
    const members = interaction.guild.members.cache.size >= (interaction.guild.memberCount || 0)
      ? interaction.guild.members.cache
      : await interaction.guild.members.fetch();
    let pool = [...members.values()].filter((m) => !m.user.bot);
    if (role) pool = pool.filter((m) => m.roles.cache.has(role.id));
    if (pool.length === 0) {
      await interaction.editReply('抽選対象のメンバーがいません。');
      return true;
    }
    const winners = drawWinners(pool, count);
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setTitle('🎉 抽選結果')
          .setDescription(
            `対象: ${role ? `<@&${role.id}>` : '全メンバー'}（${pool.length}人）\n\n` +
              winners.map((m, i) => `${i + 1}. <@${m.user.id}>`).join('\n'),
          )
          .setColor(0x57f287)
          .setTimestamp(),
      ],
    });
    return true;
  }

  if (name === 'リアクション抽選') {
    if (await ctx.denyIfCannotManage(interaction)) return true;
    if (!interaction.guild) {
      await interaction.reply({ ephemeral: true, content: 'サーバー内でのみ実行できます。' });
      return true;
    }
    const specifiedChannel = interaction.options.getChannel('チャンネル');
    const reference = parseMessageReference(interaction.options.getString('メッセージ'), {
      guildId: interaction.guild.id,
      defaultChannelId: interaction.channelId,
      specifiedChannelId: specifiedChannel ? specifiedChannel.id : null,
    });
    if (reference.error) {
      await interaction.reply({ ephemeral: true, content: reference.error });
      return true;
    }
    const count = interaction.options.getInteger('当選人数') || 1;
    const emojiInput = interaction.options.getString('絵文字');
    await interaction.deferReply();
    const result = await runReactionLottery(interaction, {
      channelId: reference.channelId,
      messageId: reference.messageId,
      emojiInput,
      count,
    });
    if (result.error) {
      await interaction.editReply({ content: result.error, embeds: [], components: [] });
    } else {
      await interaction.editReply(result.payload);
    }
    return true;
  }

  if (name === 'リマインダー') {
    const minutes = interaction.options.getInteger('分後');
    const content = interaction.options.getString('内容');
    const channel = interaction.channel;
    const userId = interaction.user.id;
    const fire = async () => {
      // 便利コマンド停止中は通知を1分ずつ延期する（消さない）
      if (isStopped('features')) { setTimeout(fire, 60 * 1000); return; }
      const text = `⏰ <@${userId}> リマインダー: ${content}`;
      const sent = channel ? await channel.send(text).catch(() => null) : null;
      if (!sent) {
        const user = await interaction.client.users.fetch(userId).catch(() => null);
        if (user) await user.send(text).catch(() => null);
      }
    };
    setTimeout(fire, minutes * 60 * 1000);
    await interaction.reply({
      ephemeral: true,
      content: `⏰ ${minutes}分後にこのチャンネルでお知らせします: ${content}\n※ Botが再起動すると消えます。`,
    });
    return true;
  }

  if (name === 'レベル' || name === 'ランク') {
    if (!interaction.guild) {
      await interaction.reply({ ephemeral: true, content: 'サーバー内でのみ実行できます。' });
      return true;
    }
    const user = interaction.options.getUser('ユーザー') || interaction.user;
    const settings = getSettings(interaction.guild.id);
    const entry = getLevelEntry(settings, user.id);
    const level = levelFromXp(entry.xp);
    const nextXp = xpForLevel(level + 1);
    const ranking = Object.entries(settings.levels || {})
      .sort((a, b) => (b[1].xp || 0) - (a[1].xp || 0))
      .map(([id]) => id);
    const rank = ranking.indexOf(user.id);
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setTitle(`⭐ ${user.tag} のレベル`)
          .setThumbnail(user.displayAvatarURL())
          .setColor(0xfee75c)
          .addFields(
            { name: 'レベル', value: `${level}`, inline: true },
            { name: '順位', value: rank >= 0 ? `${rank + 1}位 / ${ranking.length}人` : '未集計', inline: true },
            { name: 'XP', value: `${entry.xp}（次のレベルまで ${Math.max(0, nextXp - entry.xp)}）`, inline: true },
            { name: '集計メッセージ数', value: `${entry.messages}通`, inline: true },
          )
          .setFooter({ text: 'メッセージを送るとXPが貯まります（30秒に1回まで）' })
          .setTimestamp(),
      ],
    });
    return true;
  }

  if (name === 'ウェルカム設定') {
    if (await ctx.denyIfCannotManage(interaction)) return true;
    const channel = interaction.options.getChannel('チャンネル');
    const message = interaction.options.getString('メッセージ');
    const enabled = interaction.options.getBoolean('有効');
    const patch = {};
    if (channel) patch.welcomeChannelId = channel.id;
    if (message) patch.welcomeMessage = message;
    if (enabled !== null) patch.welcomeEnabled = enabled;
    // チャンネルを指定したら、明示的にOFFでない限り有効化する
    if (channel && enabled === null) patch.welcomeEnabled = true;
    const settings = saveSettings(interaction.guildId, patch);
    await interaction.reply({
      ephemeral: true,
      content:
        `ウェルカム設定です。\n` +
        `・有効: ${settings.welcomeEnabled ? 'ON' : 'OFF'}\n` +
        `・チャンネル: ${settings.welcomeChannelId ? `<#${settings.welcomeChannelId}>` : '未設定'}\n` +
        `・メッセージ: ${settings.welcomeMessage || 'ようこそ {user} さん！ **{server}** へ 🎉（メンバー {count} 人目）'}\n` +
        '※ {user}=参加者 {server}=サーバー名 {count}=メンバー数',
    });
    return true;
  }

  return false;
}

module.exports = {
  featureCommands,
  handleFeatureCommand,
  handleMessageForLevel,
  handleMemberAddWelcome,
  levelFromXp,
  // テスト・再利用用
  drawWinners,
  parseMessageReference,
  parseEmojiInput,
  emojiDisplay,
  matchReaction,
  fetchReactors,
  runReactionLottery,
};
