'use strict';

/**
 * Discord Web認証ロール付与Bot
 *
 * 流れ:
 *   1. 管理者が /認証設定 でロール・ログチャンネル・しきい値を設定
 *      （ロールは一度指定すれば保存され以後は指定不要。未指定なら
 *        「認証済み」ロールを自動作成して保存する。AUTH_ROLE_ID でも既定指定可。
 *        設定済みロールが削除されていたら自動で作り直す。src/auth-role.js）
 *   2. 管理者が /認証パネル で認証ボタン付きEmbedを投稿（ロール未設定でも自動セットアップ）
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
 * オーナー（環境変数 OWNER_ID、既定値は settings.js 参照）:
 *   - 嵐対策・スパム対策・サブ垢チェックの対象外（嵐モード中の認証停止も受けない）
 *   - 管理コマンドは管理者権限がなくても実行でき、/オーナー確認 はオーナー専用
 *   - /計（オーナー専用）: 既存設定の上書きではなく、ルール・対象を
 *     リストへ追加して、その追加分もそのまま稼働させる（src/kei.js）。
 *     引数なしでは追加済みデータの一覧と合計（計）を表示する。
 *     同じ追加はサイトの管理ページ /admin からもできる（src/admin.js。
 *     Discord公式OAuthでオーナー本人確認した場合のみ）
 *
 * エラー時:
 *   - ユーザーには汎用メッセージ＋エラーIDを表示し、詳細（発生箇所・ユーザー・
 *     エラー内容・スタックトレース）は管理ログチャンネルとコンソールへ出す
 *
 * 削除・編集ログ（src/message-log.js）:
 *   - 削除・編集されたメッセージを管理ログへ記録し、直近50件を保持
 *   - /削除ログ設定（ON/OFF・記録先）と /削除履歴 は管理者のみ
 *
 * 設定の自動引き継ぎ・永続化（src/auto-setup.js / src/config-backup.js）:
 *   - 起動時・参加時に認証ロールと管理ログ（非公開）を自動検出・自動作成
 *   - 認証・削除ログ・嵐対策の設定とプレゼント抽選は、管理ログの
 *     ピン留めへバックアップされ、Render再デプロイ後も自動復旧する
 *   - 環境変数で明示した項目は環境変数が最優先（/認証設定 で貼り付け用表示）
 *
 * プレゼント抽選（src/giveaway.js）:
 *   - /プレゼント作成 で配布内容・締切・当選人数・参加方法（リアクション/ボタン）
 *   - 締切時刻に自動抽選・当選発表。手動締切・再抽選・キャンセル・参加者確認も可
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
  Partials,
  Options,
} = require('discord.js');
const { verifyCode, accountAgeDays, accountCreatedAt } = require('./src/auth-code');
const { randomUUID } = require('crypto');
const { getSettings, saveSettings, OWNER_ID, isOwnerId } = require('./src/settings');
const { ensureAuthRole } = require('./src/auth-role');
const { startHttpServer } = require('./src/http-server');
const stats = require('./src/stats');
const {
  getMaintenance, setMaintenance, isStopped, maintenanceMessage,
} = require('./src/maintenance');
const { createRaidProtection, isRaidActive, raidRemainingMinutes } = require('./src/raid');
const {
  KEI_TYPES,
  keiTypeByValue,
  parseKeiEntry,
  getKeiEntries,
  hasKeiEntry,
  addKeiEntry,
  removeKeiEntry,
  formatKeiEntry,
  keiCounts,
  createKeiRuntime,
} = require('./src/kei');
const {
  featureCommands,
  handleFeatureCommand,
  handleMessageForLevel,
  handleMemberAddWelcome,
} = require('./src/features');
const {
  messageLogCommands,
  handleMessageLogCommand,
  handleMessageDelete,
  handleMessageDeleteBulk,
  handleMessageUpdate,
} = require('./src/message-log');
const {
  giveawayCommands,
  handleGiveawayInteraction,
  restoreGiveaways,
} = require('./src/giveaway');
const { ensureGuildSetup, ensureLogChannel, envSnippet } = require('./src/auto-setup');
const {
  restoreConfigFromDiscord,
  syncConfigToDiscord,
  scheduleConfigSync,
} = require('./src/config-backup');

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
    .addRoleOption((o) =>
      o
        .setName('ロール')
        .setDescription('認証後に付与するロール（任意。一度指定すれば保存され以後は指定不要。未指定なら自動作成）')
        .setRequired(false),
    )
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
  new SlashCommandBuilder()
    .setName('計')
    .setDescription('データを追加して稼働させます。引数なしで追加済み一覧と合計を表示（オーナー専用）')
    .addStringOption((o) =>
      o
        .setName('種類')
        .setDescription('追加するデータの種類')
        .setRequired(false)
        .addChoices(...KEI_TYPES.map((type) => ({ name: type.name, value: type.value }))),
    )
    .addStringOption((o) =>
      o.setName('値').setDescription('追加する値（言葉・ID・キーワード=>返信文など）').setRequired(false).setMaxLength(600),
    )
    .addStringOption((o) =>
      o
        .setName('操作')
        .setDescription('既定は追加。間違えた追加データは削除で取り除けます')
        .setRequired(false)
        .addChoices(
          { name: '追加して稼働', value: 'add' },
          { name: '削除', value: 'remove' },
          { name: '一覧と合計', value: 'list' },
        ),
    ),
  new SlashCommandBuilder()
    .setName('メンテナンス')
    .setDescription('メンテナンスモードのON/OFFと状態確認（オーナー専用。停止カテゴリ選択は管理ページ）')
    .addBooleanOption((o) =>
      o.setName('有効').setDescription('ONで開始、OFFで終了。省略で現在の状態を表示').setRequired(false),
    )
    .addStringOption((o) =>
      o.setName('理由').setDescription('実行者への案内に表示する理由（任意）').setRequired(false).setMaxLength(500),
    ),
  new SlashCommandBuilder()
    .setName('オーナー確認')
    .setDescription('オーナー判定と現在の設定・ログ送信を確認します（オーナー専用）')
    .addBooleanOption((o) =>
      o.setName('ログテスト').setDescription('ONにすると管理ログチャンネルへテスト送信します').setRequired(false),
    ),
].map((c) => c.toJSON());
commands.push(...featureCommands);
commands.push(...messageLogCommands);
commands.push(...giveawayCommands);

/**
 * スラッシュコマンド登録。
 * 全体（グローバル）登録は反映まで最大1時間かかり「コマンドが出ない」原因になるため、
 * Botが参加している全サーバーへギルドコマンドとして登録する（即時反映）。
 * 旧グローバル登録が残っているとコマンドが二重表示されるので、空で上書きして消す。
 * 新しくサーバーに参加したときも guildCreate で即時登録する。
 */
