'use strict';

/**
 * Discord Web認証ロール付与Bot
 *
 * 流れ:
 *   1. 管理者が /認証設定 でロール・ログチャンネル・しきい値を設定
 *   2. 管理者が /認証パネル で認証ボタン付きEmbedを投稿
 *   3. メンバーが「Web認証ページを開く」→ Discord公式OAuthで本人確認 → 認証コード取得
 *   4. メンバーが「認証コードを入力」→ コード照合 → ロール付与
 *
 * サブ垢対策:
 *   - アカウント作成日がしきい値（既定7日）未満は拒否
 *   - 認証コードは本人ID入り署名付き・有効期限10分・他人のコードは使えない
 *   - すでにロールを持っている人への再付与はしない
 *   - 認証の成否を管理用ログチャンネルへ送信
 *
 * 嵐（レイド）対策（src/raid.js）:
 *   - 参加ラッシュ検知で嵐モード発動 → 認証（自動承認）を一時停止、認証レベル引き上げ、自動解除
 *   - 新規アカウント参加のログ＋任意で自動キック
 *   - 連投・メンション連打の削除＋タイムアウト
 *
 * 参加リクエスト（メンバーシップスクリーニング）について:
 *   DiscordのBot APIではスクリーニングの承認・却下はできない。
 *   そのため「参加は即時（スクリーニング無効）→ Web認証が通った人に自動でロール付与」
 *   という構成が実質の自動承認になる。嵐モード中はこの自動承認も止まる。
 */

const {
  Client,
  GatewayIntentBits,
  PermissionFlagsBits,
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  REST,
  Routes,
} = require('discord.js');
const { verifyCode, accountAgeDays, accountCreatedAt } = require('./src/auth-code');
const { getSettings, saveSettings } = require('./src/settings');
const { startHttpServer } = require('./src/http-server');
const { createRaidProtection, isRaidActive, raidRemainingMinutes } = require('./src/raid');

const { BOT_TOKEN, CLIENT_ID, GUILD_ID, AUTH_SECRET } = process.env;
if (!BOT_TOKEN || !CLIENT_ID || !AUTH_SECRET) {
  console.error('環境変数 BOT_TOKEN / CLIENT_ID / AUTH_SECRET を設定してください（README参照）');
  process.exit(1);
}

// 使用済みコード（nonce）の再利用防止。プロセス再起動で消えるが、有効期限10分のため実害は小さい。
const usedNonces = new Set();

const commands = [
  new SlashCommandBuilder()
    .setName('認証設定')
    .setDescription('認証ロール・ログチャンネル・サブ垢対策のしきい値を設定します（管理者のみ）')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addRoleOption((o) => o.setName('ロール').setDescription('認証後に付与するロール').setRequired(true))
    .addChannelOption((o) => o.setName('ログチャンネル').setDescription('認証ログを送る管理用チャンネル').setRequired(false))
    .addIntegerOption((o) =>
      o.setName('作成日しきい値').setDescription('アカウント作成から何日以上で認証OKにするか（既定7日）').setMinValue(0).setMaxValue(365).setRequired(false),
    ),
  new SlashCommandBuilder()
    .setName('認証パネル')
    .setDescription('認証ボタン付きパネルをこのチャンネルに投稿します（管理者のみ）')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder()
    .setName('嵐対策設定')
    .setDescription('嵐（レイド）対策の設定を変更・確認します（管理者のみ）')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addBooleanOption((o) => o.setName('有効').setDescription('嵐対策全体のON/OFF').setRequired(false))
    .addIntegerOption((o) =>
      o.setName('参加人数しきい値').setDescription('時間窓内に何人参加したら嵐モードにするか（既定10人）').setMinValue(2).setMaxValue(500).setRequired(false),
    )
    .addIntegerOption((o) =>
      o.setName('時間窓秒').setDescription('参加ラッシュを数える時間窓・秒（既定60秒）').setMinValue(5).setMaxValue(3600).setRequired(false),
    )
    .addIntegerOption((o) =>
      o.setName('嵐モード分').setDescription('嵐モードの継続時間・分（既定10分）').setMinValue(1).setMaxValue(1440).setRequired(false),
    )
    .addBooleanOption((o) =>
      o.setName('新規自動キック').setDescription('作成日が浅いアカウントの参加を自動キックするか（既定OFF）').setRequired(false),
    )
    .addBooleanOption((o) =>
      o.setName('スパム対策').setDescription('連投・メンション連打の削除＋タイムアウト（既定ON）').setRequired(false),
    )
    .addBooleanOption((o) =>
      o.setName('嵐モード解除').setDescription('ONにすると発動中の嵐モードを今すぐ解除します').setRequired(false),
    ),
].map((c) => c.toJSON());

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(BOT_TOKEN);
  if (GUILD_ID) {
    await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
    console.log('スラッシュコマンド登録完了（サーバー専用・即時反映）');
  } else {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log('スラッシュコマンド登録完了（全体・反映まで最大1時間）');
  }
}

