'use strict';

/**
 * 便利機能コマンド集（認証・嵐対策・/計 とは独立）
 *   /ヘルプ /サーバー情報 /ユーザー情報 /お知らせ /投票 /抽選
 *   /リマインダー /レベル /ランク /ウェルカム設定
 * レベルとウェルカム設定はサーバーごとの設定（settings.js）に保存する。
 * リマインダーはメモリ内タイマーのため、Bot再起動で消える。
 */

const {
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
  ChannelType,
} = require('discord.js');
const { getSettings, saveSettings } = require('./settings');
const { accountCreatedAt } = require('./auth-code');
const { isStopped } = require('./maintenance');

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

/**
 * 便利機能コマンドの処理。処理したら true、関係なければ false。
 * ctx: { canManage(interaction), denyIfCannotManage(interaction) }
 */
async function handleFeatureCommand(interaction, ctx) {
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
    // 当選人数分だけ部分シャッフル（全員分を混ぜない）
    const winnerCount = Math.min(count, pool.length);
    for (let i = 0; i < winnerCount; i += 1) {
      const j = i + Math.floor(Math.random() * (pool.length - i));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const winners = pool.slice(0, winnerCount);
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
};