const rest = new REST({ version: '10' }).setToken(BOT_TOKEN);

async function registerCommandsForGuild(guildId, guildName) {
  await rest.put(Routes.applicationGuildCommands(CLIENT_ID, guildId), { body: commands });
  console.log(
    `スラッシュコマンド登録完了（即時反映）: ${guildName ? `${guildName} ` : ''}guild=${guildId} 全${commands.length}件`,
  );
}

async function registerCommandsEverywhere() {
  // 旧グローバルコマンドを消して二重表示・古いコマンド残りを防ぐ
  try {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: [] });
    console.log('旧グローバルコマンドをクリアしました（ギルド即時登録に統一）');
  } catch (err) {
    console.warn('旧グローバルコマンドのクリアに失敗（続行します）:', err.message);
  }
  const guilds = [...client.guilds.cache.values()];
  if (GUILD_ID && !guilds.some((g) => g.id === GUILD_ID)) {
    guilds.push({ id: GUILD_ID, name: '(GUILD_ID指定)' });
  }
  if (guilds.length === 0) {
    console.warn('参加サーバーがまだないためコマンド登録を保留します。招待され次第、即時登録します。');
    return;
  }
  // サーバーごとに並行登録して起動を速くする
  await Promise.all(guilds.map(async (guild) => {
    try {
      await registerCommandsForGuild(guild.id, guild.name);
    } catch (err) {
      console.error(`コマンド登録失敗: guild=${guild.id}`, err);
    }
  }));
}

function authPageUrl() {
  if (process.env.AUTH_PAGE_URL) return process.env.AUTH_PAGE_URL;
  if (process.env.PUBLIC_URL) return `${process.env.PUBLIC_URL.replace(/\/$/, '')}/auth`;
  if (process.env.RENDER_EXTERNAL_URL) return `${process.env.RENDER_EXTERNAL_URL.replace(/\/$/, '')}/auth`;
  return null;
}

/**
 * 現在の設定をDiscord側（管理ログのピン留め）へバックアップ予約する。
 * 設定変更・プレゼント参加などのたびに呼んでも、まとめて保存される。
 */
function syncGuildConfig(guild) {
  if (!guild) return;
  scheduleConfigSync(guild, async () => {
    const result = await ensureLogChannel(guild);
    return result.channel;
  });
}

async function sendLog(guild, settings, embed, { recovered = false } = {}) {
  if (!guild || !settings) return false;
  // メインのログチャンネル＋ /計 で追加されたログチャンネル全部へ送る。
  const channelIds = [
    settings.logChannelId,
    ...getKeiEntries(settings)
      .filter((entry) => entry.type === 'extra_log_channel' && entry.enabled !== false)
      .map((entry) => entry.value),
  ].filter((id, index, list) => id && list.indexOf(id) === index);

  // チャンネルはキャッシュ優先（毎回のAPI取得を避ける）。複数宛先は並行送信。
  const results = await Promise.all(channelIds.map(async (channelId) => {
    try {
      const channel = guild.channels.cache.get(channelId)
        || await guild.channels.fetch(channelId);
      if (!channel || !channel.isTextBased()) {
        console.warn(`管理ログの送信先がテキストチャンネルではありません: guild=${guild.id} channel=${channelId}`);
        return false;
      }
      await channel.send({ embeds: [embed] });
      return true;
    } catch (err) {
      // ログ送信自体の失敗は管理ログへ出せないため、コンソール（Render Logs）に詳細を残す。
      console.error(`管理ログの送信に失敗: guild=${guild.id} channel=${channelId}`, err);
      return false;
    }
  }));
  if (results.some(Boolean)) return true;

  // 送信先未設定・削除済みなら、管理ログを自動検出・自動作成して再送する
  // （毎回の設定なしでログが止まらないように）。
  if (!recovered) {
    const ensured = await ensureLogChannel(guild).catch(() => null);
    if (ensured && ensured.channel) {
      syncGuildConfig(guild);
      return sendLog(guild, getSettings(guild.id), embed, { recovered: true });
    }
  }
  return false;
}

function truncate(text, maxLength) {
  const value = String(text ?? '');
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function sanitizeForLog(text) {
  let value = String(text ?? '');
  // 万一エラー文に秘密情報が混ざっても、管理ログへそのまま出さない。
  for (const secret of [BOT_TOKEN, AUTH_SECRET]) {
    if (secret) value = value.split(secret).join('[REDACTED]');
  }
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/((?:access_token|bot_token|auth_secret|token|password)\s*[=:]\s*)[^\s,;]+/gi, '$1[REDACTED]');
}