function authPageUrl() {
  if (process.env.AUTH_PAGE_URL) return process.env.AUTH_PAGE_URL;
  if (process.env.PUBLIC_URL) return `${process.env.PUBLIC_URL.replace(/\/$/, '')}/auth`;
  if (process.env.RENDER_EXTERNAL_URL) return `${process.env.RENDER_EXTERNAL_URL.replace(/\/$/, '')}/auth`;
  return null;
}

async function sendLog(guild, settings, embed) {
  if (!settings.logChannelId) return;
  try {
    const channel = await guild.channels.fetch(settings.logChannelId);
    if (channel && channel.isTextBased()) await channel.send({ embeds: [embed] });
  } catch (err) {
    console.warn('認証ログの送信に失敗:', err.message);
  }
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages],
});

const raid = createRaidProtection({ sendLog });

// 嵐対策: 参加ラッシュ・新規アカウント検知
client.on('guildMemberAdd', (member) => {
  raid.handleMemberAdd(member).catch((err) => console.error('嵐対策（参加）エラー:', err));
});

// 嵐対策: 連投・メンション連打検知
client.on('messageCreate', (message) => {
  raid.handleMessage(message).catch((err) => console.error('嵐対策（スパム）エラー:', err));
});

client.once('ready', () => {
  console.log(`ログイン完了: ${client.user.tag}`);
});

