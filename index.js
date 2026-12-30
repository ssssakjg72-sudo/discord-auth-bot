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

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });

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