function errorSummary(err) {
  if (!err) return '不明なエラー';
  const parts = [];
  if (err.name) parts.push(err.name);
  if (err.message) parts.push(err.message);
  if (err.code !== undefined) parts.push(`code=${err.code}`);
  if (err.status !== undefined) parts.push(`status=${err.status}`);
  if (err.rawError && err.rawError.message && err.rawError.message !== err.message) {
    parts.push(`raw=${err.rawError.message}`);
  }
  return sanitizeForLog(parts.join(': ') || String(err));
}

/**
 * エラーの詳細をコンソールと管理ログチャンネルへ出し、照合用エラーIDを返す。
 * ユーザー画面には詳細を出さず、このIDだけを添える想定。
 */
async function reportError(context, err, { guild = null, settings = null, details = null } = {}) {
  const errorId = randomUUID().slice(0, 8);
  console.error(`[エラーID:${errorId}] ${context}:`, err);
  // 管理ページの稼働状況表示用に件数と発生箇所だけ記録する
  stats.recordError(context, errorId);

  if (guild) {
    try {
      const effectiveSettings = settings || getSettings(guild.id);
      const fields = [
        { name: 'エラーID', value: errorId, inline: true },
        { name: '発生箇所', value: truncate(sanitizeForLog(context), 1024), inline: true },
        { name: 'エラー', value: truncate(errorSummary(err), 1024) },
      ];
      if (details) {
        fields.push({ name: '詳細', value: truncate(sanitizeForLog(details), 1024) });
      }
      if (err && err.stack) {
        fields.push({
          name: 'スタックトレース',
          value: truncate(`\`\`\`\n${sanitizeForLog(err.stack)}\n\`\`\``, 1024),
        });
      }
      await sendLog(
        guild,
        effectiveSettings,
        new EmbedBuilder()
          .setTitle('🚨 Botエラー')
          .setColor(0xed4245)
          .addFields(fields)
          .setTimestamp(),
      );
    } catch (logErr) {
      console.error(`[エラーID:${errorId}] 管理ログへのエラー詳細送信に失敗:`, logErr);
    }
  }
  return errorId;
}

function interactionDetails(interaction) {
  const kind = interaction.isChatInputCommand()
    ? `コマンド: /${interaction.commandName}`
    : interaction.isButton()
      ? `ボタン: ${interaction.customId}`
      : interaction.isModalSubmit()
        ? `モーダル: ${interaction.customId}`
        : `interaction type=${interaction.type}`;
  return [
    kind,
    `ユーザー: <@${interaction.user.id}> (${interaction.user.tag} / ${interaction.user.id})`,
    interaction.guildId ? `サーバーID: ${interaction.guildId}` : null,
    interaction.channelId ? `チャンネル: <#${interaction.channelId}> (${interaction.channelId})` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

function canManage(interaction) {
  // 既存の管理コマンドは「管理者権限でも可」のまま。オーナーは権限がなくても実行できる。
  if (isOwnerId(interaction.user.id)) return true;
  if (interaction.memberPermissions && interaction.memberPermissions.has(PermissionFlagsBits.Administrator)) return true;
  return Boolean(
    interaction.member &&
      interaction.member.permissions &&
      interaction.member.permissions.has(PermissionFlagsBits.Administrator),
  );
}

async function denyIfCannotManage(interaction) {
  if (canManage(interaction)) return false;
  await interaction.reply({
    ephemeral: true,
    content: 'このコマンドは管理者またはBotオーナーだけが実行できます。',
  });
  return true;
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    // /計 の禁止ワード・キーワード応答に必要。Developer Portalでも有効化すること（README参照）。
    GatewayIntentBits.MessageContent,
  ],
  // キャッシュにないメッセージの削除・編集もイベントを受け取るため。
  // 内容が取得できない場合はその旨を記録する。
  partials: [Partials.Message, Partials.Channel],
  // Render無料枠でも安定するようキャッシュに上限を付ける。
  // メッセージは削除・編集ログ用に直近分だけ保持し、
  // 使わないプレゼンス／リアクション利用者等のキャッシュは持たない。
  makeCache: Options.cacheWithLimits({
    ...Options.DefaultMakeCacheSettings,
    MessageManager: 200,
    GuildMemberManager: 500,
    UserManager: 500,
    PresenceManager: 0,
    ReactionManager: 0,
    GuildBanManager: 0,
    GuildInviteManager: 0,
    GuildScheduledEventManager: 0,
    ThreadManager: 50,
    StageInstanceManager: 0,
    VoiceStateManager: 0,
  }),
  // 不要なイベントの内部処理を止めてCPUを抑える
  sweepers: {
    ...Options.DefaultSweeperSettings,
    messages: { interval: 3600, lifetime: 3600 },
  },
});

const FEATURE_COMMAND_NAMES = new Set([
  'ヘルプ', 'サーバー情報', 'ユーザー情報', 'お知らせ', '投票',
  '抽選', 'リアクション抽選', 'プレゼント作成', 'プレゼント管理',
  'リマインダー', 'レベル', 'ランク', 'ウェルカム設定',
]);
const LEVEL_COMMAND_NAMES = new Set(['レベル', 'ランク']);

const raid = createRaidProtection({ sendLog, reportError });
const kei = createKeiRuntime({ sendLog, reportError });