client.on('interactionCreate', async (interaction) => {
  try {
    // ---- /認証設定 ----
    if (interaction.isChatInputCommand() && interaction.commandName === '認証設定') {
      const role = interaction.options.getRole('ロール');
      const logChannel = interaction.options.getChannel('ログチャンネル');
      const minDays = interaction.options.getInteger('作成日しきい値');
      const patch = { roleId: role.id };
      if (logChannel) patch.logChannelId = logChannel.id;
      if (minDays !== null) patch.minAccountAgeDays = minDays;
      const settings = saveSettings(interaction.guildId, patch);
      await interaction.reply({
        ephemeral: true,
        content:
          `設定しました。\n` +
          `・認証ロール: <@&${settings.roleId}>\n` +
          `・ログチャンネル: ${settings.logChannelId ? `<#${settings.logChannelId}>` : '未設定'}\n` +
          `・作成日しきい値: ${settings.minAccountAgeDays}日\n\n` +
          `次に認証用チャンネルで /認証パネル を実行してください。`,
      });
      return;
    }

    // ---- /嵐対策設定 ----
    if (interaction.isChatInputCommand() && interaction.commandName === '嵐対策設定') {
      const patch = {};
      const enabled = interaction.options.getBoolean('有効');
      const threshold = interaction.options.getInteger('参加人数しきい値');
      const windowSeconds = interaction.options.getInteger('時間窓秒');
      const durationMinutes = interaction.options.getInteger('嵐モード分');
      const autoKick = interaction.options.getBoolean('新規自動キック');
      const spam = interaction.options.getBoolean('スパム対策');
      const release = interaction.options.getBoolean('嵐モード解除');
      if (enabled !== null) patch.raidEnabled = enabled;
      if (threshold !== null) patch.raidJoinThreshold = threshold;
      if (windowSeconds !== null) patch.raidWindowSeconds = windowSeconds;
      if (durationMinutes !== null) patch.raidDurationMinutes = durationMinutes;
      if (autoKick !== null) patch.raidAutoKickNewAccounts = autoKick;
      if (spam !== null) patch.raidSpamEnabled = spam;
      const settings = saveSettings(interaction.guildId, patch);

      let releaseNote = '';
      if (release) {
        const wasActive = await raid.endRaidMode(interaction.guild, '管理者による手動解除');
        releaseNote = wasActive ? '\n嵐モードを解除しました。' : '\n嵐モードは発動していませんでした。';
      }

      await interaction.reply({
        ephemeral: true,
        content:
          `嵐対策の設定です。\n` +
          `・嵐対策: ${settings.raidEnabled ? 'ON' : 'OFF'}\n` +
          `・参加ラッシュ検知: ${settings.raidWindowSeconds}秒以内に${settings.raidJoinThreshold}人で嵐モード（${settings.raidDurationMinutes}分）\n` +
          `・新規アカウント自動キック: ${settings.raidAutoKickNewAccounts ? 'ON' : 'OFF'}（作成${settings.minAccountAgeDays}日未満が対象）\n` +
          `・スパム対策: ${settings.raidSpamEnabled ? 'ON' : 'OFF'}（${settings.spamWindowSeconds}秒に${settings.spamMessageLimit}通／メンション${settings.spamMentionLimit}回で削除＋${settings.spamTimeoutMinutes}分タイムアウト）\n` +
          `・現在の状態: ${isRaidActive(interaction.guildId) ? `🚨 嵐モード中（残り約${raidRemainingMinutes(interaction.guildId)}分）` : '通常'}` +
          releaseNote,
      });
      return;
    }

    // ---- /認証パネル ----
    if (interaction.isChatInputCommand() && interaction.commandName === '認証パネル') {
      const settings = getSettings(interaction.guildId);
      if (!settings.roleId) {
        await interaction.reply({ ephemeral: true, content: '先に /認証設定 で認証ロールを設定してください。' });
        return;
      }
      const embed = new EmbedBuilder()
        .setTitle('🔐 アカウント認証')
        .setDescription(
          'サブアカウント対策のため、Web認証をお願いしています。\n\n' +
            '**手順**\n' +
            '1. 「Web認証ページを開く」を押す\n' +
            '2. Discord公式画面で認証すると認証コードが出る\n' +
            '3. 「認証コードを入力」にコードを貼り付ける\n\n' +
            `※ アカウント作成から${settings.minAccountAgeDays}日以上たっている必要があります\n` +
            '※ コードの有効期限は10分です。他の人に教えないでください',
        )
        .setColor(0x5865f2);
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('auth_start').setLabel('Web認証ページを開く').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('auth_code').setLabel('認証コードを入力').setStyle(ButtonStyle.Success),
      );
      await interaction.channel.send({ embeds: [embed], components: [row] });
      await interaction.reply({ ephemeral: true, content: '認証パネルを投稿しました。' });
      return;
    }

    // ---- ボタン: Web認証ページへのリンク提示 ----
    if (interaction.isButton() && interaction.customId === 'auth_start') {
      // 嵐モード中は自動承認（認証ロール付与）を一時停止
      if (isRaidActive(interaction.guildId)) {
        await interaction.reply({
          ephemeral: true,
          content: `🚨 現在、嵐対策のため認証を一時停止しています。約${raidRemainingMinutes(interaction.guildId)}分後に再度お試しください。`,
        });
        return;
      }
      const url = authPageUrl();
      if (!url) {
        await interaction.reply({
          ephemeral: true,
          content: '認証ページのURLが未設定です。管理者へ: Renderの環境変数 PUBLIC_URL（または AUTH_PAGE_URL）を設定してください。',
        });
        return;
      }
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel('認証ページを開く').setStyle(ButtonStyle.Link).setURL(url),
      );
      await interaction.reply({
        ephemeral: true,
        content: '下のボタンからWeb認証ページを開いて、表示された認証コードをコピーしてください。',
        components: [row],
      });
      return;
    }

    // ---- ボタン: コード入力モーダル ----
    if (interaction.isButton() && interaction.customId === 'auth_code') {
      const modal = new ModalBuilder().setCustomId('auth_code_modal').setTitle('認証コード入力');
      const input = new TextInputBuilder()
        .setCustomId('code')
        .setLabel('Web認証ページで表示されたコード')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('AUTH1....')
        .setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(input));
      await interaction.showModal(modal);
      return;
    }

    // ---- モーダル送信: コード照合してロール付与 ----
    if (interaction.isModalSubmit() && interaction.customId === 'auth_code_modal') {
      const settings = getSettings(interaction.guildId);
      const code = interaction.fields.getTextInputValue('code');
      const fail = async (reason) => {
        await interaction.reply({ ephemeral: true, content: `❌ 認証できませんでした: ${reason}` });
        await sendLog(
          interaction.guild,
          settings,
          new EmbedBuilder()
            .setTitle('認証失敗')
            .setColor(0xed4245)
            .setDescription(`<@${interaction.user.id}> (${interaction.user.tag})\n理由: ${reason}`)
            .setTimestamp(),
        );
      };

      if (!settings.roleId) return fail('認証ロールが未設定です。管理者に /認証設定 を依頼してください');

      // 嵐モード中は自動承認（認証ロール付与）を一時停止
      if (isRaidActive(interaction.guildId)) {
        return fail(`嵐対策のため認証を一時停止しています。約${raidRemainingMinutes(interaction.guildId)}分後に再度お試しください`);
      }

      const result = verifyCode(code, AUTH_SECRET);
      if (!result.ok) return fail(result.reason);
      const { payload } = result;

      if (payload.uid !== interaction.user.id) {
        return fail('このコードは他のアカウント用です。自分のアカウントでWeb認証してください');
      }
      if (usedNonces.has(payload.nonce)) {
        return fail('このコードは使用済みです。もう一度Web認証してください');
      }

      // サブ垢対策: アカウント作成日チェック
      const ageDays = accountAgeDays(interaction.user.id);
      if (ageDays < settings.minAccountAgeDays) {
        return fail(
          `アカウント作成から${settings.minAccountAgeDays}日以上たってから認証してください（作成日: ${accountCreatedAt(interaction.user.id).toLocaleDateString('ja-JP')}）`,
        );
      }

      const member = await interaction.guild.members.fetch(interaction.user.id);
      if (member.roles.cache.has(settings.roleId)) {
        return fail('すでに認証済みです');
      }

      try {
        await member.roles.add(settings.roleId, 'Web認証完了');
      } catch (err) {
        console.error('ロール付与エラー:', err);
        return fail('ロールを付与できませんでした。Botのロール順位が認証ロールより上か、管理者に確認してください');
      }
      usedNonces.add(payload.nonce);

      await interaction.reply({ ephemeral: true, content: '✅ 認証完了！ロールを付与しました。' });
      await sendLog(
        interaction.guild,
        settings,
        new EmbedBuilder()
          .setTitle('認証成功')
          .setColor(0x57f287)
          .setDescription(
            `<@${interaction.user.id}> (${interaction.user.tag})\n` +
              `アカウント作成日: ${accountCreatedAt(interaction.user.id).toLocaleDateString('ja-JP')}（${ageDays}日目）`,
          )
          .setTimestamp(),
      );
      return;
    }
  } catch (err) {
    console.error('interaction エラー:', err);
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      await interaction.reply({ ephemeral: true, content: 'エラーが発生しました。管理者に連絡してください。' }).catch(() => {});
    }
  }
});

startHttpServer();
registerCommands()
  .then(() => client.login(BOT_TOKEN))
  .catch((err) => {
    console.error('起動エラー:', err);
    process.exit(1);
  });