// メンバー参加: まず /計 の追加データ（禁止ユーザー・参加時付与ロール）を稼働させ、
// 禁止ユーザーでなければ嵐対策（参加ラッシュ・新規アカウント検知）へ進む。
client.on('guildMemberAdd', async (member) => {
  try {
    const result = await kei.handleMemberAdd(member);
    if (result && result.blocked) return;
    if (!isStopped('raid')) await raid.handleMemberAdd(member);
    if (!isStopped('welcome')) await handleMemberAddWelcome(member);
  } catch (err) {
    await reportError('メンバー参加処理（/計・嵐対策）', err, {
      guild: member.guild,
      details: `参加ユーザー: <@${member.user.id}> (${member.user.tag} / ${member.user.id})`,
    }).catch((reportErr) => console.error('参加処理エラーの報告に失敗:', reportErr));
  }
});

// メッセージ: まず /計 の追加データ（禁止ユーザー・禁止ワード・キーワード応答）を稼働させ、
// 削除されなかったものだけ嵐対策（連投・メンション連打検知）へ進む。
client.on('messageCreate', async (message) => {
  try {
    const deleted = await kei.handleMessage(message);
    if (deleted) return;
    if (!isStopped('raid')) await raid.handleMessage(message);
    if (!isStopped('level')) await handleMessageForLevel(message);
  } catch (err) {
    await reportError('メッセージ処理（/計・嵐対策）', err, {
      guild: message.guild,
      details:
        `ユーザー: <@${message.author.id}> (${message.author.tag} / ${message.author.id})\n` +
        `チャンネル: <#${message.channel.id}> (${message.channel.id})`,
    }).catch((reportErr) => console.error('メッセージ処理エラーの報告に失敗:', reportErr));
  }
});

// 削除・編集メッセージの記録（Bot自身のメッセージは除外、管理ログへ送信）
client.on('messageDelete', async (message) => {
  try {
    if (!isStopped('messageLog')) await handleMessageDelete(message, { sendLog, reportError });
  } catch (err) {
    await reportError('削除メッセージ記録', err, { guild: message.guild || null }).catch((reportErr) =>
      console.error('削除記録エラーの報告に失敗:', reportErr),
    );
  }
});

client.on('messageDeleteBulk', async (messages) => {
  try {
    if (!isStopped('messageLog')) await handleMessageDeleteBulk(messages, { sendLog, reportError });
  } catch (err) {
    console.error('一括削除メッセージ記録エラー:', err);
  }
});

client.on('messageUpdate', async (oldMessage, newMessage) => {
  try {
    if (!isStopped('messageLog')) await handleMessageUpdate(oldMessage, newMessage, { sendLog, reportError });
  } catch (err) {
    await reportError('編集メッセージ記録', err, { guild: newMessage.guild || null }).catch((reportErr) =>
      console.error('編集記録エラーの報告に失敗:', reportErr),
    );
  }
});

client.on('error', (err) => {
  console.error('Discordクライアントエラー:', err);
});
client.on('shardError', (err, shardId) => {
  console.error(`Discordシャードエラー (shard=${shardId}):`, err);
});
process.on('unhandledRejection', (err) => {
  const guild = GUILD_ID ? client.guilds.cache.get(GUILD_ID) : null;
  reportError('未処理のPromiseエラー', err, { guild }).catch((reportErr) =>
    console.error('未処理エラーの報告に失敗:', reportErr),
  );
});

/**
 * サーバーごとの自動セットアップ＋設定復旧。
 * 順番: Discord側バックアップから復旧 → 認証ロール・管理ログを自動用意
 *       → 現在の設定をDiscord側へ保存 → プレゼント抽選タイマー復旧。
 * 再デプロイで設定ファイルが消えても、設定し直しなしでそのまま使える。
 */
async function setupGuild(guild) {
  try {
    await restoreConfigFromDiscord(guild);
  } catch (err) {
    console.warn(`設定のDiscord側復旧失敗: guild=${guild.id}`, err.message);
  }
  const setup = await ensureGuildSetup(guild).catch((err) => {
    console.warn(`自動セットアップ失敗: guild=${guild.id}`, err.message);
    return null;
  });
  if (setup && setup.logResult && setup.logResult.channel) {
    await syncConfigToDiscord(guild, setup.logResult.channel).catch(() => null);
  }
  restoreGiveaways(client, guild, giveawayCtx());
  return setup;
}

function giveawayCtx() {
  return {
    canManage,
    denyIfCannotManage,
    isOwnerId,
    syncConfig: syncGuildConfig,
  };
}

client.once('ready', async () => {
  stats.markReady();
  console.log(`ログイン完了: ${client.user.tag}（参加サーバー: ${client.guilds.cache.size}件）`);
  // 参加中の全サーバーへギルドコマンドを即時登録（コマンドが出ない問題の対策）
  await registerCommandsEverywhere().catch((err) => console.error('コマンド登録エラー:', err));
  // 設定復旧・自動セットアップ・プレゼント抽選タイマー復旧（並行）
  await Promise.all([...client.guilds.cache.values()].map((guild) => setupGuild(guild)));
  // 設定変更を取りこぼさないよう定期的にDiscord側へ保存する
  const syncTimer = setInterval(() => {
    for (const guild of client.guilds.cache.values()) syncGuildConfig(guild);
  }, 5 * 60 * 1000);
  if (syncTimer.unref) syncTimer.unref();
});

// 新しいサーバーに招待されたら、その場でコマンド登録＋自動セットアップする
client.on('guildCreate', async (guild) => {
  console.log(`新しいサーバーに参加: ${guild.name} (${guild.id})`);
  await registerCommandsForGuild(guild.id, guild.name).catch((err) =>
    console.error(`コマンド登録失敗: guild=${guild.id}`, err),
  );
  await setupGuild(guild);
});

client.on('interactionCreate', async (interaction) => {
  try {
    // ---- メンテナンス: 停止カテゴリの便利コマンドだけ止める ----
    // 認証・管理系（/計 /認証設定 /認証パネル /嵐対策設定 /削除ログ等）と
    // オーナーは常時稼働。
    if (interaction.isChatInputCommand() && !isOwnerId(interaction.user.id)) {
      const stoppedHere = (isStopped('features') && FEATURE_COMMAND_NAMES.has(interaction.commandName))
        || (isStopped('level') && LEVEL_COMMAND_NAMES.has(interaction.commandName));
      if (stoppedHere) {
        await interaction.reply({ ephemeral: true, content: maintenanceMessage() });
        return;
      }
    }

    // ---- プレゼント抽選（/プレゼント作成 /プレゼント管理 /参加ボタン） ----
    if (await handleGiveawayInteraction(interaction, giveawayCtx())) return;

    // ---- 便利機能コマンド（/ヘルプ /投票 /レベル など） ----
    if (await handleFeatureCommand(interaction, { canManage, denyIfCannotManage, isOwnerId })) return;

    // ---- 削除・編集ログ（/削除ログ設定 /削除履歴、管理者のみ） ----
    if (await handleMessageLogCommand(interaction, {
      canManage, denyIfCannotManage, syncConfig: syncGuildConfig,
    })) return;

    // ---- /認証設定 ----
    if (interaction.isChatInputCommand() && interaction.commandName === '認証設定') {
      if (await denyIfCannotManage(interaction)) return;
      const role = interaction.options.getRole('ロール');
      const logChannel = interaction.options.getChannel('ログチャンネル');
      const minDays = interaction.options.getInteger('作成日しきい値');
      if (role && (role.id === interaction.guildId || role.managed)) {
        await interaction.reply({
          ephemeral: true,
          content: '❌ @everyone やBot・連携サービス専用ロールは認証ロールに指定できません。指定しなければ「認証済み」ロールを自動作成します。',
        });
        return;
      }
      await interaction.deferReply({ ephemeral: true });
      const patch = {};
      if (logChannel) {
        patch.logChannelId = logChannel.id;
        patch.logChannelName = logChannel.name;
      }
      if (minDays !== null) patch.minAccountAgeDays = minDays;
      if (role) {
        // 一度指定すれば保存され、以後は指定不要で自動付与される。
        patch.roleId = role.id;
        patch.roleName = role.name;
        patch.roleAutoCreated = false;
      }
      if (Object.keys(patch).length) saveSettings(interaction.guildId, patch);
      // 引数なしでもワンタップ: 認証ロール・管理ログを自動用意して保存する。
      const setup = await ensureGuildSetup(interaction.guild);
      const settings = setup.settings;
      syncGuildConfig(interaction.guild);
      const notes = [
        role ? '認証ロールを保存しました。以後は指定不要です。' : '',
        logChannel ? 'ログチャンネルを保存しました。以後は指定不要です。' : '',
        ...setup.notes,
      ].filter(Boolean);
      await interaction.editReply({
        content:
          `設定しました（以後は毎回の設定不要です。再デプロイしてもDiscord側バックアップから自動復旧します）。\n` +
          `・認証ロール: ${settings.roleId ? `<@&${settings.roleId}>` : '未設定（Botの「ロールの管理」権限を確認）'}\n` +
          `・ログチャンネル: ${settings.logChannelId ? `<#${settings.logChannelId}>` : '未設定（Botの「チャンネルの管理」権限を確認）'}\n` +
          `・削除ログ: ${settings.messageLogEnabled === false ? 'OFF' : 'ON'}（記録先: ${settings.messageLogChannelId ? `<#${settings.messageLogChannelId}>` : '管理ログ'}）\n` +
          `・作成日しきい値: ${settings.minAccountAgeDays}日\n` +
          (notes.length ? `${notes.join('\n')}\n` : '') +
          `\n次に認証用チャンネルで /認証パネル を実行してください。\n\n` +
          `📌 さらに確実に固定したい場合は、Renderの環境変数へ以下を貼ってください（環境変数が最優先です）:\n` +
          `\`\`\`\n${envSnippet(settings)}\n\`\`\``,
      });
      return;
    }

    // ---- /嵐対策設定 ----
    if (interaction.isChatInputCommand() && interaction.commandName === '嵐対策設定') {
      if (await denyIfCannotManage(interaction)) return;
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
      // Discord側バックアップへ保存（再デプロイしても設定が変わらない）
      syncGuildConfig(interaction.guild);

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
          releaseNote +
          `\n※ 設定はDiscord側にバックアップされ、再デプロイしても自動復旧します。環境変数で固定する場合は /認証設定 の表示を参照してください。`,
      });
      return;
    }


    // ---- /計（オーナー専用）: データを追加して稼働させる ----
    if (interaction.isChatInputCommand() && interaction.commandName === '計') {
      if (!isOwnerId(interaction.user.id)) {
        await interaction.reply({ ephemeral: true, content: 'このコマンドはBotオーナー専用です。' });
        return;
      }
      if (!interaction.guildId || !interaction.guild) {
        await interaction.reply({ ephemeral: true, content: 'このコマンドはサーバー内でのみ実行できます。' });
        return;
      }

      const operation = interaction.options.getString('操作') || 'add';
      const typeValue = interaction.options.getString('種類');
      const rawValue = interaction.options.getString('値');
      const settings = getSettings(interaction.guildId);
      const entries = getKeiEntries(settings);

      // 引数なし（または一覧指定）: 追加済みデータの一覧と合計（計）を表示
      if (operation === 'list' || (!typeValue && !rawValue)) {
        const counts = keiCounts(entries);
        const countLines = KEI_TYPES
          .filter((type) => counts[type.value] > 0)
          .map((type) => `・${type.name}: ${counts[type.value]}件`);
        const shown = entries.slice(-30);
        const listLines = shown.map((entry) => formatKeiEntry(entry));
        const description = entries.length === 0
          ? 'まだ追加データはありません。\n`/計 種類:禁止ワード追加 値:言葉` のように送ると、リストに追加されてそのまま稼働します。'
          : [
              `**合計（計）: ${entries.length}件**`,
              ...countLines,
              '',
              entries.length > shown.length ? `直近${shown.length}件を表示しています（全${entries.length}件）。` : '追加済みデータ:',
              ...listLines,
            ].join('\n');
        await interaction.reply({
          ephemeral: true,
          embeds: [
            new EmbedBuilder()
              .setTitle('🧮 /計 追加データ一覧')
              .setColor(0x5865f2)
              .setDescription(truncate(description, 4000))
              .setTimestamp(),
          ],
        });
        return;
      }

      if (!typeValue || !rawValue) {
        await interaction.reply({
          ephemeral: true,
          content:
            '追加するには「種類」と「値」の両方を指定してください。\n' +
            '例: `/計 種類:禁止ワード追加 値:宣伝`\n' +
            '例: `/計 種類:キーワード応答追加 値:おはよう=>おはよう！`\n' +
            '引数なしで実行すると、追加済み一覧と合計が出ます。',
        });
        return;
      }

      const parsed = parseKeiEntry(typeValue, rawValue);
      if (!parsed.ok) {
        await interaction.reply({ ephemeral: true, content: `❌ ${parsed.error}` });
        return;
      }

      // 実在確認と安全チェック（追加・削除共通）
      const type = parsed.type;
      const targetId = parsed.entry.value;
      if (type.kind === 'user') {
        if (type.value === 'block_user' && isOwnerId(targetId)) {
          await interaction.reply({ ephemeral: true, content: '❌ オーナーは禁止ユーザーに追加できません。' });
          return;
        }
        const user = await client.users.fetch(targetId).catch(() => null);
        if (!user) {
          await interaction.reply({ ephemeral: true, content: '❌ そのユーザーが見つかりません。IDを確認してください。' });
          return;
        }
      } else if (type.kind === 'role') {
        const role = await interaction.guild.roles.fetch(targetId).catch(() => null);
        if (!role) {
          await interaction.reply({ ephemeral: true, content: '❌ そのロールがこのサーバーに見つかりません。' });
          return;
        }
        if (role.id === interaction.guild.id) {
          await interaction.reply({ ephemeral: true, content: '❌ @everyone は追加できません。' });
          return;
        }
        if ((type.value === 'extra_role' || type.value === 'join_role') && role.managed) {
          await interaction.reply({ ephemeral: true, content: '❌ Botや連携サービス専用のロールは付与用に追加できません。' });
          return;
        }
      } else if (type.kind === 'channel') {
        const channel = await interaction.guild.channels.fetch(targetId).catch(() => null);
        if (!channel || !channel.isTextBased()) {
          await interaction.reply({ ephemeral: true, content: '❌ そのテキストチャンネルがこのサーバーに見つかりません。' });
          return;
        }
      }

      if (operation === 'remove') {
        const result = removeKeiEntry(interaction.guildId, parsed);
        if (!result.removed) {
          await interaction.reply({
            ephemeral: true,
            content: `その追加データは見つかりませんでした（${type.name}: ${rawValue}）。引数なしの /計 で一覧を確認してください。`,
          });
          return;
        }
        await sendLog(
          interaction.guild,
          result.settings,
          new EmbedBuilder()
            .setTitle('🧮 /計 追加データを削除')
            .setColor(0xfee75c)
            .setDescription(
              `実行: <@${interaction.user.id}>\n削除: ${formatKeiEntry(result.entry)}\n残りの合計（計）: ${result.entries.length}件`)
            .setTimestamp(),
        );
        await interaction.reply({
          ephemeral: true,
          content: `🗑️ 削除しました: ${formatKeiEntry(result.entry)}\n残りの合計（計）: ${result.entries.length}件`,
        });
        return;
      }

      // 追加して稼働（既存データは上書きせず、リストへ積み上げる）
      const result = addKeiEntry(interaction.guildId, parsed, interaction.user.id);
      if (!result.added) {
        await interaction.reply({
          ephemeral: true,
          content: `すでに稼働中です（重複のため追加していません）: ${formatKeiEntry(result.entry)}\n合計（計）: ${result.entries.length}件`,
        });
        return;
      }

      const effectNote = {
        ng_word: 'この言葉を含むメッセージは削除されます。',
        keyword_response: 'キーワードを含むメッセージにBotが返信します。',
        allow_user: '嵐対策・スパム対策・新規垢対策の対象外になります。',
        allow_role: 'このロールの保持者はスパム対策の対象外になります。',
        block_user: '参加時にキック、メッセージ削除、認証拒否の対象になります。',
        extra_role: 'Web認証成功時にこのロールも付与されます。',
        join_role: 'サーバー参加時にこのロールが自動付与されます。',
        extra_log_channel: '管理ログがこのチャンネルにも送られます。',
      }[type.value] || '';

      await sendLog(
        interaction.guild,
        result.settings,
        new EmbedBuilder()
          .setTitle('🧮 /計 データ追加・稼働開始')
          .setColor(0x57f287)
          .setDescription(
            `実行: <@${interaction.user.id}>\n追加: ${formatKeiEntry(result.entry)}\n${effectNote}\n合計（計）: ${result.entries.length}件`)
          .setTimestamp(),
      );
      await interaction.reply({
        ephemeral: true,
        content:
          `✅ 追加して稼働開始しました: ${formatKeiEntry(result.entry)}\n` +
          `${effectNote}\n合計（計）: ${result.entries.length}件`,
      });
      return;
    }

    // ---- /メンテナンス（オーナー専用） ----
    if (interaction.isChatInputCommand() && interaction.commandName === 'メンテナンス') {
      if (!isOwnerId(interaction.user.id)) {
        await interaction.reply({ ephemeral: true, content: 'このコマンドはBotオーナー専用です。' });
        return;
      }
      const enabled = interaction.options.getBoolean('有効');
      const reason = interaction.options.getString('理由') || '';
      const maintenance = enabled === null
        ? getMaintenance()
        : setMaintenance(enabled, reason, interaction.user.id);
      if (enabled !== null) {
        await sendLog(
          interaction.guild,
          getSettings(interaction.guildId),
          new EmbedBuilder()
            .setTitle(maintenance.enabled ? '🛠️ メンテナンスモード開始' : '✅ メンテナンスモード終了')
            .setColor(maintenance.enabled ? 0xf0b232 : 0x57f287)
            .setDescription(
              `実行: <@${interaction.user.id}>\n`
              + (maintenance.enabled
                ? `停止中: ${maintenance.stoppedNames.join('、') || 'なし'}（認証と管理系は通常どおり）${maintenance.reason ? `\n理由: ${maintenance.reason}` : ''}`
                : '通常運転に戻りました。'))
            .setTimestamp(),
        );
      }
      await interaction.reply({
        ephemeral: true,
        content: maintenance.enabled
          ? `🛠️ メンテナンス中です。\n・停止中: ${maintenance.stoppedNames.join('、') || 'なし'}\n・認証と管理系は通常どおり動きます。${maintenance.reason ? `\n・理由: ${maintenance.reason}` : ''}\n停止する機能の選択は管理ページ /admin でできます。`
          : '✅ 通常運転中です。メンテナンスを開始するには `/メンテナンス 有効:True`、停止カテゴリの選択は管理ページ /admin でできます。',
      });
      return;
    }

    // ---- /オーナー確認（オーナー専用） ----
    if (interaction.isChatInputCommand() && interaction.commandName === 'オーナー確認') {
      if (!isOwnerId(interaction.user.id)) {
        await interaction.reply({ ephemeral: true, content: 'このコマンドはBotオーナー専用です。' });
        return;
      }
      await interaction.deferReply({ ephemeral: true });
      // 自動セットアップ＋Discord側バックアップ保存まで済ませてから表示する
      const setup = await setupGuild(interaction.guild);
      const settings = setup ? setup.settings : getSettings(interaction.guildId);
      let logNote = settings.logChannelId
        ? `管理ログチャンネル: <#${settings.logChannelId}>（設定バックアップ: ピン留めに保存済み）`
        : '管理ログチャンネル: 未設定（Botの「チャンネルの管理」権限を確認してください）';
      if (interaction.options.getBoolean('ログテスト')) {
        const sent = await sendLog(
          interaction.guild,
          settings,
          new EmbedBuilder()
            .setTitle('🧪 管理ログテスト')
            .setColor(0x5865f2)
            .setDescription(`オーナー <@${interaction.user.id}> によるログ送信テストです。エラー時の詳細もこのチャンネルへ届きます。`)
            .setTimestamp(),
        );
        logNote += sent
          ? '\nログテスト: 送信できました。'
          : '\nログテスト: 送信できませんでした。チャンネル設定とBotの閲覧・送信権限を確認してください（詳細はRender Logs）。';
      }
      await interaction.editReply({
        content:
          `✅ オーナーとして認識しています。\n` +
          `・オーナーID: ${OWNER_ID}\n` +
          `・認証ロール: ${settings.roleId ? `<@&${settings.roleId}>` : '未設定（Botの「ロールの管理」権限を確認）'}\n` +
          `・${logNote}\n` +
          `・削除ログ: ${settings.messageLogEnabled === false ? 'OFF' : 'ON'}（記録先: ${settings.messageLogChannelId ? `<#${settings.messageLogChannelId}>` : '管理ログ'}）\n` +
          `・嵐対策: ${settings.raidEnabled === false ? 'OFF' : 'ON'}／嵐モード: ${isRaidActive(interaction.guildId) ? `発動中（残り約${raidRemainingMinutes(interaction.guildId)}分）` : '通常'}\n` +
          `・メンテナンス: ${getMaintenance().enabled ? `ON（停止中: ${getMaintenance().stoppedNames.join('、') || 'なし'}）` : 'OFF（通常運転）'}\n` +
          `・/計 追加データ: 合計${getKeiEntries(settings).length}件（引数なしの /計 で一覧）\n` +
          '・オーナーは嵐対策・スパム対策・サブ垢チェックの対象外です。\n\n' +
          `📌 設定はDiscord側にバックアップされ再デプロイしても復旧します。環境変数で固定する場合はRenderへ:\n` +
          `\`\`\`\n${envSnippet(settings)}\n\`\`\``,
      });
      return;
    }

    // ---- /認証パネル ----
    if (interaction.isChatInputCommand() && interaction.commandName === '認証パネル') {
      if (await denyIfCannotManage(interaction)) return;
      await interaction.deferReply({ ephemeral: true });
      // ワンタップで使えるよう、認証ロール・管理ログを自動用意してからパネルを置く。
      const setup = await ensureGuildSetup(interaction.guild);
      const ensured = setup.roleResult;
      if (!ensured || !ensured.role) {
        await interaction.editReply(
          '❌ 認証ロールを用意できませんでした。Botに「ロールの管理」権限があるか、Botのロール順位を確認してください。',
        );
        return;
      }
      const settings = setup.settings;
      syncGuildConfig(interaction.guild);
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
      await interaction.editReply({
        content:
          `認証パネルを投稿しました。付与ロール: <@&${ensured.role.id}>` +
          (setup.notes.length
            ? `\n${setup.notes.join('\n')}`
            : '（保存済み設定を使用。毎回の設定は不要です）') +
          (settings.logChannelId ? `\n管理ログ: <#${settings.logChannelId}>` : ''),
      });
      return;
    }

    // ---- ボタン: Web認証ページへのリンク提示 ----
    if (interaction.isButton() && interaction.customId === 'auth_start') {
      // 嵐モード中は自動承認（認証ロール付与）を一時停止（オーナーは対象外）
      if (!isOwnerId(interaction.user.id) && !isStopped('raid') && isRaidActive(interaction.guildId)) {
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
      let settings = getSettings(interaction.guildId);
      const code = interaction.fields.getTextInputValue('code');
      const fail = async (reason) => {
        stats.recordAuthFailure();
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

      if (!isOwnerId(interaction.user.id) && hasKeiEntry(settings, 'block_user', interaction.user.id)) {
        return fail('このアカウントは認証対象外です');
      }
      // 認証ロール未設定でもここでは止めない。コード照合後に自動作成／作り直しする。

      // 嵐モード中は自動承認（認証ロール付与）を一時停止（オーナーは対象外）
      if (!isOwnerId(interaction.user.id) && !isStopped('raid') && isRaidActive(interaction.guildId)) {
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
      // オーナーはサブ垢チェック（アカウント作成日）の対象外。
      if (!isOwnerId(interaction.user.id) && ageDays < settings.minAccountAgeDays) {
        return fail(
          `アカウント作成から${settings.minAccountAgeDays}日以上たってから認証してください（作成日: ${accountCreatedAt(interaction.user.id).toLocaleDateString('ja-JP')}）`,
        );
      }

      // 保存済みロールをそのまま使い、未設定なら自動作成、削除済みなら作り直す。
      // （毎回ロールを指定する必要はない）
      let ensuredRole;
      try {
        ensuredRole = await ensureAuthRole(interaction.guild);
        settings = ensuredRole.settings;
      } catch (err) {
        const errorId = await reportError('認証ロール自動セットアップ', err, {
          guild: interaction.guild,
          settings,
          details: interactionDetails(interaction),
        });
        return fail(
          `認証ロールを用意できませんでした。Botに「ロールの管理」権限があるか、管理者に確認してください（エラーID: ${errorId}）`,
        );
      }

      const member = await interaction.guild.members.fetch(interaction.user.id);
      if (member.roles.cache.has(settings.roleId)) {
        return fail('すでに認証済みです');
      }

      try {
        await member.roles.add(settings.roleId, 'Web認証完了');
      } catch (err) {
        const errorId = await reportError('認証ロール付与', err, {
          guild: interaction.guild,
          settings,
          details:
            `${interactionDetails(interaction)}\n` +
            `付与しようとしたロール: <@&${settings.roleId}> (${settings.roleId})`,
        });
        return fail(
          `ロールを付与できませんでした。Botのロール順位が認証ロールより上か、管理者に確認してください（エラーID: ${errorId}）`,
        );
      }
      usedNonces.add(payload.nonce);
      stats.recordAuthSuccess();

      // /計 で追加された認証追加ロールも全部付与する（失敗分は管理ログへ）。
      const failedExtraRoles = await kei.grantExtraRoles(member, settings);
      await interaction.reply({
        ephemeral: true,
        content:
          '✅ 認証完了！ロールを付与しました。' +
          (failedExtraRoles.length > 0
            ? `\n※ 追加ロールの一部（${failedExtraRoles.map((id) => `<@&${id}>`).join(' ')}）は付与できませんでした。管理者に確認してください。`
            : ''),
      });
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
    const errorId = await reportError('interaction処理', err, {
      guild: interaction.guild || null,
      settings: interaction.guildId ? getSettings(interaction.guildId) : null,
      details: interactionDetails(interaction),
    }).catch((reportErr) => {
      console.error('interactionエラーの報告に失敗:', reportErr);
      return null;
    });
    const content = `エラーが発生しました。管理者に連絡してください。${errorId ? `（エラーID: ${errorId}）` : ''}`;
    if (interaction.isRepliable()) {
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ ephemeral: true, content }).catch((replyErr) =>
          console.error('エラー応答の送信に失敗:', replyErr),
        );
      } else {
        await interaction.followUp({ ephemeral: true, content }).catch((replyErr) =>
          console.error('エラー応答（followUp）の送信に失敗:', replyErr),
        );
      }
    }
  }
});

startHttpServer({
  client,
  sendLog,
  onError: async (context, err) => {
    let guild = null;
    if (GUILD_ID) {
      guild = client.guilds.cache.get(GUILD_ID) || (await client.guilds.fetch(GUILD_ID).catch(() => null));
    }
    return reportError(context, err, { guild });
  },
});
// コマンド登録はログイン後（ready）に参加サーバー全部へ即時登録する
client.login(BOT_TOKEN).catch((err) => {
  console.error('起動エラー:', err);
  process.exit(1);
});
