'use strict';

/**
 * サイト（Webページ）から /計 の追加稼働データを送るための管理ページ。
 * ログインはBotオーナー、またはBot参加サーバーの管理者（Administrator権限）。
 * /計 の追加・削除はオーナー専用。Bot経由メッセージ送信は、ログインした本人が
 * 管理者／サーバーオーナーのサーバーにだけ送れる（他人のサーバーには送れない。
 * Botオーナーでも、自分が管理者でないサーバーには送れない）。
 * 送信前にスパム・大量メンション等の内容チェックと厳しめのレート制限を行う。
 *
 * - GET  /admin              : 管理ページ（スマホ向け日本語UI）
 * - POST /api/admin/login    : Discordアクセストークンをサーバー側で検証し、
 *                              OWNER_ID と一致した場合だけ短命セッションCookieを発行
 * - POST /api/admin/logout   : セッションCookieを消す
 * - GET  /api/admin/state    : Bot参加サーバー一覧・種類・追加済み一覧・
 *                              選択サーバーの認証/嵐対策/削除ログ設定（要セッション）
 * - POST /api/admin/guild-settings : サーバーごとの認証/嵐対策/削除ログ/ウェルカム設定を
 *                              即時反映＋Discord側バックアップ保存（要セッション。
 *                              管理者は自分のサーバーのみ、オーナーは全サーバー）
 * - POST /api/admin/entries  : /計 と同じデータを追加して即時稼働（要セッション）
 * - POST /api/admin/entries/delete : 追加データを取り除く（要セッション）
 * - POST /api/admin/message  : Bot経由でチャンネルへEmbedメッセージ送信（要セッション）
 * - GET  /api/admin/messages : チャンネルの直近メッセージ＋削除・編集履歴（要セッション、
 *                              ログイン者本人が管理者のサーバーのみ）
 * - POST /api/admin/reply    : 指定メッセージへBotがリプライ返信（要セッション、
 *                              送信者表示・内容チェック・レート制限は通常送信と同じ）
 * - GET  /api/admin/status   : Bot稼働状況（稼働中/経過時間/Ping/統計。要セッション。
 *                              直近エラーの詳細はオーナーのみ）
 * - GET  /runner             : コードファイル起動の専用ページ（オーナー専用。
 *                              Discord公式OAuthでオーナーID一致時のみ利用可）
 * - GET  /api/admin/scripts  : アップロード済みファイル一覧・ログ（オーナー専用）
 * - POST /api/admin/scripts/upload|run|stop|delete|publish|configure
 *       |ping|replace|code|update-code|restart|install|install-cancel
 *       |create-tts-bot（読み上げBotをトークン確認→作成→自動インストール
 *                              →自動起動までワンタップ。招待リンク付き）
 *                              （installはZip内package.json/requirements.txtの
 *                              依存パッケージをプロジェクトフォルダ内へ入れる）
 *                            : JS/Python/HTMLファイルの追加・起動・停止・削除・公開切替
 *                              （オーナー専用。src/scripts.js の安全対策付き。
 *                              公開は既定OFFで、明示的にONにした場合だけ公開URLで見られる）
 * - GET  /runner/app/<id>/   : 起動中Webアプリ/HTMLをオーナーだけが開けるURL
 * - GET  /app/<id>/          : 公開ONのWebアプリ/HTMLの公開URL（認証なし。
 *                              非公開・停止中は404。レート制限・CSP sandbox付き）
 *
 * Botの参加サーバー一覧（全サーバー）はオーナー専用。サーバー管理者には
 * 画面にもAPI応答（stateの ownerGuilds）にも出さない。
 *
 * ログインは Discord公式OAuth（scope=identify）。
 * リダイレクトURIは既存の /auth を再利用し（state=admin.<nonce>）、
 * /auth ページがトークンを /admin へ引き渡す。Developer Portalへの
 * 追加登録は不要。アクセストークンは保存せず、検証後に破棄する。
 * セッションは AUTH_SECRET で署名した短命トークン（既定30分）を
 * HttpOnly Cookie に入れる。変更系APIはカスタムヘッダ必須＋Origin確認で
 * CSRFを防ぐ。
 */

const crypto = require('crypto');
const zlib = require('zlib');
const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { getSettings, saveSettings, isOwnerId, ENV_SPECIFIED } = require('./settings');
const { ensureLogChannel } = require('./auto-setup');
const { syncConfigToDiscord } = require('./config-backup');
const { getMaintenance, setMaintenance, isStopped, maintenanceMessage } = require('./maintenance');
const { messageDetails, summarizeMessage } = require('./message-log');
const { getStats } = require('./stats');
const scriptsRunner = require('./scripts');
const { runnerPageHtml } = require('./runner');
const {
  KEI_TYPES,
  parseKeiEntry,
  entryKey,
  getKeiEntries,
  addKeiEntry,
  removeKeiEntry,
  formatKeiEntry,
  keiCounts,
} = require('./kei');

const SESSION_COOKIE = 'admin_session';
const SESSION_TTL_MS = 30 * 60 * 1000; // 30分
const LOGIN_RATE_LIMIT = 10; // 10分あたりのログイン試行上限（IPごと）
const loginAttempts = new Map();
const sendAttempts = new Map(); // ユーザーごとの送信レート制限
const SEND_RATE_LIMIT = 3; // 1分あたりの送信上限（ユーザーごと）。BotのBANリスク回避のため厳しめ
const recentSends = new Map(); // 同じ内容の連投防止: `${uid}:${guildId}` -> {hash, at}

const EFFECT_NOTES = {
  ng_word: 'この言葉を含むメッセージは削除されます。',
  keyword_response: 'キーワードを含むメッセージにBotが返信します。',
  allow_user: '嵐対策・スパム対策・新規垢対策の対象外になります。',
  allow_role: 'このロールの保持者はスパム対策の対象外になります。',
  block_user: '参加時にキック、メッセージ削除、認証拒否の対象になります。',
  extra_role: 'Web認証成功時にこのロールも付与されます。',
  join_role: 'サーバー参加時にこのロールが自動付与されます。',
  extra_log_channel: '管理ログがこのチャンネルにも送られます。',
};

// ---------- セッション（AUTH_SECRET署名・短命） ----------

function signSession(payloadPart, secret) {
  return crypto.createHmac('sha256', secret).update(`admin-session.${payloadPart}`).digest('base64url');
}

function issueSession(userId, secret, profile = {}) {
  const now = Date.now();
  const payload = {
    uid: String(userId),
    name: profile.name ? String(profile.name).slice(0, 64) : null,
    avatar: profile.avatar ? String(profile.avatar) : null,
    iat: now,
    exp: now + SESSION_TTL_MS,
    nonce: crypto.randomBytes(9).toString('base64url'),
  };
  const payloadPart = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${payloadPart}.${signSession(payloadPart, secret)}`;
}

function verifySession(token, secret) {
  if (!token || !secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadPart, signature] = parts;
  const expected = signSession(payloadPart, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload.uid || !payload.exp || Date.now() > payload.exp) return null;
  // オーナーかどうかは各APIで判定する（サーバー管理者もログインできるため）
  return payload;
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return cookies;
}

function sessionCookieHeader(req, value, maxAgeSeconds) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
  return [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
    secure ? 'Secure' : null,
  ].filter(Boolean).join('; ');
}

function currentSession(req) {
  return verifySession(parseCookies(req)[SESSION_COOKIE], process.env.AUTH_SECRET);
}

// ---------- 共通ヘルパー ----------

function sendAdminJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  const accept = String((res.req && res.req.headers['accept-encoding']) || '');
  // ログ付き一覧など大きな応答はgzipで転送量を減らす。
  // 同期圧縮でイベントループ（Bot本体・プロキシ）を止めないよう非同期で行い、
  // 圧縮レベルも速度寄りにする（一覧の自動更新で頻繁に呼ばれるため）
  if (body.length > 4096 && /\bgzip\b/.test(accept)) {
    zlib.gzip(body, { level: 3 }, (err, gz) => {
      if (res.writableEnded || res.destroyed) return;
      if (err) {
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(body),
          ...extraHeaders,
        });
        res.end(body);
        return;
      }
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Encoding': 'gzip',
        'Content-Length': gz.length,
        Vary: 'Accept-Encoding',
        ...extraHeaders,
      });
      res.end(gz);
    });
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

// ページHTMLはCLIENT_ID以外変わらないので、生成結果・gzip・ETagを使い回す
const pageCache = new Map();
function sendPageHtml(req, res, html) {
  let cached = pageCache.get(html);
  if (!cached) {
    if (pageCache.size > 4) pageCache.clear();
    cached = {
      etag: `W/"${crypto.createHash('sha256').update(html).digest('hex').slice(0, 32)}"`,
      gz: zlib.gzipSync(html, { level: 6 }),
    };
    pageCache.set(html, cached);
  }
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    ETag: cached.etag,
    Vary: 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (req.headers['if-none-match'] === cached.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    res.writeHead(200, {
      ...headers, 'Content-Encoding': 'gzip', 'Content-Length': cached.gz.length,
    });
    res.end(req.method === 'HEAD' ? undefined : cached.gz);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': Buffer.byteLength(html) });
  res.end(req.method === 'HEAD' ? undefined : html);
}

function readJsonBody(req, maxBytes = 20000) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > maxBytes) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        resolve(null);
      }
    });
    req.on('error', reject);
  });
}

/** 変更系APIのCSRF対策: カスタムヘッダ必須＋Originがあればホスト一致を確認 */
function csrfOk(req) {
  if (req.headers['x-admin-request'] !== '1') return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function loginRateLimited(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
    .split(',')[0].trim();
  const now = Date.now();
  const windowStart = now - 10 * 60 * 1000;
  if (loginAttempts.size > 2000) {
    for (const [k, list] of loginAttempts) {
      if (!list.length || list[list.length - 1] <= windowStart) loginAttempts.delete(k);
    }
  }
  const attempts = (loginAttempts.get(ip) || []).filter((t) => t > windowStart);
  attempts.push(now);
  loginAttempts.set(ip, attempts);
  return attempts.length > LOGIN_RATE_LIMIT;
}

function guildList(client) {
  if (!client || !client.guilds) return [];
  return [...client.guilds.cache.values()]
    .map((guild) => ({
      id: guild.id,
      name: guild.name,
      memberCount: guild.memberCount || null,
      icon: guild.iconURL ? guild.iconURL({ size: 64 }) : null,
      joinedAt: guild.joinedAt ? new Date(guild.joinedAt).toISOString() : null,
      ownerId: guild.ownerId || null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ja'));
}

function avatarUrl(userId, avatarHash) {
  if (avatarHash) return `https://cdn.discordapp.com/avatars/${userId}/${avatarHash}.png?size=128`;
  let index = 0;
  try { index = Number((BigInt(userId) >> 22n) % 6n); } catch { index = 0; }
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

/** そのユーザーが管理者（Administrator）であるBot参加サーバーのID一覧 */
async function adminGuildIds(client, userId) {
  if (!client || !client.guilds) return [];
  // サーバーごとに並行確認（キャッシュ優先）して待ち時間を減らす
  const checks = await Promise.all([...client.guilds.cache.values()].map(async (guild) => {
    if (guild.ownerId === String(userId)) return guild.id;
    const member = guild.members.cache.get(String(userId))
      || await guild.members.fetch(String(userId)).catch(() => null);
    return member && member.permissions
      && member.permissions.has(PermissionFlagsBits.Administrator) ? guild.id : null;
  }));
  return checks.filter(Boolean);
}

async function canManageGuild(client, guild, userId) {
  // Botオーナーでも例外なし。ログインした本人が管理者／サーバーオーナーの
  // サーバーにだけ送信できる（他人のサーバーへの送信を防ぐ）。
  if (!guild) return false;
  if (guild.ownerId === String(userId)) return true;
  const member = guild.members.cache.get(String(userId))
    || await guild.members.fetch(String(userId)).catch(() => null);
  return Boolean(member && member.permissions
    && member.permissions.has(PermissionFlagsBits.Administrator));
}

function sendRateLimited(userId) {
  // 実際に送信できた分だけ数える（ブロックされた試行で枠を消費しない）
  const now = Date.now();
  const attempts = (sendAttempts.get(String(userId)) || []).filter((t) => t > now - 60 * 1000);
  sendAttempts.set(String(userId), attempts);
  return attempts.length >= SEND_RATE_LIMIT;
}

function recordSend(userId) {
  const attempts = sendAttempts.get(String(userId)) || [];
  attempts.push(Date.now());
  sendAttempts.set(String(userId), attempts);
}

/**
 * BotがBANされるリスクのある発言を通さないための送信前チェック。
 * 問題があれば理由の配列、なければ空配列を返す。
 */
function checkMessageContent(text, settings) {
  const reasons = [];
  const content = String(text || '');
  const lower = content.toLowerCase();

  // 大量メンション・全体メンション
  if (/@everyone|@here/.test(lower)) {
    reasons.push('@everyone / @here は使えません（全体メンションはBotのBANリスクがあるため）');
  }
  const mentions = content.match(/<@!?\d+>|<@&\d+>/g) || [];
  if (mentions.length > 5) reasons.push(`メンションが多すぎます（${mentions.length}件・上限5件）`);

  // URL大量・招待リンク連投
  const urls = content.match(/https?:\/\/[^\s<>()]+/gi) || [];
  if (urls.length > 5) reasons.push(`URLが多すぎます（${urls.length}件・上限5件）`);
  const invites = content.match(/(?:discord\.gg|discord(?:app)?\.com\/invite)\/[\w-]+/gi) || [];
  if (invites.length >= 2) reasons.push('招待リンクの連投はできません（1件まで）');
  const urlCounts = {};
  for (const url of urls) urlCounts[url] = (urlCounts[url] || 0) + 1;
  if (Object.values(urlCounts).some((count) => count >= 3)) {
    reasons.push('同じURLの繰り返しはできません');
  }

  // 禁止ワード（/計 の禁止ワード＋詐欺系の定型句）
  const ngWords = settings
    ? getKeiEntries(settings).filter((entry) => entry.type === 'ng_word').map((entry) => entry.value)
    : [];
  const builtinNg = ['無料で稼げる', '簡単に稼げる', '副業で月', 'nitro無料', 'free nitro', 'steam gift', 'ギフトコード配布'];
  const hitNg = [...ngWords, ...builtinNg].find((word) => word && lower.includes(String(word).toLowerCase()));
  if (hitNg) reasons.push(`禁止ワード「${hitNg}」が含まれています`);

  // スパム的な繰り返し
  if (/(.)\1{29,}/.test(content)) reasons.push('同じ文字の繰り返しが多すぎます');
  const lines = content.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const lineCounts = {};
  for (const line of lines) lineCounts[line] = (lineCounts[line] || 0) + 1;
  if (Object.values(lineCounts).some((count) => count >= 5)) {
    reasons.push('同じ行の繰り返しが多すぎます');
  }
  const zeroWidth = (content.match(/[\u200b-\u200f\ufeff]/g) || []).length;
  if (zeroWidth > 10) reasons.push('見えない文字が多すぎます');

  return reasons;
}

function entryLabel(guild, entry) {
  if (entry.type === 'keyword_response') return `「${entry.keyword}」→「${entry.response}」`;
  if (entry.type === 'ng_word') return `「${entry.value}」`;
  if (entry.type === 'allow_user' || entry.type === 'block_user') {
    const member = guild && guild.members.cache.get(entry.value);
    const user = member ? member.user : null;
    return user ? `${user.tag}（${entry.value}）` : `ユーザーID: ${entry.value}`;
  }
  if (entry.type === 'extra_log_channel') {
    const channel = guild && guild.channels.cache.get(entry.value);
    return channel ? `#${channel.name}（${entry.value}）` : `チャンネルID: ${entry.value}`;
  }
  const role = guild && guild.roles.cache.get(entry.value);
  return role ? `@${role.name}（${entry.value}）` : `ロールID: ${entry.value}`;
}


// ---------- サーバーごとの設定（認証・嵐対策・削除ログ・ウェルカム） ----------
// 管理ページから表示・変更できる項目。変更は saveSettings で即時反映され、
// Discord側バックアップ（管理ログのピン留め）にも保存される。
// 管理者は自分の管理サーバーのみ、オーナーは全サーバーを変更できる。
const GUILD_SETTING_FIELDS = [
  'roleId', 'roleName', 'logChannelId', 'minAccountAgeDays',
  'raidEnabled', 'raidJoinThreshold', 'raidWindowSeconds', 'raidDurationMinutes',
  'raidAutoKickNewAccounts', 'raidSpamEnabled',
  'spamMessageLimit', 'spamWindowSeconds', 'spamMentionLimit', 'spamTimeoutMinutes',
  'messageLogEnabled', 'messageLogChannelId',
  'welcomeEnabled', 'welcomeChannelId', 'welcomeMessage',
];
const GUILD_SETTING_BOOLS = new Set([
  'raidEnabled', 'raidAutoKickNewAccounts', 'raidSpamEnabled',
  'messageLogEnabled', 'welcomeEnabled',
]);
// 数値項目の範囲（Discordコマンド側の範囲と揃える）
const GUILD_SETTING_NUMBERS = {
  minAccountAgeDays: [0, 365, 'アカウント年齢しきい値（日）'],
  raidJoinThreshold: [2, 500, '嵐対策の参加人数しきい値'],
  raidWindowSeconds: [5, 3600, '嵐対策の時間窓（秒）'],
  raidDurationMinutes: [1, 1440, '嵐モードの継続時間（分）'],
  spamMessageLimit: [2, 100, 'スパム判定のメッセージ数'],
  spamWindowSeconds: [1, 300, 'スパム判定の時間窓（秒）'],
  spamMentionLimit: [1, 50, 'スパム判定のメンション数'],
  spamTimeoutMinutes: [1, 40320, 'スパム時のタイムアウト（分）'],
};
const GUILD_SETTING_CHANNELS = {
  logChannelId: 'ログチャンネル',
  messageLogChannelId: '削除ログの記録先',
  welcomeChannelId: 'ウェルカムチャンネル',
};

function guildSettingsPayload(guild, settings) {
  if (!guild || !settings) return null;
  const values = {};
  for (const field of GUILD_SETTING_FIELDS) {
    values[field] = settings[field] === undefined ? null : settings[field];
  }
  const warnings = [];
  const role = settings.roleId && guild.roles.cache
    ? guild.roles.cache.get(settings.roleId) : null;
  if (settings.roleId && !role) {
    warnings.push('認証ロールが見つかりません（削除された可能性があります）。選び直すか、空にして自動作成に戻してください。');
  } else if (role && role.managed) {
    warnings.push('認証ロールはBot・連携サービス専用ロールのため付与できません。別のロールを選んでください。');
  } else if (role) {
    const me = guild.members && guild.members.me;
    const myTop = me && me.roles && me.roles.highest;
    if (myTop && typeof myTop.position === 'number' && typeof role.position === 'number'
      && myTop.position <= role.position) {
      warnings.push('Botのロールが認証ロールより下にあるため付与できません。Discordのロール一覧でBotのロールを認証ロールより上へ移動してください。');
    }
  }
  for (const [field, label] of Object.entries(GUILD_SETTING_CHANNELS)) {
    const channelId = settings[field];
    if (!channelId) continue;
    const channel = guild.channels.cache ? guild.channels.cache.get(channelId) : null;
    if (!channel) {
      warnings.push(`${label}が見つかりません（削除された可能性があります）。選び直してください。`);
    } else {
      const me = guild.members && guild.members.me;
      const perms = me && channel.permissionsFor ? channel.permissionsFor(me) : null;
      if (perms && !perms.has([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
      ])) {
        warnings.push(`${label}でBotに「チャンネルを見る／メッセージを送信／埋め込みリンク」権限がありません。`);
      }
    }
  }
  return {
    guildId: guild.id,
    values,
    // 環境変数で固定中の項目（画面では変更不可として表示する）
    envLocked: GUILD_SETTING_FIELDS.filter((field) => ENV_SPECIFIED.has(field)),
    coreUpdatedAt: settings.coreUpdatedAt || null,
    warnings,
  };
}

async function fetchGuildRole(guild, roleId) {
  if (guild.roles.cache && guild.roles.cache.get(roleId)) return guild.roles.cache.get(roleId);
  if (guild.roles.fetch) return guild.roles.fetch(roleId).catch(() => null);
  return null;
}

async function fetchGuildChannel(guild, channelId) {
  if (guild.channels.cache && guild.channels.cache.get(channelId)) {
    return guild.channels.cache.get(channelId);
  }
  if (guild.channels.fetch) return guild.channels.fetch(channelId).catch(() => null);
  return null;
}

/**
 * 入力された設定を検証して保存用パッチに変換する。
 * 戻り値: { patch } / { error }
 */
async function parseGuildSettingsPatch(guild, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: '設定の形式が正しくありません' };
  }
  const patch = {};
  for (const field of GUILD_SETTING_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(input, field)) continue;
    const raw = input[field];
    if (ENV_SPECIFIED.has(field)) {
      const current = getSettings(guild.id)[field];
      const same = String(raw ?? '') === String(current ?? '');
      if (!same) {
        return { error: `「${field}」はRenderの環境変数で固定されているため、管理ページからは変更できません（環境変数を変更してください）` };
      }
      continue;
    }
    if (GUILD_SETTING_BOOLS.has(field)) {
      if (typeof raw !== 'boolean') return { error: `「${field}」はON/OFFで指定してください` };
      patch[field] = raw;
    } else if (GUILD_SETTING_NUMBERS[field]) {
      const [min, max, label] = GUILD_SETTING_NUMBERS[field];
      const value = Number(raw);
      if (!Number.isInteger(value) || value < min || value > max) {
        return { error: `${label}は${min}〜${max}の整数で指定してください` };
      }
      patch[field] = value;
    } else if (field === 'roleId') {
      const roleId = String(raw ?? '').trim();
      if (!roleId) {
        // 空 = 自動作成に戻す（次回パネル/認証時に「認証済み」等を作り直す）
        patch.roleId = null;
        patch.roleAutoCreated = false;
      } else {
        if (!/^\d{17,20}$/.test(roleId)) return { error: '認証ロールの形式が正しくありません' };
        const role = await fetchGuildRole(guild, roleId);
        if (!role) return { error: 'その認証ロールがこのサーバーに見つかりません' };
        if (role.id === guild.id) return { error: '@everyone は認証ロールに指定できません' };
        if (role.managed) return { error: 'Botや連携サービス専用のロールは認証ロールに指定できません' };
        const me = guild.members && guild.members.me;
        const myTop = me && me.roles && me.roles.highest;
        if (myTop && typeof myTop.position === 'number' && typeof role.position === 'number'
          && myTop.position <= role.position) {
          return { error: 'Botのロールがそのロールより下にあるため付与できません。Discordのロール一覧でBotのロールを上へ移動してから選び直してください' };
        }
        patch.roleId = role.id;
        patch.roleName = role.name;
        patch.roleAutoCreated = false;
      }
    } else if (GUILD_SETTING_CHANNELS[field]) {
      const label = GUILD_SETTING_CHANNELS[field];
      const channelId = String(raw ?? '').trim();
      if (!channelId) {
        patch[field] = null;
        if (field === 'logChannelId') patch.logChannelName = null;
        if (field === 'messageLogChannelId') patch.messageLogChannelName = null;
      } else {
        if (!/^\d{17,20}$/.test(channelId)) return { error: `${label}の形式が正しくありません` };
        const channel = await fetchGuildChannel(guild, channelId);
        if (!channel || !(channel.isTextBased && channel.isTextBased())
          || typeof channel.send !== 'function') {
          return { error: `その${label}（テキストチャンネル）がこのサーバーに見つかりません` };
        }
        const me = guild.members && guild.members.me;
        const perms = me && channel.permissionsFor ? channel.permissionsFor(me) : null;
        if (perms && !perms.has([
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
        ])) {
          return { error: `${label}でBotに「チャンネルを見る／メッセージを送信／埋め込みリンク」権限がありません。権限を付けてから選び直してください` };
        }
        patch[field] = channel.id;
        if (field === 'logChannelId') patch.logChannelName = channel.name;
        if (field === 'messageLogChannelId') patch.messageLogChannelName = channel.name;
      }
    } else if (field === 'roleName') {
      const name = String(raw ?? '').trim();
      if (!name || name.length > 100) return { error: '自動作成する認証ロール名は1〜100文字で指定してください' };
      patch.roleName = name;
    } else if (field === 'welcomeMessage') {
      const message = String(raw ?? '').trim();
      if (message.length > 1000) return { error: 'ウェルカムメッセージは1000文字以内で指定してください' };
      patch.welcomeMessage = message || null;
    }
  }
  if (Object.keys(patch).length === 0) return { error: '変更する設定がありません' };
  return { patch };
}

async function handleGuildSettings(req, res, deps) {
  if (!csrfOk(req)) return sendAdminJson(res, 403, { ok: false, error: '不正なリクエストです' });
  const session = requireSession(req, res);
  if (!session) return undefined;
  const parsed = await readJsonBody(req);
  if (!parsed) return sendAdminJson(res, 400, { ok: false, error: 'リクエスト形式が正しくありません' });
  const guild = deps.client ? deps.client.guilds.cache.get(String(parsed.guildId || '')) : null;
  if (!guild) return sendAdminJson(res, 400, { ok: false, error: 'サーバーを選んでください（Botが参加しているサーバーのみ）' });
  // 管理者は自分のサーバーのみ、オーナーは全サーバー（権限は変更のたびに再確認）
  if (!isOwnerId(session.uid) && !await canManageGuild(deps.client, guild, session.uid)) {
    return sendAdminJson(res, 403, {
      ok: false,
      error: 'このサーバーの設定は、あなたが管理者（Administrator）またはサーバーオーナーの場合だけ変更できます',
    });
  }
  const { patch, error } = await parseGuildSettingsPatch(guild, parsed.settings);
  if (error) return sendAdminJson(res, 400, { ok: false, error });

  const before = getSettings(guild.id);
  const changed = Object.keys(patch).filter(
    (field) => String(before[field] ?? '') !== String(patch[field] ?? ''),
  );
  const settings = saveSettings(guild.id, patch); // 即時反映

  // Discord側バックアップ（管理ログのピン留め）へ保存する。
  // ログチャンネルを空に戻した場合は自動検出・自動作成してそこへ保存する。
  let backup = { synced: false, reason: 'not-run' };
  try {
    if (deps.syncGuildConfig) {
      await deps.syncGuildConfig(guild);
      backup = { synced: true, scheduled: true };
    } else {
      const ensured = await ensureLogChannel(guild).catch(() => null);
      backup = await syncConfigToDiscord(guild, ensured && ensured.channel);
    }
  } catch (err) {
    backup = { synced: false, reason: 'error' };
    console.warn(`管理ページからの設定バックアップ保存失敗: guild=${guild.id}`, err.message);
  }

  if (deps.sendLog) {
    await deps.sendLog(
      guild,
      getSettings(guild.id),
      new EmbedBuilder()
        .setTitle('⚙️ サーバー設定を変更（管理ページから）')
        .setColor(0x5865f2)
        .setDescription(
          `実行: <@${session.uid}>（${session.name || '管理者'}）\n`
          + `変更項目: ${changed.length ? changed.join('、') : 'なし（同じ値で保存）'}\n`
          + `Discord側バックアップ: ${backup.synced ? '保存済み' : '保存できませんでした（管理ログの権限を確認）'}`,
        )
        .setTimestamp(),
    ).catch((err) => console.error('設定変更のログ送信に失敗:', err));
  }

  const adminIds = await adminGuildIds(deps.client, session.uid);
  return sendAdminJson(res, 200, {
    ok: true,
    message: backup.synced
      ? '✅ 設定を保存して即時反映しました。Discord側バックアップにも保存済みなので、再デプロイしても変わりません。'
      : '✅ 設定を保存して即時反映しました。ただしDiscord側バックアップへ保存できませんでした。Botに管理ログへの送信・ピン留め権限があるか確認してください。',
    changed,
    backup: { synced: Boolean(backup.synced), reason: backup.reason || null },
    guildSettings: guildSettingsPayload(guild, getSettings(guild.id)),
    state: statePayload(deps.client, guild.id, {
      ...session,
      sendGuilds: adminIds,
      ...(!isOwnerId(session.uid) ? { guilds: adminIds } : {}),
    }),
  });
}

function statePayload(client, guildId, session = null) {
  const owner = session ? isOwnerId(session.uid) : true;
  const allowed = session && Array.isArray(session.guilds) ? new Set(session.guilds) : null;
  const allGuilds = guildList(client);
  const guilds = allGuilds
    .filter((g) => owner || !allowed || allowed.has(g.id))
    // 参加日・サーバーオーナー等の詳細はオーナー以外へ返さない
    .map((g) => (owner ? g : { id: g.id, name: g.name, memberCount: g.memberCount, icon: g.icon }));
  // guildId未指定・不正な場合は先頭サーバーを既定選択にする。
  // これをしないと初回表示でチャンネル/ロールが空になり、画面側も
  // 未描画のselectへ値を入れようとして読み込みを繰り返してしまう。
  const selectedGuildId = guildId && guilds.some((g) => g.id === guildId)
    ? guildId
    : (guilds[0] ? guilds[0].id : null);
  const guild = selectedGuildId && client
    ? client.guilds.cache.get(selectedGuildId) : null;
  const settings = guild ? getSettings(guild.id) : null;
  const entries = owner && settings ? getKeiEntries(settings) : [];
  const typeName = (value) => {
    const type = KEI_TYPES.find((t) => t.value === value);
    return type ? type.name : value;
  };
  return {
    ok: true,
    isOwner: owner,
    user: session ? { id: session.uid, name: session.name || null } : null,
    guilds,
    guildId: guild ? guild.id : null,
    types: KEI_TYPES.map((type) => ({
      value: type.value,
      name: type.name,
      kind: type.kind,
      hint: type.hint,
      effect: EFFECT_NOTES[type.value] || '',
    })),
    roles: guild
      ? [...guild.roles.cache.values()]
          .filter((role) => role.id !== guild.id)
          .map((role) => ({ id: role.id, name: role.name, managed: Boolean(role.managed) }))
          .sort((a, b) => a.name.localeCompare(b.name, 'ja'))
      : [],
    channels: guild
      ? [...guild.channels.cache.values()]
          .filter((channel) => channel.isTextBased && channel.isTextBased()
            && typeof channel.send === 'function')
          .map((channel) => {
            const me = guild.members.me;
            const perms = me && channel.permissionsFor ? channel.permissionsFor(me) : null;
            const canSend = !perms || perms.has([
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.SendMessages,
              PermissionFlagsBits.EmbedLinks,
            ]);
            const canRead = !perms || perms.has([
              PermissionFlagsBits.ViewChannel,
              PermissionFlagsBits.ReadMessageHistory,
            ]);
            const parent = channel.parent && channel.parent.name ? `${channel.parent.name} / ` : '';
            return { id: channel.id, name: `${parent}#${channel.name}`, canSend, canRead };
          })
          .sort((a, b) => a.name.localeCompare(b.name, 'ja'))
      : [],
    entries: entries.map((entry) => ({
      id: entry.id,
      type: entry.type,
      typeName: typeName(entry.type),
      value: entry.value,
      label: entryLabel(guild, entry),
      addedAt: entry.addedAt || null,
    })),
    // Bot経由メッセージを送れるサーバー（ログイン者本人が管理者のものだけ）
    sendableGuildIds: session && Array.isArray(session.sendGuilds) ? session.sendGuilds : [],
    // Botの参加サーバー一覧はオーナー専用。オーナー以外にはキー自体を返さない
    ...(owner ? {
      ownerGuilds: allGuilds,
      ownerGuildTotals: {
        guildCount: allGuilds.length,
        memberCount: allGuilds.reduce((sum, g) => sum + (g.memberCount || 0), 0),
      },
    } : {}),
    maintenance: getMaintenance(),
    // 選択サーバーの認証・嵐対策・削除ログ等の設定（表示・変更用）
    guildSettings: guild ? guildSettingsPayload(guild, settings) : null,
    // 選択肢が空のときに画面へ理由を出すための情報
    botGuildCount: client && client.guilds ? client.guilds.cache.size : 0,
    counts: keiCounts(entries),
    total: entries.length,
  };
}

// ---------- APIハンドラ ----------

async function handleLogin(req, res, deps = {}) {
  if (!csrfOk(req)) return sendAdminJson(res, 403, { ok: false, error: '不正なリクエストです' });
  if (loginRateLimited(req)) {
    return sendAdminJson(res, 429, { ok: false, error: 'ログイン試行が多すぎます。少し待ってから再度お試しください' });
  }
  const parsed = await readJsonBody(req);
  const accessToken = parsed && parsed.access_token;
  if (!accessToken) return sendAdminJson(res, 400, { ok: false, error: 'アクセストークンがありません' });
  if (!process.env.AUTH_SECRET) {
    return sendAdminJson(res, 500, { ok: false, error: 'サーバー側の秘密鍵（AUTH_SECRET）が未設定です' });
  }

  // Discord公式APIでトークンの持ち主を確認する（トークンは保存しない）
  const meRes = await fetch('https://discord.com/api/users/@me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!meRes.ok) {
    const detail = await meRes.text().catch(() => '');
    console.warn(`管理ページログイン確認失敗: status=${meRes.status} body=${detail.slice(0, 300)}`);
    return sendAdminJson(res, 401, { ok: false, error: 'Discord認証の確認に失敗しました' });
  }
  const me = await meRes.json();
  const owner = isOwnerId(me.id);
  const adminGuilds = owner ? [] : await adminGuildIds(deps.client, me.id);
  if (!owner && adminGuilds.length === 0) {
    console.warn(`管理ページへの権限なしログイン試行を拒否: user=${me.id}`);
    return sendAdminJson(res, 403, {
      ok: false,
      error: 'このページはBotオーナーと、Botが参加しているサーバーの管理者だけが使えます',
    });
  }

  const displayName = me.global_name || me.username;
  const session = issueSession(me.id, process.env.AUTH_SECRET, {
    name: displayName, avatar: me.avatar || null,
  });
  // 管理者サーバー一覧はセッション発行直後のstate取得でも使うため、
  // 署名済みセッションとは別に、ログイン応答で返すだけにする（権限は送信時に再確認）
  return sendAdminJson(
    res,
    200,
    { ok: true, username: displayName, avatar: me.avatar || null, id: me.id, isOwner: owner },
    { 'Set-Cookie': sessionCookieHeader(req, session, Math.floor(SESSION_TTL_MS / 1000)) },
  );
}

function handleLogout(req, res) {
  if (!csrfOk(req)) return sendAdminJson(res, 403, { ok: false, error: '不正なリクエストです' });
  return sendAdminJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookieHeader(req, '', 0) });
}

function requireSession(req, res) {
  const session = currentSession(req);
  if (!session) {
    sendAdminJson(res, 401, { ok: false, error: 'ログインが必要です（セッション切れの場合は再ログインしてください）' });
    return null;
  }
  return session;
}

/** /計 コマンドと同じ実在確認・安全チェック */
async function validateTarget(client, guild, parsed) {
  const type = parsed.type;
  const targetId = parsed.entry.value;
  if (type.kind === 'user') {
    if (type.value === 'block_user' && isOwnerId(targetId)) {
      return 'オーナーは禁止ユーザーに追加できません。';
    }
    const user = await client.users.fetch(targetId).catch(() => null);
    if (!user) return 'そのユーザーが見つかりません。IDを確認してください。';
  } else if (type.kind === 'role') {
    const role = await guild.roles.fetch(targetId).catch(() => null);
    if (!role) return 'そのロールがこのサーバーに見つかりません。';
    if (role.id === guild.id) return '@everyone は追加できません。';
    if ((type.value === 'extra_role' || type.value === 'join_role') && role.managed) {
      return 'Botや連携サービス専用のロールは付与用に追加できません。';
    }
  } else if (type.kind === 'channel') {
    const channel = await guild.channels.fetch(targetId).catch(() => null);
    if (!channel || !channel.isTextBased()) return 'そのテキストチャンネルがこのサーバーに見つかりません。';
  }
  return null;
}

async function handleAddEntry(req, res, deps) {
  if (!csrfOk(req)) return sendAdminJson(res, 403, { ok: false, error: '不正なリクエストです' });
  const session = requireSession(req, res);
  if (!session) return undefined;
  if (!isOwnerId(session.uid)) {
    return sendAdminJson(res, 403, { ok: false, error: '/計 の追加はBotオーナー専用です' });
  }
  const parsed = await readJsonBody(req);
  if (!parsed) return sendAdminJson(res, 400, { ok: false, error: 'リクエスト形式が正しくありません' });

  const guild = deps.client ? deps.client.guilds.cache.get(String(parsed.guildId || '')) : null;
  if (!guild) return sendAdminJson(res, 400, { ok: false, error: 'サーバーを選んでください（Botが参加しているサーバーのみ）' });

  const entry = parseKeiEntry(String(parsed.type || ''), String(parsed.value ?? ''));
  if (!entry.ok) return sendAdminJson(res, 400, { ok: false, error: entry.error });

  const validationError = await validateTarget(deps.client, guild, entry);
  if (validationError) return sendAdminJson(res, 400, { ok: false, error: validationError });

  const result = addKeiEntry(guild.id, entry, session.uid);
  const effect = EFFECT_NOTES[entry.type.value] || '';
  if (result.added && deps.sendLog) {
    await deps.sendLog(
      guild,
      result.settings,
      new EmbedBuilder()
        .setTitle('🧮 /計 データ追加・稼働開始（サイトから）')
        .setColor(0x57f287)
        .setDescription(
          `実行: <@${session.uid}>（管理ページ）\n追加: ${formatKeiEntry(result.entry)}\n${effect}\n合計（計）: ${result.entries.length}件`)
        .setTimestamp(),
    ).catch((err) => console.error('管理ページ追加のログ送信に失敗:', err));
  }
  return sendAdminJson(res, 200, {
    ok: true,
    added: result.added,
    message: result.added
      ? `✅ 追加して稼働開始しました: ${entryLabel(guild, result.entry)}`
      : 'すでに稼働中です（重複のため追加していません）',
    effect,
    state: statePayload(deps.client, guild.id, { ...session, sendGuilds: await adminGuildIds(deps.client, session.uid) }),
  });
}

async function handleDeleteEntry(req, res, deps) {
  if (!csrfOk(req)) return sendAdminJson(res, 403, { ok: false, error: '不正なリクエストです' });
  const session = requireSession(req, res);
  if (!session) return undefined;
  if (!isOwnerId(session.uid)) {
    return sendAdminJson(res, 403, { ok: false, error: '/計 の削除はBotオーナー専用です' });
  }
  const parsed = await readJsonBody(req);
  if (!parsed) return sendAdminJson(res, 400, { ok: false, error: 'リクエスト形式が正しくありません' });

  const guild = deps.client ? deps.client.guilds.cache.get(String(parsed.guildId || '')) : null;
  if (!guild) return sendAdminJson(res, 400, { ok: false, error: 'サーバーを選んでください' });

  const settings = getSettings(guild.id);
  const target = getKeiEntries(settings).find((entry) => Number(entry.id) === Number(parsed.entryId));
  if (!target) return sendAdminJson(res, 404, { ok: false, error: 'その追加データは見つかりませんでした' });

  const result = removeKeiEntry(guild.id, { key: entryKey(target) });
  if (result.removed && deps.sendLog) {
    await deps.sendLog(
      guild,
      result.settings,
      new EmbedBuilder()
        .setTitle('🧮 /計 追加データを削除（サイトから）')
        .setColor(0xfee75c)
        .setDescription(
          `実行: <@${session.uid}>（管理ページ）\n削除: ${formatKeiEntry(result.entry)}\n残りの合計（計）: ${result.entries.length}件`)
        .setTimestamp(),
    ).catch((err) => console.error('管理ページ削除のログ送信に失敗:', err));
  }
  return sendAdminJson(res, 200, {
    ok: true,
    removed: result.removed,
    message: result.removed ? `🗑️ 削除しました: ${entryLabel(guild, target)}` : 'その追加データは見つかりませんでした',
    state: statePayload(deps.client, guild.id, { ...session, sendGuilds: await adminGuildIds(deps.client, session.uid) }),
  });
}

async function handleSendMessage(req, res, deps, options = {}) {
  if (!csrfOk(req)) return sendAdminJson(res, 403, { ok: false, error: '不正なリクエストです' });
  const session = requireSession(req, res);
  if (!session) return undefined;
  if (sendRateLimited(session.uid)) {
    return sendAdminJson(res, 429, { ok: false, error: '送信が多すぎます（1分に3回まで）。1分ほど待ってから再度お試しください' });
  }
  if (isStopped('messageSend') && !isOwnerId(session.uid)) {
    return sendAdminJson(res, 503, { ok: false, error: maintenanceMessage() });
  }
  const parsed = await readJsonBody(req);
  if (!parsed) return sendAdminJson(res, 400, { ok: false, error: 'リクエスト形式が正しくありません' });

  const guild = deps.client ? deps.client.guilds.cache.get(String(parsed.guildId || '')) : null;
  if (!guild) return sendAdminJson(res, 400, { ok: false, error: 'サーバーを選んでください（Botが参加しているサーバーのみ）' });
  if (!await canManageGuild(deps.client, guild, session.uid)) {
    return sendAdminJson(res, 403, {
      ok: false,
      error: 'あなたが管理者（Administrator）またはサーバーオーナーのサーバーにだけ送信できます。他人のサーバーには送れません。',
    });
  }

  const channel = guild.channels.cache.get(String(parsed.channelId || ''))
    || await guild.channels.fetch(String(parsed.channelId || '')).catch(() => null);
  if (!channel || !channel.isTextBased() || typeof channel.send !== 'function') {
    return sendAdminJson(res, 400, { ok: false, error: '送信先チャンネルを選んでください' });
  }
  const me = guild.members.me;
  const perms = me && channel.permissionsFor ? channel.permissionsFor(me) : null;
  if (perms && !perms.has([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
  ])) {
    return sendAdminJson(res, 403, {
      ok: false,
      error: 'Botにそのチャンネルへの送信権限がありません（チャンネルを見る／メッセージを送信／埋め込みリンクを確認してください）',
    });
  }

  const content = String(parsed.content || '').trim();
  const title = String(parsed.title || '').trim();
  if (!content) return sendAdminJson(res, 400, { ok: false, error: 'メッセージ本文を入力してください' });
  if (content.length > 4000) return sendAdminJson(res, 400, { ok: false, error: '本文は4000文字以内にしてください' });
  if (title.length > 256) return sendAdminJson(res, 400, { ok: false, error: 'タイトルは256文字以内にしてください' });
  const allowMentions = parsed.allowMentions === true;

  // 送信前チェック（BANリスクのある発言を通さない）
  const contentReasons = checkMessageContent(`${title}\n${content}`, getSettings(guild.id));
  if (contentReasons.length > 0) {
    return sendAdminJson(res, 400, {
      ok: false,
      error: `送信できませんでした:\n・${contentReasons.join('\n・')}`,
    });
  }
  // リプライ返信の場合: 返信先メッセージがこのチャンネルに実在するか確認
  const replyToMessageId = parsed.replyToMessageId ? String(parsed.replyToMessageId) : null;
  if (options.requireReply && !replyToMessageId) {
    return sendAdminJson(res, 400, { ok: false, error: '返信先メッセージを選んでください' });
  }
  let replyTarget = null;
  if (replyToMessageId) {
    if (!/^\d{17,20}$/.test(replyToMessageId) || !channel.messages
      || typeof channel.messages.fetch !== 'function') {
      return sendAdminJson(res, 400, { ok: false, error: '返信先メッセージが正しくありません' });
    }
    replyTarget = await channel.messages.fetch(replyToMessageId).catch(() => null);
    if (!replyTarget) {
      return sendAdminJson(res, 404, {
        ok: false,
        error: '返信先のメッセージが見つかりませんでした（削除された可能性があります）。ログを更新してください。',
      });
    }
  }

  // 同じ内容の連投防止（5分以内・同じサーバー。返信先が違えば別扱い）
  const sendHash = crypto.createHash('sha256')
    .update(`${title}\n${content}\n${replyToMessageId || ''}`).digest('hex');
  const recentKey = `${session.uid}:${guild.id}`;
  const recent = recentSends.get(recentKey);
  if (recent && recent.hash === sendHash && Date.now() - recent.at < 5 * 60 * 1000) {
    return sendAdminJson(res, 429, { ok: false, error: '同じ内容を続けて送ることはできません（5分以内は連投防止でブロックします）' });
  }

  // 送信者表示: セッションの表示名・アイコン。古いセッションならDiscordから取得
  let senderName = session.name || null;
  let senderAvatar = session.avatar || null;
  if (!senderName && deps.client) {
    const user = await deps.client.users.fetch(session.uid).catch(() => null);
    if (user) {
      senderName = user.globalName || user.username;
      senderAvatar = user.avatar || null;
    }
  }
  senderName = senderName || `ユーザーID: ${session.uid}`;
  const icon = avatarUrl(session.uid, senderAvatar);

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setAuthor({ name: `${senderName}（管理ページから送信）`, iconURL: icon })
    .setDescription(content)
    .setFooter({ text: `送信者: ${senderName}（ID: ${session.uid}）`, iconURL: icon })
    .setTimestamp();
  if (title) embed.setTitle(title);

  // Embed内のメンションは通知されないため、許可時のみメンション部分を本文にも出す
  let mentionLine = '';
  if (allowMentions) {
    const tokens = content.match(/<@!?(\d+)>|<@&(\d+)>|@everyone|@here/g) || [];
    mentionLine = [...new Set(tokens)].join(' ');
  }
  const sendOptions = {
    ...(mentionLine ? { content: mentionLine } : {}),
    embeds: [embed],
    allowedMentions: allowMentions
      ? { parse: ['users', 'roles', 'everyone'], repliedUser: true }
      : { parse: [], repliedUser: false },
  };
  // リプライ形式（返信先への参照付き）で送る。返信先が直前に消えた場合はエラーにする
  const sent = replyTarget
    ? await channel.send({
        ...sendOptions,
        reply: { messageReference: replyTarget.id, failIfNotExists: true },
      })
    : await channel.send(sendOptions);

  recentSends.set(recentKey, { hash: sendHash, at: Date.now() });
  recordSend(session.uid);
  if (deps.sendLog) {
    await deps.sendLog(
      guild,
      getSettings(guild.id),
      new EmbedBuilder()
        .setTitle(replyTarget ? '↩️ 管理ページからリプライ返信' : '📨 管理ページからメッセージ送信')
        .setColor(0x5865f2)
        .setAuthor({ name: senderName, iconURL: icon })
        .setDescription(
          `送信者: <@${session.uid}>（${senderName}）\n送信先: <#${channel.id}>\n`
          + (replyTarget
            ? `返信先: ${replyTarget.author ? `<@${replyTarget.author.id}>` : '不明'}`
              + `${replyTarget.url ? `（${replyTarget.url}）` : ''}\n`
            : '')
          + `メンション: ${allowMentions ? '許可' : '無効'}\n`
          + `内容:\n${content.slice(0, 1000)}${content.length > 1000 ? '…' : ''}`)
        .setTimestamp(),
    ).catch((err) => console.error('メッセージ送信のログ送信に失敗:', err));
  }
  return sendAdminJson(res, 200, {
    ok: true,
    message: replyTarget
      ? `✅ #${channel.name} でリプライ返信しました（送信者: ${senderName} と表示されます）`
      : `✅ #${channel.name} に送信しました（送信者: ${senderName} と表示されます）`,
    messageId: sent.id,
    replyToMessageId: replyTarget ? replyTarget.id : null,
    url: sent.url || null,
  });
}

function serializeMessage(message) {
  const author = message.author || null;
  const details = messageDetails(message);
  const content = String(message.content || '').slice(0, 4000);
  return {
    id: message.id,
    author: author ? {
      id: author.id,
      name: author.globalName || author.username || author.tag || '不明',
      tag: author.tag || author.username || null,
      avatar: avatarUrl(author.id, author.avatar || null),
      bot: Boolean(author.bot),
    } : null,
    content,
    // 文字がないメッセージでも、添付・Embed・スタンプ等の内容が分かる表示文
    displayContent: summarizeMessage(details, content),
    createdAt: message.createdAt ? new Date(message.createdAt).toISOString() : null,
    editedAt: message.editedAt ? new Date(message.editedAt).toISOString() : null,
    ...details,
    embedCount: details.embeds.length,
    pinned: Boolean(message.pinned),
    replyToMessageId: message.reference && message.reference.messageId
      ? String(message.reference.messageId) : null,
    url: message.url || null,
  };
}

function serializeHistoryEntry(guild, entry) {
  const channel = entry.channelId && guild ? guild.channels.cache.get(entry.channelId) : null;
  const safeAttachments = (list) => (Array.isArray(list) ? list : [])
    .filter((a) => a && a.url && /^https:\/\//.test(a.url));
  const details = {
    attachments: safeAttachments(entry.attachments),
    embeds: Array.isArray(entry.embeds) ? entry.embeds : [],
    stickers: Array.isArray(entry.stickers) ? entry.stickers : [],
    stickerCount: entry.stickerCount || 0,
    reactions: Array.isArray(entry.reactions) ? entry.reactions : [],
    components: Array.isArray(entry.components) ? entry.components : [],
    poll: entry.poll || null,
    snapshots: Array.isArray(entry.snapshots) ? entry.snapshots : [],
    system: Boolean(entry.system),
    interactionName: entry.interactionName || null,
    partial: Boolean(entry.partial),
  };
  const beforeDetails = entry.beforeDetails && typeof entry.beforeDetails === 'object'
    ? {
      ...entry.beforeDetails,
      attachments: safeAttachments(entry.beforeDetails.attachments),
      partial: Boolean(entry.partial),
    }
    : details;
  return {
    type: entry.type,
    at: entry.at || null,
    messageId: entry.messageId || null,
    channelId: entry.channelId || null,
    channelName: channel ? `#${channel.name}` : null,
    authorId: entry.authorId || null,
    authorTag: entry.authorTag || null,
    authorAvatar: entry.authorId ? avatarUrl(entry.authorId, null) : null,
    content: entry.content || '',
    before: entry.before || null,
    after: entry.after || null,
    displayContent: summarizeMessage(details, entry.content || ''),
    displayBefore: summarizeMessage(beforeDetails, entry.before || ''),
    displayAfter: summarizeMessage(details, entry.after || ''),
    ...details,
    beforeDetails,
    messageCreatedAt: entry.messageCreatedAt || null,
    url: entry.url || null,
    partial: Boolean(entry.partial),
  };
}

/**
 * チャンネルの直近メッセージ＋削除・編集履歴を返す。
 * 閲覧できるのはログイン者本人が管理者／サーバーオーナーのサーバーだけ
 * （Botオーナーでも、自分が管理者でないサーバーは見られない）。
 */
async function handleMessages(req, res, deps, url) {
  const session = requireSession(req, res);
  if (!session) return undefined;
  const guild = deps.client
    ? deps.client.guilds.cache.get(String(url.searchParams.get('guildId') || '')) : null;
  if (!guild) return sendAdminJson(res, 400, { ok: false, error: 'サーバーを選んでください' });
  if (!await canManageGuild(deps.client, guild, session.uid)) {
    return sendAdminJson(res, 403, {
      ok: false,
      error: 'あなたが管理者（Administrator）またはサーバーオーナーのサーバーのログだけ見られます。',
    });
  }
  const channel = guild.channels.cache.get(String(url.searchParams.get('channelId') || ''))
    || await guild.channels.fetch(String(url.searchParams.get('channelId') || '')).catch(() => null);
  if (!channel || !channel.isTextBased() || !channel.messages
    || typeof channel.messages.fetch !== 'function') {
    return sendAdminJson(res, 400, { ok: false, error: 'チャンネルを選んでください' });
  }
  const me = guild.members.me;
  const perms = me && channel.permissionsFor ? channel.permissionsFor(me) : null;
  if (perms && !perms.has([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.ReadMessageHistory,
  ])) {
    return sendAdminJson(res, 403, {
      ok: false,
      error: 'Botにそのチャンネルの閲覧権限がありません（チャンネルを見る／メッセージ履歴を読むを確認してください）',
    });
  }
  const canSend = !perms || perms.has([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
  ]);

  const limitRaw = url.searchParams.get('limit');
  const limitParam = limitRaw === null ? NaN : Number(limitRaw);
  const limit = Number.isFinite(limitParam)
    ? Math.min(50, Math.max(1, Math.floor(limitParam))) : 30;
  const before = String(url.searchParams.get('before') || '');
  const fetchOptions = { limit };
  if (before) {
    if (!/^\d{17,20}$/.test(before)) {
      return sendAdminJson(res, 400, { ok: false, error: 'ページ指定が正しくありません' });
    }
    fetchOptions.before = before;
  }
  const fetched = await channel.messages.fetch(fetchOptions);
  const list = fetched && typeof fetched.values === 'function'
    ? [...fetched.values()] : Array.isArray(fetched) ? fetched : [];
  // Discordは新しい順で返すので、画面では古い順（チャット表示）に並べ替える
  const messages = list.map(serializeMessage).reverse();

  // 削除・編集履歴（このチャンネル分・新しい順・直近50件まで）
  const settings = getSettings(guild.id);
  const history = (Array.isArray(settings.messageHistory) ? settings.messageHistory : [])
    .filter((entry) => entry && entry.channelId === channel.id)
    .slice(-50)
    .reverse()
    .map((entry) => serializeHistoryEntry(guild, entry));

  return sendAdminJson(res, 200, {
    ok: true,
    guildId: guild.id,
    channel: { id: channel.id, name: `#${channel.name}`, canSend },
    messages,
    hasMore: list.length >= limit,
    history,
    messageLogEnabled: settings.messageLogEnabled !== false,
  });
}

async function handleMaintenance(req, res, deps) {
  if (!csrfOk(req)) return sendAdminJson(res, 403, { ok: false, error: '不正なリクエストです' });
  const session = requireSession(req, res);
  if (!session) return undefined;
  // Bot全体を止める操作なのでオーナー専用（サーバー管理者は状態表示のみ）
  if (!isOwnerId(session.uid)) {
    return sendAdminJson(res, 403, { ok: false, error: 'メンテナンスモードの切り替えはBotオーナー専用です' });
  }
  const parsed = await readJsonBody(req);
  if (!parsed || typeof parsed.enabled !== 'boolean') {
    return sendAdminJson(res, 400, { ok: false, error: 'ON/OFFを指定してください' });
  }
  const reason = String(parsed.reason || '').trim().slice(0, 500);
  const maintenance = setMaintenance(parsed.enabled, reason, session.uid, parsed.stopped);
  // 参加サーバー全部の管理ログへ通知（送信失敗しても切り替え自体は有効）
  if (deps.client && deps.sendLog) {
    for (const guild of deps.client.guilds.cache.values()) {
      await deps.sendLog(
        guild,
        getSettings(guild.id),
        new EmbedBuilder()
          .setTitle(maintenance.enabled ? '🛠️ メンテナンスモード開始' : '✅ メンテナンスモード終了')
          .setColor(maintenance.enabled ? 0xf0b232 : 0x57f287)
          .setDescription(
            `実行: <@${session.uid}>（管理ページ）\n`
            + (maintenance.enabled
              ? `停止中: ${maintenance.stoppedNames.join('、') || 'なし'}（認証と管理系は通常どおり）。${reason ? `\n理由: ${reason}` : ''}`
              : '通常運転に戻りました。'))
          .setTimestamp(),
      ).catch((err) => console.error('メンテナンス通知のログ送信に失敗:', err));
    }
  }
  return sendAdminJson(res, 200, {
    ok: true,
    maintenance,
    message: maintenance.enabled
      ? `🛠️ メンテナンスモードをONにしました。停止中: ${maintenance.stoppedNames.join('、') || 'なし'}（認証と管理系は通常どおり動きます）。${reason ? `\n理由: ${reason}` : ''}`
      : '✅ メンテナンスモードをOFFにしました。通常運転に戻りました。',
  });
}

/**
 * Bot稼働状況。オーナーは全体（参加サーバー数・合計メンバー数・直近エラー詳細）、
 * サーバー管理者は自分の管理サーバー分と基本情報だけ見られる。
 */
function statusPayload(client, session, adminGuildIdList = []) {
  const owner = session ? isOwnerId(session.uid) : false;
  const allGuilds = guildList(client);
  const visibleGuilds = owner
    ? allGuilds
    : allGuilds.filter((g) => adminGuildIdList.includes(g.id));
  const ping = client && client.ws && typeof client.ws.ping === 'number'
    ? Math.round(client.ws.ping) : null;
  const stats = getStats();
  const online = Boolean(client && client.user && (client.readyAt || stats.botReadyAt));
  return {
    ok: true,
    isOwner: owner,
    online,
    botTag: client && client.user ? (client.user.tag || client.user.username || null) : null,
    pingMs: ping !== null && ping >= 0 ? ping : null,
    guildCount: visibleGuilds.length,
    memberCount: visibleGuilds.reduce((sum, g) => sum + (g.memberCount || 0), 0),
    maintenance: getMaintenance(),
    stats: {
      processStartedAt: stats.processStartedAt,
      uptimeMs: stats.uptimeMs,
      botReadyAt: stats.botReadyAt,
      botUptimeMs: stats.botUptimeMs,
      authSuccess: stats.authSuccess,
      authFailure: stats.authFailure,
      lastAuthSuccessAt: stats.lastAuthSuccessAt,
      errorTotal: stats.errorTotal,
      errorsLastHour: stats.errorsLastHour,
      errorsLastDay: stats.errorsLastDay,
      lastErrorAt: stats.lastErrorAt,
      // 直近エラーの詳細（発生箇所・エラーID）はオーナーのみ
      ...(owner ? { recentErrors: stats.recentErrors } : {}),
    },
    serverTime: new Date().toISOString(),
  };
}

async function handleStatus(req, res, deps) {
  const session = requireSession(req, res);
  if (!session) return undefined;
  const adminIds = isOwnerId(session.uid)
    ? [] : await adminGuildIds(deps.client, session.uid);
  return sendAdminJson(res, 200, statusPayload(deps.client, session, adminIds));
}

/** オーナー専用APIの共通チェック。通ればsession、駄目ならnull（応答済み） */
function requireOwner(req, res) {
  const session = requireSession(req, res);
  if (!session) return null;
  if (!isOwnerId(session.uid)) {
    sendAdminJson(res, 403, {
      ok: false,
      error: 'この機能はBotオーナー専用です（オーナーアカウントでログインしてください）',
    });
    return null;
  }
  return session;
}

function handleScriptsList(req, res) {
  if (!requireOwner(req, res)) return undefined;
  return sendAdminJson(res, 200, { ok: true, ...scriptsRunner.listScripts() });
}

async function handleScriptAction(req, res, action) {
  if (!csrfOk(req)) return sendAdminJson(res, 403, { ok: false, error: '不正なリクエストです' });
  const session = requireOwner(req, res);
  if (!session) return undefined;
  let parsed;
  try {
    // アップロード/置き換え/コード保存は本文が大きいので上限を広げる
    // （ファイル自体の上限はscripts側）
    parsed = await readJsonBody(
      req,
      action === 'upload-multi'
        ? 8 * 1024 * 1024
        : action === 'upload' || action === 'replace'
          ? scriptsRunner.MAX_ZIP_BYTES * 2 + 100000
        : action === 'update-code' ? 2 * 1024 * 1024 : 20000,
    );
  } catch {
    return sendAdminJson(res, 413, { ok: false, error: 'ファイルが大きすぎます' });
  }
  if (!parsed) return sendAdminJson(res, 400, { ok: false, error: 'リクエスト形式が正しくありません' });

  let result;
  if (action === 'upload') result = scriptsRunner.uploadScript(parsed.name, parsed.content, parsed.contentBase64, parsed.options);
  else if (action === 'upload-multi') result = scriptsRunner.uploadProject(parsed.files, parsed.options);
  else if (action === 'run') result = await scriptsRunner.runScript(parsed.id);
  else if (action === 'stop') result = scriptsRunner.stopScript(parsed.id);
  else if (action === 'delete') result = scriptsRunner.deleteScript(parsed.id);
  else if (action === 'publish') result = await scriptsRunner.setPublic(parsed.id, parsed.public);
  else if (action === 'configure') result = scriptsRunner.configureScript(parsed.id, parsed.options);
  else if (action === 'ping') result = await scriptsRunner.pingScript(parsed.id);
  else if (action === 'replace') result = scriptsRunner.replaceScript(parsed.id, parsed.name, parsed.content, parsed.contentBase64);
  else if (action === 'code') result = scriptsRunner.getScriptCode(parsed.id, parsed.path);
  else if (action === 'update-code') result = scriptsRunner.updateScriptCode(parsed.id, parsed.path, parsed.content);
  else if (action === 'restart') result = await scriptsRunner.restartScript(parsed.id);
  else if (action === 'install') result = await scriptsRunner.installScript(parsed.id, { autoStart: Boolean(parsed.autoStart), force: Boolean(parsed.force) });
  else if (action === 'install-cancel') result = scriptsRunner.cancelInstall(parsed.id);
  else if (action === 'create-sample') {
    result = await scriptsRunner.createSampleSite(parsed.sampleId, {
      autoStart: parsed.autoStart !== false,
    });
  }
  else if (action === 'create-tts-bot') {
    // トークンはここで受け取って環境変数として渡すだけ。ログには出さない
    result = await scriptsRunner.createTtsBot({
      token: parsed.token,
      voicevoxUrl: parsed.voicevoxUrl,
      voicevoxSpeaker: parsed.voicevoxSpeaker,
      engine: parsed.engine,
      pythonVersion: parsed.pythonVersion,
    });
  }
  else return sendAdminJson(res, 404, { ok: false, error: 'not found' });

  if (!result.ok) return sendAdminJson(res, 400, result);
  console.log(`管理ページ（/runner）: スクリプト${action} 実行=${session.uid}`);
  return sendAdminJson(res, 200, { ...result, ...scriptsRunner.listScripts() });
}

// ---------- 管理ページHTML ----------

let adminPageCache = null;
function adminPageHtml() {
  if (adminPageCache) return adminPageCache;
  adminPageCache = buildAdminPageHtml();
  return adminPageCache;
}

function buildAdminPageHtml() {
  const clientId = process.env.CLIENT_ID || '';
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>管理ページ（オーナー・サーバー管理者専用）</title>
<style>
  :root{--bg:#0b1226;--bg2:#111c3f;--card:rgba(27,38,76,.88);--card2:#16224a;--surface:#0e1734;--text:#f4f7ff;--muted:#aebadd;--border:rgba(147,170,255,.28);--accent:#5865f2;--accent2:#00a8fc;--pink:#ff8fb5;--ok:#57f287;--err:#ff7b7b;--warn:#f0b232;--shadow:0 18px 45px rgba(2,6,24,.45);--input:#0b1430}
  @media (prefers-color-scheme: light){:root:not([data-theme="dark"]){--bg:#eef3ff;--bg2:#dce9ff;--card:rgba(255,255,255,.92);--card2:#f2f6ff;--surface:#e8efff;--text:#16224a;--muted:#52608a;--border:rgba(88,101,242,.25);--shadow:0 16px 38px rgba(54,78,160,.18);--input:#fff;--ok:#12805c;--err:#c92a2a}}
  :root[data-theme="light"]{--bg:#eef3ff;--bg2:#dce9ff;--card:rgba(255,255,255,.92);--card2:#f2f6ff;--surface:#e8efff;--text:#16224a;--muted:#52608a;--border:rgba(88,101,242,.25);--shadow:0 16px 38px rgba(54,78,160,.18);--input:#fff;--ok:#12805c;--err:#c92a2a}
  *{box-sizing:border-box} [hidden]{display:none!important} html,body{max-width:100%;overflow-x:hidden}
  body{font-family:"Hiragino Maru Gothic ProN","Hiragino Sans",system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--text);margin:0;padding:28px 16px 48px;background:radial-gradient(900px 500px at 15% -10%,rgba(0,168,252,.35),transparent 60%),radial-gradient(800px 500px at 95% 0%,rgba(255,143,181,.28),transparent 55%),linear-gradient(160deg,var(--bg),var(--bg2));min-height:100vh}
  .wrap{width:100%;max-width:880px;margin:0 auto;min-width:0}
  .card{background:var(--card);border:1px solid var(--border);border-radius:24px;padding:22px;margin-bottom:18px;min-width:0;overflow-wrap:anywhere;box-shadow:var(--shadow);backdrop-filter:blur(10px)}
  .hero{position:relative;overflow:hidden;background:linear-gradient(135deg,#1b2a6b,#5865f2 55%,#00a8fc);color:#fff;border:0}
  .hero::after{content:"✦ ✧ ✦";position:absolute;right:18px;top:12px;opacity:.55;letter-spacing:8px}
  .hero .muted{color:#dbe4ff} .hero h1{font-size:26px;letter-spacing:.02em}
  .alert{background:color-mix(in srgb,var(--warn) 16%,var(--card));border:1px solid var(--warn);border-radius:16px;padding:16px;margin:16px 0;line-height:1.7;font-size:14px}
  .alert a{color:var(--accent2);font-weight:700;word-break:break-all}
  h1{font-size:21px;margin:0 0 8px} h2{font-size:17px;margin:0 0 12px}
  .muted{color:var(--muted);font-size:13px;line-height:1.7}
  label{display:block;font-size:13px;color:var(--muted);margin:14px 0 6px;font-weight:600}
  select,input[type="text"],input[type="number"],input[type="file"],textarea{display:block;width:100%;max-width:100%;min-width:0;padding:12px 14px;border-radius:14px;border:1.5px solid var(--border);background:var(--input);color:var(--text);font-size:16px;text-overflow:ellipsis;transition:border-color .15s,box-shadow .15s}
  select:focus,input:focus,textarea:focus{outline:none;border-color:var(--accent2);box-shadow:0 0 0 4px rgba(0,168,252,.22)}
  textarea{resize:vertical;min-height:120px;line-height:1.6}
  button,a.btn{display:inline-block;background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;border:0;border-radius:999px;padding:13px 22px;font-size:16px;font-weight:700;cursor:pointer;text-decoration:none;white-space:nowrap;box-shadow:0 8px 20px rgba(88,101,242,.35);transition:transform .12s,filter .12s}
  button:hover,a.btn:hover{filter:brightness(1.1);transform:translateY(-1px)} button:active{transform:translateY(0)}
  button:disabled{opacity:.5;cursor:not-allowed;transform:none}
  button.sub,a.btn.sub{background:var(--surface);color:var(--text);border:1px solid var(--border);box-shadow:none;font-size:14px;padding:10px 16px}
  button.danger{background:linear-gradient(135deg,#da373c,#ff6b81);font-size:13px;padding:8px 14px}
  button.start{background:linear-gradient(135deg,#248046,#2ecc71);font-size:14px;padding:10px 16px}
  .row{display:flex;gap:10px;flex-wrap:wrap;align-items:center} .grow{flex:1 1 auto;min-width:0}
  .entry{display:flex;gap:10px;align-items:center;background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:12px 14px;margin-bottom:10px;flex-wrap:wrap}
  .entry .meta{flex:1;min-width:160px;word-break:break-all;font-size:14px}
  .entry .type{color:var(--muted);font-size:12px;margin-top:3px;line-height:1.6}
  .badge{display:inline-block;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:700;color:#fff;background:#64709e;vertical-align:middle}
  .badge.on{background:linear-gradient(135deg,#248046,#2ecc71)} .badge.public{background:linear-gradient(135deg,#b25e09,#f0b232)}
  .badge.delete{background:#da373c}.badge.edit{background:#b58900}.badge.bot{background:var(--accent)}
  .ok{color:var(--ok)} .err{color:var(--err)}
  #msg,#msg2,#msg3,#msg4,#msg5,#msg6{white-space:pre-wrap;font-size:14px;line-height:1.6}
  .statgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin:12px 0}
  .stat{background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:14px;min-width:0}
  .stat .label{color:var(--muted);font-size:12px}.stat .value{font-size:20px;font-weight:800;margin-top:2px;overflow-wrap:anywhere}.stat .sub{color:var(--muted);font-size:12px;margin-top:2px}
  .dot{display:inline-block;width:12px;height:12px;border-radius:50%;background:#f04747;vertical-align:middle;box-shadow:0 0 0 4px rgba(240,71,71,.18)}
  .dot.on{background:var(--ok);box-shadow:0 0 0 4px rgba(87,242,135,.2)}
  pre.logs{background:#0a0f24;color:#d7e3ff;border:1px solid var(--border);border-radius:16px;padding:14px;max-height:440px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.65;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
  a{color:var(--accent2)} img.avatar{width:40px;height:40px;border-radius:50%;vertical-align:middle}
  .check{display:flex;gap:8px;align-items:flex-start;font-size:14px;margin:14px 0}.check input{width:20px;height:20px;margin-top:1px;flex:0 0 auto;accent-color:var(--accent)}
  .tabs{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0 10px}.tabs button{background:var(--surface);color:var(--text);border:1px solid var(--border);box-shadow:none;font-size:14px;padding:10px 16px}.tabs button.active{background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff}
  .loglist{max-height:560px;overflow-y:auto;padding-right:2px}
  .logmsg{display:flex;gap:10px;background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:12px 14px;margin-bottom:10px;min-width:0}
  .logmsg img.avatar{width:36px;height:36px;flex:0 0 auto}.logmsg .body{flex:1;min-width:0}
  .logmsg .head{font-size:13px;color:var(--muted);word-break:break-all}.logmsg .head strong{color:var(--text);font-size:14px}
  .logmsg .content{white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;line-height:1.6;margin-top:2px}
  .logmsg .attach{font-size:13px;margin-top:6px;word-break:break-all}.logmsg .actions{margin-top:8px}.replyForm{margin-top:10px}.replyForm textarea{min-height:70px}
  .logmsg .attachitem{margin-top:6px}.logmsg .attachitem img,.logmsg .embedcard img.embedimg{max-width:min(320px,100%);max-height:240px;border-radius:12px;display:block;margin-top:4px;object-fit:contain;background:var(--card2)}
  .logmsg .embedcard{border-left:4px solid var(--accent);background:var(--card2);border-radius:12px;padding:10px 12px;margin-top:8px;overflow-wrap:anywhere}
  .logmsg .embedcard .embedtitle{font-weight:800}.logmsg .embedcard .embeddesc{white-space:pre-wrap;margin-top:4px;line-height:1.6}
  .logmsg .embedfield{margin-top:6px;font-size:14px}.logmsg .detail{font-size:14px;margin-top:6px;line-height:1.7;overflow-wrap:anywhere}
  .logmsg .sticker{display:inline-block;text-align:center;margin:6px 8px 0 0;vertical-align:top}.logmsg .sticker img{width:96px;height:96px;object-fit:contain;display:block}
  .logmsg .reactions{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}.logmsg .reaction{background:var(--card2);border:1px solid var(--border);border-radius:999px;padding:3px 10px;font-size:13px}
  .logmsg .reaction img{width:18px;height:18px;vertical-align:-4px}
  .guildrow{display:flex;gap:10px;align-items:center;background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:12px 14px;margin-bottom:10px;min-width:0}
  .guildrow img.avatar{width:36px;height:36px;flex:0 0 auto}.guildrow .meta{flex:1;min-width:0;word-break:break-all;font-size:14px}
  .dropzone{border:2.5px dashed var(--accent2);border-radius:20px;padding:26px 16px;text-align:center;background:color-mix(in srgb,var(--accent2) 8%,transparent);cursor:pointer;transition:background .15s,transform .15s}
  .dropzone:hover,.dropzone.drag{background:color-mix(in srgb,var(--accent2) 20%,transparent);transform:scale(1.01)}
  .dropzone .big{font-size:34px;line-height:1}.dropzone input[type="file"]{display:none}
  .preview{margin-top:12px}.preview iframe{width:100%;height:320px;border:1px solid var(--border);border-radius:16px;background:#fff}
  .preview pre{background:#0a0f24;color:#d7e3ff;border-radius:16px;padding:14px;max-height:280px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.6}
  .settingsgrid{display:grid;grid-template-columns:1fr;gap:0 18px}
  @media(min-width:700px){.settingsgrid{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}
  .settingsgrid h3{grid-column:1/-1;margin:18px 0 2px;font-size:15px}
  .themebar{display:flex;justify-content:flex-end;margin-bottom:12px}
  @media (max-width:520px){body{padding:14px 10px 36px}.card{padding:16px;border-radius:18px}button,a.btn{max-width:100%}.hero h1{font-size:22px}}

  @media(min-width:900px){body{padding:40px 24px}.wrap{max-width:1020px}#main{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:18px;align-items:start}#main[hidden]{display:none!important}#main .card{margin-bottom:0}#messageCard,#maintenanceCard,#logCard,#ownerGuildsCard,#statusCard,#guildSettingsCard{grid-column:1/-1}}
</style>

<script>
(function(){try{var t=localStorage.getItem('tubasa-theme');if(t)document.documentElement.dataset.theme=t;}catch(e){}
document.addEventListener('DOMContentLoaded',function(){var b=document.getElementById('themeToggle');if(!b)return;
function label(){b.textContent=document.documentElement.dataset.theme==='light'?'🌙 ダーク':'☀️ ライト';}
b.onclick=function(){var cur=document.documentElement.dataset.theme;if(!cur)cur=matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';
var next=cur==='light'?'dark':'light';document.documentElement.dataset.theme=next;try{localStorage.setItem('tubasa-theme',next);}catch(e){}label();};label();});})();
</script>
</head>
<body>
<div class="wrap">
  <div class="themebar"><button class="sub" id="themeToggle" type="button">☀️ ライト</button></div>
  <div class="card hero" id="loginCard">
    <h1>🧮 管理ページ（オーナー・サーバー管理者専用）</h1>
    <p class="muted">サイトから /計 の追加稼働データ（オーナー専用）と、Bot経由のメッセージ送信ができます。<br>
    Discord公式の認証画面で本人確認をしてから使えます（セッションは30分）。</p>
    <p><a class="btn" id="login" href="#">Discordでログイン</a></p>
    <p id="msg"></p>
  </div>

  <div id="main" hidden>
    <div class="card" id="statusCard">
      <div class="row"><h2 class="grow" style="margin:0">📊 Bot稼働状況</h2>
      <button class="sub" id="statusReload">更新</button></div>
      <p id="statusLine" class="muted">読み込み中…</p>
      <div class="statgrid" id="statusGrid"></div>
      <div id="statusErrors"></div>
      <p class="muted">30秒ごとに自動更新します。<span id="runnerLink" hidden>コードファイルの起動は専用ページ <a href="/runner" >/runner</a>（オーナー専用）からできます。</span></p>
    </div>
    <div class="card">
      <div class="row">
        <div class="grow"><h1 style="margin:0">🧮 追加して稼働</h1>
        <div class="muted" id="who"></div></div>
        <button class="sub" id="logout">ログアウト</button>
      </div>
      <p id="status" class="muted" role="status"></p>
      <label for="guild">サーバー</label>
      <select id="guild"><option value="">読み込み中…</option></select>
      <div class="alert" id="noGuild" hidden>
        Botがサーバーに入っていません。招待リンクから入れてください。<br>
        <a id="inviteLink" href="#" target="_blank" rel="noopener">Botをサーバーに招待する</a><br>
        <span class="muted">招待できたら、このページを再読み込みしてください。</span>
      </div>
      <div id="keiForm">
      <label for="type">種類</label>
      <select id="type"><option value="">読み込み中…</option></select>
      <p class="muted" id="effect"></p>
      <label for="value">値</label>
      <div id="valueArea"></div>
      <p class="muted" id="hint"></p>
      <p><button id="add">追加して稼働させる</button></p>
      <p id="msg2"></p>
      </div>
      <p class="muted" id="adminNote" hidden>サーバー管理者としてログイン中です。/計 の追加はオーナー専用ですが、自分のサーバーの設定変更・メッセージ送信・ログ閲覧は使えます。</p>
    </div>
    <div class="card" id="listCard">
      <div class="row"><h2 class="grow" style="margin:0">追加済み一覧</h2>
      <button class="sub" id="reload">更新</button></div>
      <p class="muted" id="total"></p>
      <div id="list"></div>
    </div>

    <div class="card" id="guildSettingsCard">
      <h2>⚙️ サーバーごとの設定（認証・荒らし対策・削除ログ）</h2>
      <p class="muted">上で選んだサーバーの設定です。保存すると即時反映され、Discord側バックアップ（管理ログのピン留め）にも保存されるので、再デプロイしても変わりません。管理者は自分のサーバーだけ、オーナーは全サーバーを変更できます。</p>
      <div class="alert" id="gsWarnings" hidden></div>
      <p class="muted" id="gsEnvNote" hidden></p>
      <div class="settingsgrid" id="gsForm">
        <h3>🔐 認証</h3>
        <div><label for="gs_roleId">認証ロール（空＝自動作成）</label><select id="gs_roleId"></select></div>
        <div><label for="gs_roleName">自動作成する認証ロール名</label><input type="text" id="gs_roleName" maxlength="100" autocomplete="off"></div>
        <div><label for="gs_logChannelId">ログチャンネル（空＝自動検出・自動作成）</label><select id="gs_logChannelId"></select></div>
        <div><label for="gs_minAccountAgeDays">アカウント年齢しきい値（日・0〜365）</label><input type="number" id="gs_minAccountAgeDays" min="0" max="365" step="1"></div>

        <h3>🌀 荒らし対策（嵐対策）</h3>
        <label class="check"><input type="checkbox" id="gs_raidEnabled"><span>嵐対策を有効にする</span></label>
        <label class="check"><input type="checkbox" id="gs_raidAutoKickNewAccounts"><span>新規アカウントを自動キック（年齢しきい値未満）</span></label>
        <div><label for="gs_raidJoinThreshold">参加人数しきい値（2〜500人）</label><input type="number" id="gs_raidJoinThreshold" min="2" max="500" step="1"></div>
        <div><label for="gs_raidWindowSeconds">参加ラッシュの時間窓（秒・5〜3600）</label><input type="number" id="gs_raidWindowSeconds" min="5" max="3600" step="1"></div>
        <div><label for="gs_raidDurationMinutes">嵐モードの継続時間（分・1〜1440）</label><input type="number" id="gs_raidDurationMinutes" min="1" max="1440" step="1"></div>
        <label class="check"><input type="checkbox" id="gs_raidSpamEnabled"><span>スパム対策を有効にする</span></label>
        <div><label for="gs_spamMessageLimit">スパム判定メッセージ数（2〜100通）</label><input type="number" id="gs_spamMessageLimit" min="2" max="100" step="1"></div>
        <div><label for="gs_spamWindowSeconds">スパム判定の時間窓（秒・1〜300）</label><input type="number" id="gs_spamWindowSeconds" min="1" max="300" step="1"></div>
        <div><label for="gs_spamMentionLimit">スパム判定メンション数（1〜50回）</label><input type="number" id="gs_spamMentionLimit" min="1" max="50" step="1"></div>
        <div><label for="gs_spamTimeoutMinutes">スパム時のタイムアウト（分・1〜40320）</label><input type="number" id="gs_spamTimeoutMinutes" min="1" max="40320" step="1"></div>

        <h3>🗑️ 削除ログ</h3>
        <label class="check"><input type="checkbox" id="gs_messageLogEnabled"><span>削除・編集メッセージを記録する</span></label>
        <div><label for="gs_messageLogChannelId">削除ログの記録先（空＝管理ログ）</label><select id="gs_messageLogChannelId"></select></div>

        <h3>👋 ウェルカム</h3>
        <label class="check"><input type="checkbox" id="gs_welcomeEnabled"><span>ウェルカムメッセージを有効にする</span></label>
        <div><label for="gs_welcomeChannelId">ウェルカムチャンネル（空＝自動）</label><select id="gs_welcomeChannelId"></select></div>
        <div style="grid-column:1/-1"><label for="gs_welcomeMessage">ウェルカムメッセージ（空＝既定文。{user} {server} {count} が使えます）</label>
        <textarea id="gs_welcomeMessage" maxlength="1000" style="min-height:70px"></textarea></div>
      </div>
      <p class="row"><button id="gsSave">このサーバーの設定を保存</button>
      <button class="sub" id="gsReload">設定を読み直す</button></p>
      <p id="msg6"></p>
    </div>
    <div class="card" id="ownerGuildsCard" hidden>
      <h2>🌐 Botの参加サーバー一覧（オーナー専用）</h2>
      <p class="muted">Botが入っているサーバーです。この一覧はオーナーが見ているときだけ表示されます（サーバー管理者には表示されません）。</p>
      <p id="ownerGuildTotals"></p>
      <div id="ownerGuildList"></div>
    </div>
    <div class="card" id="maintenanceCard">
      <h2>🛠️ メンテナンスモード</h2>
      <p class="muted">「停止する」にチェックした機能だけ止まります。認証（パネル・コード照合・ロール付与）と管理系（/計・管理ページ・オーナー確認・認証設定）は常時稼働で止められません。</p>
      <div id="maintenanceCategories"></div>
      <label class="check"><input type="checkbox" checked disabled>
        <span>認証・管理系（常時稼働・停止不可）</span></label>
      <p id="maintenanceState" class="muted">状態を読み込み中…</p>
      <div id="maintenanceForm" hidden>
        <label for="maintenanceReason">理由（任意・実行者への案内に表示されます）</label>
        <input type="text" id="maintenanceReason" maxlength="500" placeholder="例: 機能更新のため" autocomplete="off">
        <p class="row">
          <button id="maintenanceOn">メンテナンス開始</button>
          <button id="maintenanceUpdate" class="sub">停止する機能を更新</button>
          <button id="maintenanceOff" class="sub">メンテナンス終了（通常運転に戻す）</button>
        </p>
      </div>
      <p class="muted" id="maintenanceNote" hidden>切り替えはBotオーナー専用です。状態の確認だけできます。</p>
      <p id="msg4"></p>
    </div>
    <div class="card" id="messageCard">
      <h2>📨 Botからメッセージ送信</h2>
      <p class="muted">あなたが管理者（Administrator）またはサーバーオーナーのサーバーにだけ、Bot名義のEmbedで送れます（他人のサーバーには送れません）。送信した管理者の名前とアイコンが表示されます。大量メンション・招待リンク連投・URL大量・禁止ワード・繰り返しは送信前にブロックされます（1分に3回まで）。</p>
      <div class="alert" id="notMyGuild" hidden>このサーバーではあなたは管理者ではないため、Botからメッセージを送れません。自分が管理者のサーバーを選んでください。</div>
      <label for="msgChannel">送信先チャンネル</label>
      <select id="msgChannel"><option value="">読み込み中…</option></select>
      <div class="alert" id="noChannel" hidden></div>
      <label for="msgTitle">タイトル（任意）</label>
      <input type="text" id="msgTitle" maxlength="256" placeholder="例: お知らせ" autocomplete="off">
      <label for="msgContent">メッセージ本文</label>
      <textarea id="msgContent" maxlength="4000" placeholder="送りたい内容を入力"></textarea>
      <p class="muted"><span id="msgCount">0</span> / 4000文字</p>
      <label class="check"><input type="checkbox" id="msgMentions">
        <span>メンションを有効にする（上限5件。@everyone / @here は使えません。普段はOFFのままがおすすめ）</span></label>
      <p><button id="sendMsg">Botから送信する</button></p>
      <p id="msg3"></p>
    </div>
    <div class="card" id="logCard">
      <h2>💬 メッセージログ・リプライ返信</h2>
      <p class="muted">上のサーバー選択で選んだサーバーのチャンネルの直近メッセージと、削除・編集履歴が見られます。見られるのは、あなたが管理者（Administrator）またはサーバーオーナーのサーバーだけです。各メッセージの「返信」から、Botがリプライ形式で返信します（送信者の名前とアイコン付き。内容チェックと1分3回までの制限は通常送信と同じです）。</p>
      <div class="alert" id="logNotMyGuild" hidden>このサーバーではあなたは管理者ではないため、メッセージログは見られません。自分が管理者のサーバーを選んでください。</div>
      <label for="logChannel">チャンネル</label>
      <div class="row">
        <select id="logChannel" class="grow"><option value="">読み込み中…</option></select>
        <button class="sub" id="logReload">ログ更新</button>
      </div>
      <div class="tabs">
        <button id="tabMessages" class="active">直近メッセージ</button>
        <button id="tabHistory">削除・編集履歴</button>
      </div>
      <p id="logStatus" class="muted" role="status"></p>
      <p><button class="sub" id="logMore" hidden>もっと前を見る</button></p>
      <div class="loglist" id="logList"></div>
      <p id="msg5"></p>
    </div>
  </div>
</div>
<script>
(function () {
  var CLIENT_ID = ${JSON.stringify(clientId)};
  var state = null;
  var msg = document.getElementById('msg');
  var msg2 = document.getElementById('msg2');

  function show(el, text, ok) {
    el.textContent = text || '';
    el.className = ok ? 'ok' : 'err';
  }
  function api(path, options) {
    options = options || {};
    options.headers = Object.assign({ 'Content-Type': 'application/json', 'X-Admin-Request': '1' }, options.headers || {});
    return fetch(path, options).then(function (r) {
      return r.text().then(function (text) {
        var data = null;
        try { data = JSON.parse(text); } catch (e) { data = null; }
        if (!data) data = { ok: false, error: 'サーバーから正しい応答がありませんでした（HTTP ' + r.status + '）。Botが起動中か確認して再読み込みしてください。' };
        return { status: r.status, data: data };
      });
    });
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // ---- ログイン ----
  var loginBtn = document.getElementById('login');
  if (!CLIENT_ID) {
    show(msg, '設定が未完了です。管理者へ: Renderの環境変数 CLIENT_ID を設定してください。', false);
    loginBtn.style.display = 'none';
  } else {
    loginBtn.onclick = function (ev) {
      ev.preventDefault();
      var nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
      sessionStorage.setItem('admin_oauth_nonce', nonce);
      // リダイレクトURIは登録済みの /auth を再利用し、state で管理ページ用と分かるようにする
      var redirect = location.origin + '/auth';
      location.href = 'https://discord.com/oauth2/authorize?client_id=' + encodeURIComponent(CLIENT_ID)
        + '&response_type=token&scope=identify&redirect_uri=' + encodeURIComponent(redirect)
        + '&state=' + encodeURIComponent('admin.' + nonce);
    };
  }

  function enterMain(username) {
    document.getElementById('loginCard').hidden = true;
    document.getElementById('main').hidden = false;
    if (username) document.getElementById('who').textContent = username + ' さん';
    startStatusPolling();
    if (state) render();
    loadState(state && state.guildId ? state.guildId : '');
  }

  var params = new URLSearchParams(location.hash.slice(1));
  var token = params.get('access_token');
  var oauthState = params.get('state') || '';
  if (token) {
    history.replaceState(null, '', location.pathname); // トークンをURLから消す
    var expected = sessionStorage.getItem('admin_oauth_nonce');
    sessionStorage.removeItem('admin_oauth_nonce');
    if (!expected || oauthState !== 'admin.' + expected) {
      show(msg, 'ログイン確認に失敗しました。もう一度ログインしてください。', false);
    } else {
      show(msg, '確認中…', true);
      api('/api/admin/login', { method: 'POST', body: JSON.stringify({ access_token: token }) })
        .then(function (r) {
          if (!r.data.ok) { show(msg, r.data.error || 'ログインできませんでした', false); return; }
          enterMain(r.data.username);
        })
        .catch(function () { show(msg, '通信エラー。時間をおいてもう一度お試しください。', false); });
    }
  } else {
    // セッションが残っていればそのまま入る
    api('/api/admin/state').then(function (r) {
      if (r.data.ok) { state = r.data; enterMain(''); }
      else if (r.status !== 401) show(msg, r.data.error || '状態を読み込めませんでした', false);
    }).catch(function () { show(msg, '通信エラー。Botが起動中か確認して再読み込みしてください。', false); });
  }

  document.getElementById('logout').onclick = function () {
    api('/api/admin/logout', { method: 'POST', body: '{}' }).then(function () { location.reload(); });
  };

  // ---- Bot稼働状況（30秒ごとに自動更新） ----
  var statusTimer = null;
  function fmtDuration(ms) {
    if (ms == null || !isFinite(ms)) return '不明';
    var sec = Math.floor(ms / 1000);
    var d = Math.floor(sec / 86400);
    var h = Math.floor((sec % 86400) / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    if (d > 0) return d + '日' + h + '時間' + m + '分';
    if (h > 0) return h + '時間' + m + '分' + s + '秒';
    if (m > 0) return m + '分' + s + '秒';
    return s + '秒';
  }
  function statHtml(label, value, sub) {
    return '<div class="stat"><div class="label">' + esc(label) + '</div>'
      + '<div class="value">' + esc(value) + '</div>'
      + (sub ? '<div class="sub">' + esc(sub) + '</div>' : '') + '</div>';
  }
  function renderStatus(data) {
    var line = document.getElementById('statusLine');
    var grid = document.getElementById('statusGrid');
    var errors = document.getElementById('statusErrors');
    if (!data || !data.ok) {
      line.textContent = (data && data.error) || '稼働状況を読み込めませんでした';
      return;
    }
    var st = data.stats || {};
    var maint = data.maintenance || {};
    line.innerHTML = '<span class="dot' + (data.online ? ' on' : '') + '"></span> '
      + esc(data.online ? '稼働中' : '停止中（Discord未接続）')
      + (data.botTag ? '（' + esc(data.botTag) + '）' : '')
      + ' ／ 最終更新 ' + esc(new Date(data.serverTime).toLocaleTimeString('ja-JP'));
    grid.innerHTML =
      statHtml('起動からの経過時間', fmtDuration(st.botUptimeMs != null ? st.botUptimeMs : st.uptimeMs),
        st.processStartedAt ? 'プロセス起動: ' + new Date(st.processStartedAt).toLocaleString('ja-JP') : '')
      + statHtml('参加サーバー数', data.guildCount + '件', data.isOwner ? '' : '（あなたの管理サーバー分）')
      + statHtml('合計メンバー数', data.memberCount + '人', '')
      + statHtml('Ping', data.pingMs == null ? '不明' : data.pingMs + 'ms', '')
      + statHtml('メンテナンス', maint.enabled ? '🛠️ 実施中' : '✅ 通常運転',
        maint.enabled ? '停止中: ' + ((maint.stoppedNames || []).join('、') || 'なし') : '')
      + statHtml('直近エラー', (st.errorsLastHour || 0) + '件 / 1時間',
        '24時間: ' + (st.errorsLastDay || 0) + '件 ／ 累計: ' + (st.errorTotal || 0) + '件')
      + statHtml('認証成功数', (st.authSuccess || 0) + '件',
        '失敗: ' + (st.authFailure || 0) + '件'
        + (st.lastAuthSuccessAt ? ' ／ 最終成功: ' + new Date(st.lastAuthSuccessAt).toLocaleString('ja-JP') : ''));
    if (Array.isArray(st.recentErrors) && st.recentErrors.length) {
      errors.innerHTML = '<p class="muted" style="margin:8px 0 4px">直近のエラー（オーナーのみ表示）</p>'
        + st.recentErrors.map(function (e) {
            return '<div class="entry"><div class="meta"><div class="type">'
              + esc(new Date(e.at).toLocaleString('ja-JP'))
              + (e.errorId ? ' ／ エラーID: ' + esc(e.errorId) : '')
              + '</div>' + esc(e.context) + '</div></div>';
          }).join('');
    } else {
      errors.innerHTML = '';
    }
    document.getElementById('runnerLink').hidden = !data.isOwner;
  }
  function loadStatus() {
    if (document.hidden) return;
    api('/api/admin/status').then(function (r) {
      if (r.status === 401 && statusTimer) { clearInterval(statusTimer); statusTimer = null; }
      renderStatus(r.data);
    }).catch(function () {
      document.getElementById('statusLine').textContent = '通信エラー（Botが停止している可能性があります）';
    });
  }
  function startStatusPolling() {
    loadStatus();
    if (!statusTimer) statusTimer = setInterval(loadStatus, 30000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) loadStatus();
    });
  }
  document.getElementById('statusReload').onclick = loadStatus;

  // ---- 状態表示 ----
  var guildSel = document.getElementById('guild');
  var typeSel = document.getElementById('type');

  function currentType() {
    if (!state) return null;
    return state.types.find(function (t) { return t.value === typeSel.value; }) || state.types[0];
  }

  function renderValueArea() {
    var type = currentType();
    var area = document.getElementById('valueArea');
    document.getElementById('hint').textContent = type ? type.hint : '';
    document.getElementById('effect').textContent = type ? type.effect : '';
    if (!type) { area.innerHTML = ''; return; }
    if (type.kind === 'role' && state.roles.length) {
      area.innerHTML = '<select id="value">' + state.roles.map(function (r) {
        return '<option value="' + esc(r.id) + '">@' + esc(r.name) + (r.managed ? '（Bot専用）' : '') + '</option>';
      }).join('') + '</select>';
    } else if (type.kind === 'channel' && state.channels.length) {
      area.innerHTML = '<select id="value">' + state.channels.map(function (c) {
        return '<option value="' + esc(c.id) + '">#' + esc(c.name) + '</option>';
      }).join('') + '</select>';
    } else {
      if (type.kind === 'role' && state.guildId && !state.roles.length) {
        document.getElementById('hint').textContent = 'このサーバーのロール一覧が取得できませんでした。IDを直接入力してください。' + (type.hint ? ' ' + type.hint : '');
      }
      if (type.kind === 'channel' && state.guildId && !state.channels.length) {
        document.getElementById('hint').textContent = 'このサーバーでBotが見えるテキストチャンネルがありません。Botの「チャンネルを見る」権限を確認するか、IDを直接入力してください。';
      }
      var ph = type.kind === 'response' ? 'おはよう=>おはよう！'
        : type.kind === 'word' ? '禁止したい言葉'
        : type.kind === 'user' ? 'ユーザーID（数字）'
        : 'ID（数字）';
      area.innerHTML = '<input type="text" id="value" placeholder="' + esc(ph) + '" autocomplete="off">';
    }
  }

  function render() {
    if (!state) return;
    var prevGuild = guildSel.value;
    guildSel.innerHTML = state.guilds.length
      ? state.guilds.map(function (g) {
          return '<option value="' + esc(g.id) + '">' + esc(g.name) + '</option>';
        }).join('')
      : '<option value="">（Botが参加しているサーバーがありません）</option>';
    guildSel.value = state.guildId || prevGuild || (state.guilds[0] && state.guilds[0].id) || '';
    var noGuild = document.getElementById('noGuild');
    var hasGuild = state.guilds.length > 0;
    noGuild.hidden = hasGuild;
    if (!hasGuild) {
      var reason = state.isOwner === false && state.botGuildCount > 0
        ? 'Botはサーバーに入っていますが、あなたが管理者（Administrator）のサーバーが見つかりません。管理者権限のあるアカウントでログインし直してください。'
        : 'Botがサーバーに入っていません。招待リンクから入れてください。';
      noGuild.firstChild.textContent = reason;
    }
    document.getElementById('status').textContent = hasGuild
      ? 'サーバー ' + state.guilds.length + '件 / チャンネル ' + state.channels.length + '件 / ロール ' + state.roles.length + '件を読み込みました。'
      : '選択できるサーバーがありません。下の案内を確認してください。';
    if (!hasGuild && CLIENT_ID) {
      document.getElementById('inviteLink').href =
        'https://discord.com/oauth2/authorize?client_id=' + encodeURIComponent(CLIENT_ID)
        + '&permissions=1099780156450&integration_type=0&scope=bot+applications.commands';
    }
    document.getElementById('add').disabled = !hasGuild;
    guildSel.disabled = !hasGuild;
    typeSel.disabled = !hasGuild;
    var isOwner = state.isOwner !== false;
    document.getElementById('keiForm').hidden = !isOwner;
    document.getElementById('listCard').hidden = !isOwner;
    document.getElementById('adminNote').hidden = isOwner;
    if (state.user && state.user.name) {
      document.getElementById('who').textContent =
        state.user.name + ' さん（' + (isOwner ? 'オーナー' : 'サーバー管理者') + '）';
    }
    var msgChannel = document.getElementById('msgChannel');
    var prevChannel = msgChannel.value;
    msgChannel.innerHTML = state.channels.length
      ? state.channels.map(function (c) {
          return '<option value="' + esc(c.id) + '"' + (c.canSend ? '' : ' disabled') + '>'
            + esc(c.name) + (c.canSend ? '' : '（Bot送信権限なし）') + '</option>';
        }).join('')
      : '<option value="">（送信できるチャンネルがありません）</option>';
    if (prevChannel && state.channels.some(function (c) { return c.id === prevChannel && c.canSend; })) {
      msgChannel.value = prevChannel;
    } else {
      var firstSendable = state.channels.find(function (c) { return c.canSend; });
      if (firstSendable) msgChannel.value = firstSendable.id;
    }
    var canSendHere = hasGuild && (state.sendableGuildIds || []).includes(state.guildId);
    document.getElementById('notMyGuild').hidden = canSendHere || !hasGuild;
    document.getElementById('sendMsg').disabled = !canSendHere || !state.channels.some(function (c) { return c.canSend; });
    var noChannel = document.getElementById('noChannel');
    if (!hasGuild) {
      noChannel.hidden = false;
      noChannel.textContent = 'サーバーが選択できないため、送信先チャンネルも表示できません。まずBotをサーバーに入れてください。';
    } else if (!state.channels.length) {
      noChannel.hidden = false;
      noChannel.textContent = 'このサーバーでBotが見えるテキストチャンネルがありません。チャンネル権限でBotのロールに「チャンネルを見る」を許可して、「更新」を押してください。';
    } else if (!state.channels.some(function (c) { return c.canSend; })) {
      noChannel.hidden = false;
      noChannel.textContent = 'チャンネルは見えていますが、Botに送信権限がありません。Botのロールに「メッセージを送信」と「埋め込みリンク」を許可して、「更新」を押してください。';
    } else {
      noChannel.hidden = true;
    }
    renderMaintenance();
    renderGuildSettings();
    renderOwnerGuilds();
    renderLogChannels();

    if (state.types.length) {
      var prevType = typeSel.value;
      typeSel.innerHTML = state.types.map(function (t) {
        return '<option value="' + esc(t.value) + '">' + esc(t.name) + '</option>';
      }).join('');
      if (prevType && state.types.some(function (t) { return t.value === prevType; })) typeSel.value = prevType;
    } else {
      typeSel.innerHTML = '<option value="">（種類を読み込めませんでした。再読み込みしてください）</option>';
    }
    renderValueArea();

    document.getElementById('total').textContent = '合計（計）: ' + state.total + '件';
    var list = document.getElementById('list');
    if (!state.entries.length) {
      list.innerHTML = '<p class="muted">まだ追加データはありません。上のフォームから追加すると、そのまま稼働します。</p>';
      return;
    }
    list.innerHTML = state.entries.slice().reverse().map(function (e) {
      return '<div class="entry"><div class="meta"><div class="type">#' + e.id + ' ' + esc(e.typeName)
        + '</div>' + esc(e.label) + '</div>'
        + '<button class="danger" data-del="' + e.id + '">削除</button></div>';
    }).join('');
    list.querySelectorAll('[data-del]').forEach(function (btn) {
      btn.onclick = function () { removeEntry(Number(btn.getAttribute('data-del'))); };
    });
  }


  // ---- サーバーごとの設定（認証・荒らし対策・削除ログ） ----
  var gsDirty = false;
  var gsGuildId = null;
  var GS_BOOLS = ['raidEnabled', 'raidAutoKickNewAccounts', 'raidSpamEnabled', 'messageLogEnabled', 'welcomeEnabled'];
  var GS_NUMBERS = ['minAccountAgeDays', 'raidJoinThreshold', 'raidWindowSeconds', 'raidDurationMinutes',
    'spamMessageLimit', 'spamWindowSeconds', 'spamMentionLimit', 'spamTimeoutMinutes'];
  var GS_CHANNELS = {
    logChannelId: '（自動検出・自動作成）',
    messageLogChannelId: '（管理ログに記録）',
    welcomeChannelId: '（自動）',
  };
  function gsEl(field) { return document.getElementById('gs_' + field); }
  function renderGuildSettings(force) {
    var card = document.getElementById('guildSettingsCard');
    var gs = state && state.guildSettings;
    if (!gs || !state.guildId) { card.hidden = true; return; }
    card.hidden = false;
    // 編集中（未保存）の入力を、自動更新や他操作の再描画で消さない
    if (!force && gsDirty && gsGuildId === state.guildId) return;
    gsGuildId = state.guildId;
    gsDirty = false;
    var v = gs.values || {};
    var locked = {};
    (gs.envLocked || []).forEach(function (f) { locked[f] = true; });

    var roleSel = gsEl('roleId');
    roleSel.innerHTML = '<option value="">（自動作成: ' + esc(v.roleName || '認証済み') + '）</option>'
      + state.roles.map(function (r) {
          return '<option value="' + esc(r.id) + '"' + (r.managed ? ' disabled' : '') + '>'
            + '@' + esc(r.name) + (r.managed ? '（Bot専用・指定不可）' : '') + '</option>';
        }).join('');
    roleSel.value = v.roleId || '';
    if (v.roleId && roleSel.value !== v.roleId) {
      roleSel.innerHTML += '<option value="' + esc(v.roleId) + '">（見つからないロール: ' + esc(v.roleId) + '）</option>';
      roleSel.value = v.roleId;
    }
    Object.keys(GS_CHANNELS).forEach(function (field) {
      var sel = gsEl(field);
      sel.innerHTML = '<option value="">' + esc(GS_CHANNELS[field]) + '</option>'
        + state.channels.map(function (c) {
            return '<option value="' + esc(c.id) + '"' + (c.canSend ? '' : ' disabled') + '>'
              + esc(c.name) + (c.canSend ? '' : '（Bot送信権限なし）') + '</option>';
          }).join('');
      sel.value = v[field] || '';
      if (v[field] && sel.value !== v[field]) {
        sel.innerHTML += '<option value="' + esc(v[field]) + '">（見つからないチャンネル: ' + esc(v[field]) + '）</option>';
        sel.value = v[field];
      }
    });
    GS_BOOLS.forEach(function (f) { gsEl(f).checked = v[f] !== false && v[f] !== null ? Boolean(v[f]) : f === 'raidAutoKickNewAccounts' ? false : true; });
    // 既定OFFの自動キックだけは値そのまま、それ以外は未設定をON扱いにする
    gsEl('raidAutoKickNewAccounts').checked = Boolean(v.raidAutoKickNewAccounts);
    GS_NUMBERS.forEach(function (f) { gsEl(f).value = v[f] == null ? '' : v[f]; });
    gsEl('roleName').value = v.roleName || '';
    gsEl('welcomeMessage').value = v.welcomeMessage || '';

    ['roleId', 'roleName', 'logChannelId', 'messageLogChannelId', 'welcomeChannelId', 'welcomeMessage']
      .concat(GS_BOOLS, GS_NUMBERS).forEach(function (f) {
        var el = gsEl(f);
        if (el) el.disabled = Boolean(locked[f]);
      });
    var envNote = document.getElementById('gsEnvNote');
    if (gs.envLocked && gs.envLocked.length) {
      envNote.hidden = false;
      envNote.textContent = '🔒 環境変数で固定中のため変更できない項目: ' + gs.envLocked.join('、')
        + '（Renderの環境変数を変更してください）';
    } else envNote.hidden = true;
    var warn = document.getElementById('gsWarnings');
    if (gs.warnings && gs.warnings.length) {
      warn.hidden = false;
      warn.textContent = '⚠️ ' + gs.warnings.join('\\n⚠️ ');
      warn.style.whiteSpace = 'pre-wrap';
    } else warn.hidden = true;
    document.getElementById('gsSave').disabled = false;
  }
  document.getElementById('gsForm').addEventListener('input', function () { gsDirty = true; });
  document.getElementById('gsForm').addEventListener('change', function () { gsDirty = true; });
  document.getElementById('gsReload').onclick = function () {
    gsDirty = false;
    loadState(guildSel.value);
  };
  document.getElementById('gsSave').onclick = function () {
    var msg6 = document.getElementById('msg6');
    if (!state || !state.guildId) { show(msg6, 'サーバーを選んでください', false); return; }
    var settings = {
      roleId: gsEl('roleId').value,
      roleName: gsEl('roleName').value.trim(),
      logChannelId: gsEl('logChannelId').value,
      messageLogChannelId: gsEl('messageLogChannelId').value,
      welcomeChannelId: gsEl('welcomeChannelId').value,
      welcomeMessage: gsEl('welcomeMessage').value.trim(),
    };
    GS_BOOLS.forEach(function (f) { settings[f] = gsEl(f).checked; });
    for (var i = 0; i < GS_NUMBERS.length; i++) {
      var f = GS_NUMBERS[i];
      var raw = gsEl(f).value;
      if (raw === '' || isNaN(Number(raw))) {
        show(msg6, '数値の項目をすべて入力してください（空欄があります）', false);
        gsEl(f).focus();
        return;
      }
      settings[f] = Number(raw);
    }
    var btn = document.getElementById('gsSave');
    btn.disabled = true;
    api('/api/admin/guild-settings', {
      method: 'POST',
      body: JSON.stringify({ guildId: state.guildId, settings: settings }),
    }).then(function (r) {
      btn.disabled = false;
      if (!r.data.ok) { show(msg6, r.data.error || '保存できませんでした', false); return; }
      gsDirty = false;
      if (r.data.state) { state = r.data.state; render(); renderGuildSettings(true); }
      show(msg6, r.data.message, true);
    }).catch(function () {
      btn.disabled = false;
      show(msg6, '通信エラー。保存できたか分からないため、「設定を読み直す」で確認してください。', false);
    });
  };

  // ---- 参加サーバー一覧（オーナー専用。APIもオーナー以外には返さない） ----
  function renderOwnerGuilds() {
    var card = document.getElementById('ownerGuildsCard');
    var guilds = state && Array.isArray(state.ownerGuilds) ? state.ownerGuilds : null;
    if (!guilds) { card.hidden = true; return; }
    card.hidden = false;
    var totals = state.ownerGuildTotals || {
      guildCount: guilds.length,
      memberCount: guilds.reduce(function (sum, g) { return sum + (g.memberCount || 0); }, 0),
    };
    document.getElementById('ownerGuildTotals').textContent =
      '合計 ' + totals.guildCount + 'サーバー / 合計メンバー ' + totals.memberCount + '人';
    var list = document.getElementById('ownerGuildList');
    if (!guilds.length) {
      list.innerHTML = '<p class="muted">Botはまだどのサーバーにも入っていません。</p>';
      return;
    }
    list.innerHTML = guilds.slice().sort(function (a, b) {
      return (b.memberCount || 0) - (a.memberCount || 0);
    }).map(function (g) {
      var joined = g.joinedAt ? new Date(g.joinedAt).toLocaleDateString('ja-JP') : '不明';
      var icon = g.icon
        ? '<img class="avatar" src="' + esc(g.icon) + '" alt="">'
        : '<img class="avatar" src="https://cdn.discordapp.com/embed/avatars/0.png" alt="">';
      return '<div class="guildrow">' + icon + '<div class="meta"><strong>' + esc(g.name)
        + '</strong><br><span class="muted">メンバー '
        + (g.memberCount == null ? '不明' : g.memberCount + '人')
        + ' / Bot参加日 ' + esc(joined) + ' / サーバーID ' + esc(g.id) + '</span></div></div>';
    }).join('');
  }

  // ---- メッセージログ・リプライ返信 ----
  var logTab = 'messages';
  var logData = null; // { guildId, channelId, messages, history, hasMore, canSend }
  var logSeq = 0;
  var openReplyId = null;

  function fmtTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return isNaN(d.getTime()) ? '' : d.toLocaleString('ja-JP');
  }
  function fmtBytes(size) {
    if (size == null || isNaN(size)) return '';
    if (size < 1024) return size + 'B';
    if (size < 1048576) return (size / 1024).toFixed(1) + 'KB';
    return (size / 1048576).toFixed(1) + 'MB';
  }
  function isImageAttachment(a) {
    return Boolean(a && ((a.contentType && a.contentType.indexOf('image/') === 0)
      || /\\.(png|jpe?g|gif|webp|avif)(\\?|$)/i.test(a.name || a.url || '')));
  }
  function attachHtml(attachments) {
    if (!attachments || !attachments.length) return '';
    return '<div class="attach">' + attachments.map(function (a) {
      var meta = [a.contentType || '', fmtBytes(a.size),
        a.width && a.height ? a.width + '×' + a.height : '',
        a.spoiler ? 'ネタバレ表示' : '',
        a.description ? '説明: ' + a.description : ''].filter(Boolean).join(' / ');
      var preview = isImageAttachment(a) && !a.spoiler
        ? '<a href="' + esc(a.url) + '" target="_blank" rel="noopener noreferrer">'
          + '<img src="' + esc(a.url) + '" alt="' + esc(a.name) + '" loading="lazy"></a>'
        : '';
      return '<div class="attachitem">📎 <a href="' + esc(a.url)
        + '" target="_blank" rel="noopener noreferrer">' + esc(a.name) + '</a>'
        + (meta ? ' <span class="muted">（' + esc(meta) + '）</span>' : '')
        + preview + '</div>';
    }).join('') + '</div>';
  }
  function embedsHtml(embeds) {
    if (!embeds || !embeds.length) return '';
    return embeds.map(function (e) {
      var title = e.title
        ? '<div class="embedtitle">' + (e.url
          ? '<a href="' + esc(e.url) + '" target="_blank" rel="noopener noreferrer">'
            + esc(e.title) + '</a>'
          : esc(e.title)) + '</div>'
        : '';
      var fields = (e.fields || []).map(function (f) {
        return '<div class="embedfield"><strong>' + esc(f.name) + '</strong><br>'
          + esc(f.value) + '</div>';
      }).join('');
      var image = e.imageUrl || e.thumbnailUrl;
      return '<div class="embedcard">🖼️ 埋め込み'
        + (e.providerName ? ' <span class="muted">' + esc(e.providerName) + '</span>' : '')
        + (e.authorName ? '<div class="muted">' + esc(e.authorName) + '</div>' : '')
        + title
        + (e.description ? '<div class="embeddesc">' + esc(e.description) + '</div>' : '')
        + fields
        + (image ? '<a href="' + esc(image) + '" target="_blank" rel="noopener noreferrer">'
          + '<img class="embedimg" src="' + esc(image) + '" alt="埋め込み画像" loading="lazy"></a>' : '')
        + (e.videoUrl ? '<div class="detail">🎬 <a href="' + esc(e.videoUrl)
          + '" target="_blank" rel="noopener noreferrer">動画を開く</a></div>' : '')
        + (e.footerText ? '<div class="muted">' + esc(e.footerText) + '</div>' : '')
        + '</div>';
    }).join('');
  }
  function stickersHtml(item) {
    var stickers = item.stickers || [];
    if (!stickers.length) {
      return item.stickerCount
        ? '<div class="detail">🏷️ スタンプ' + esc(item.stickerCount) + '件</div>' : '';
    }
    return '<div>' + stickers.map(function (st) {
      var img = st.url
        ? '<img src="' + esc(st.url) + '" alt="' + esc(st.name) + '" loading="lazy">' : '';
      return '<span class="sticker">' + img + '🏷️ ' + esc(st.name) + '</span>';
    }).join('') + '</div>';
  }
  function reactionsHtml(reactions) {
    if (!reactions || !reactions.length) return '';
    return '<div class="reactions">' + reactions.map(function (r) {
      var emoji = r.emojiUrl
        ? '<img src="' + esc(r.emojiUrl) + '" alt="' + esc(r.emojiName) + '">'
        : esc(r.emojiName);
      return '<span class="reaction">' + emoji + ' ×' + esc(r.count) + '</span>';
    }).join('') + '</div>';
  }
  function otherDetailsHtml(item) {
    var html = '';
    if (item.poll && (item.poll.question || (item.poll.answers || []).length)) {
      html += '<div class="detail">📊 投票'
        + (item.poll.question ? '「' + esc(item.poll.question) + '」' : '')
        + ((item.poll.answers || []).length
          ? '<br>選択肢: ' + item.poll.answers.map(function (a) {
              return esc(a.text) + (a.voteCount != null ? '（' + esc(a.voteCount) + '票）' : '');
            }).join(' / ')
          : '')
        + '</div>';
    }
    (item.snapshots || []).forEach(function (snap) {
      html += '<div class="detail">↪️ 転送メッセージ'
        + (snap.content ? ': ' + esc(snap.content) : '') + '</div>'
        + attachHtml(snap.attachments) + embedsHtml(snap.embeds) + stickersHtml(snap);
    });
    if ((item.components || []).length) {
      html += '<div class="detail">🔘 '
        + item.components.map(function (c) {
            return esc(c.label || c.customId || 'ボタン・メニュー')
              + ((c.options || []).length ? '（' + esc(c.options.join('、')) + '）' : '');
          }).join('、')
        + '</div>';
    }
    return html;
  }
  function messageDetailsHtml(item) {
    return attachHtml(item.attachments) + embedsHtml(item.embeds)
      + stickersHtml(item) + otherDetailsHtml(item) + reactionsHtml(item.reactions);
  }
  function logCanView() {
    return Boolean(state && state.guildId
      && (state.sendableGuildIds || []).includes(state.guildId));
  }

  function renderLogChannels() {
    var sel = document.getElementById('logChannel');
    var prev = sel.value;
    var readable = state ? state.channels.filter(function (c) { return c.canRead; }) : [];
    sel.innerHTML = readable.length
      ? readable.map(function (c) {
          return '<option value="' + esc(c.id) + '">' + esc(c.name)
            + (c.canSend ? '' : '（返信不可・Bot送信権限なし）') + '</option>';
        }).join('')
      : '<option value="">（見られるチャンネルがありません）</option>';
    if (prev && readable.some(function (c) { return c.id === prev; })) sel.value = prev;
    var canView = logCanView();
    document.getElementById('logNotMyGuild').hidden = canView || !state || !state.guildId;
    sel.disabled = !canView || !readable.length;
    document.getElementById('logReload').disabled = !canView || !readable.length;
    if (!canView || !readable.length) {
      logData = null;
      document.getElementById('logList').innerHTML = '';
      document.getElementById('logMore').hidden = true;
      document.getElementById('logStatus').textContent = !state || !state.guildId
        ? 'サーバーを選んでください。'
        : !canView
          ? '自分が管理者のサーバーを選ぶとログが見られます。'
          : 'Botが見られるチャンネルがありません。チャンネル権限でBotのロールに「チャンネルを見る」「メッセージ履歴を読む」を許可してください。';
      return;
    }
    // 同じサーバー・チャンネルを既に読み込み済みなら再取得しない
    if (logData && logData.guildId === state.guildId && logData.channelId === sel.value) {
      renderLogList();
      return;
    }
    loadMessages('');
  }

  function loadMessages(before) {
    var sel = document.getElementById('logChannel');
    if (!state || !state.guildId || !sel.value || !logCanView()) return;
    var seq = ++logSeq;
    var guildId = state.guildId;
    var channelId = sel.value;
    var msg5 = document.getElementById('msg5');
    document.getElementById('logStatus').textContent = 'ログを読み込み中…';
    api('/api/admin/messages?guildId=' + encodeURIComponent(guildId)
      + '&channelId=' + encodeURIComponent(channelId)
      + (before ? '&before=' + encodeURIComponent(before) : ''))
      .then(function (r) {
        if (seq !== logSeq) return;
        if (!r.data.ok) {
          document.getElementById('logStatus').textContent = '';
          show(msg5, r.data.error || 'ログを読み込めませんでした', false);
          return;
        }
        if (before && logData && logData.guildId === guildId && logData.channelId === channelId) {
          logData.messages = r.data.messages.concat(logData.messages);
          logData.hasMore = r.data.hasMore;
          logData.canSend = r.data.channel.canSend;
        } else {
          logData = {
            guildId: guildId,
            channelId: channelId,
            messages: r.data.messages,
            history: r.data.history,
            hasMore: r.data.hasMore,
            canSend: r.data.channel.canSend,
            messageLogEnabled: r.data.messageLogEnabled,
          };
          openReplyId = null;
        }
        show(msg5, '', true);
        renderLogList();
      })
      .catch(function () {
        if (seq !== logSeq) return;
        document.getElementById('logStatus').textContent = '';
        show(msg5, '通信エラー。Botが起動中か確認して、「ログ更新」を押してください。', false);
      });
  }

  function renderLogList() {
    var list = document.getElementById('logList');
    document.getElementById('tabMessages').className = logTab === 'messages' ? 'active' : '';
    document.getElementById('tabHistory').className = logTab === 'history' ? 'active' : '';
    if (!logData) { list.innerHTML = ''; return; }
    if (logTab === 'history') {
      document.getElementById('logMore').hidden = true;
      document.getElementById('logStatus').textContent =
        'このチャンネルの削除・編集履歴 ' + logData.history.length + '件（直近50件まで・新しい順）'
        + (logData.messageLogEnabled === false
          ? '。※削除ログは現在OFFです（/削除ログ設定 でONにできます）' : '');
      if (!logData.history.length) {
        list.innerHTML = '<p class="muted">このチャンネルの削除・編集履歴はまだありません。</p>';
        return;
      }
      list.innerHTML = logData.history.map(function (e) {
        var badge = e.type === 'delete'
          ? '<span class="badge delete">🗑️ 削除</span>'
          : '<span class="badge edit">✏️ 編集</span>';
        var main = e.type === 'delete'
          ? esc(e.displayContent || e.content || '（内容を取得できませんでした）')
          : '編集前: ' + esc(e.displayBefore || e.before || '（内容を取得できませんでした）')
            + '\\n編集後: ' + esc(e.displayAfter || e.after || '（内容を取得できませんでした）');
        return '<div class="logmsg">'
          + (e.authorAvatar ? '<img class="avatar" src="' + esc(e.authorAvatar) + '" alt="">' : '')
          + '<div class="body"><div class="head">' + badge + ' <strong>'
          + esc(e.authorTag || '不明な投稿者') + '</strong> '
          + esc(fmtTime(e.at)) + (e.channelName ? ' ' + esc(e.channelName) : '')
          + '</div><div class="content">' + main + '</div>'
          + messageDetailsHtml(e) + '</div></div>';
      }).join('');
      return;
    }
    document.getElementById('logStatus').textContent =
      '直近メッセージ ' + logData.messages.length + '件（古い順）'
      + (logData.canSend ? '' : '。このチャンネルではBotに送信権限がないため返信できません。');
    document.getElementById('logMore').hidden = !logData.hasMore || !logData.messages.length;
    if (!logData.messages.length) {
      list.innerHTML = '<p class="muted">このチャンネルにはまだメッセージがありません。</p>';
      return;
    }
    list.innerHTML = logData.messages.map(function (m) {
      var author = m.author || { name: '不明', avatar: '', bot: false };
      var notes = [];
      if (m.editedAt) notes.push('編集済み');
      if (m.pinned) notes.push('ピン留め');
      if (m.replyToMessageId) notes.push('返信');
      var replyForm = openReplyId === m.id
        ? '<div class="replyForm">'
          + '<textarea id="replyContent" maxlength="4000" placeholder="返信内容を入力"></textarea>'
          + '<label class="check"><input type="checkbox" id="replyMentions">'
          + '<span>返信先とメンションへ通知する（上限5件。@everyone / @here は使えません）</span></label>'
          + '<p class="row"><button data-reply-send="' + esc(m.id) + '">Botでリプライ返信する</button>'
          + '<button class="sub" data-reply-cancel="1">キャンセル</button></p></div>'
        : '';
      return '<div class="logmsg">'
        + (author.avatar ? '<img class="avatar" src="' + esc(author.avatar) + '" alt="">' : '')
        + '<div class="body"><div class="head"><strong>' + esc(author.name) + '</strong>'
        + (author.bot ? ' <span class="badge bot">BOT</span>' : '')
        + ' ' + esc(fmtTime(m.createdAt))
        + (notes.length ? '（' + esc(notes.join('・')) + '）' : '')
        + '</div><div class="content">'
        + esc(m.displayContent || m.content || '（内容を取得できませんでした）') + '</div>'
        + messageDetailsHtml(m)
        + (logData.canSend && openReplyId !== m.id
          ? '<div class="actions"><button class="sub" data-reply="' + esc(m.id) + '">↩️ 返信</button></div>'
          : '')
        + replyForm + '</div></div>';
    }).join('');
    list.querySelectorAll('[data-reply]').forEach(function (btn) {
      btn.onclick = function () {
        openReplyId = btn.getAttribute('data-reply');
        renderLogList();
        var area = document.getElementById('replyContent');
        if (area) area.focus();
      };
    });
    list.querySelectorAll('[data-reply-cancel]').forEach(function (btn) {
      btn.onclick = function () { openReplyId = null; renderLogList(); };
    });
    list.querySelectorAll('[data-reply-send]').forEach(function (btn) {
      btn.onclick = function () { sendReply(btn.getAttribute('data-reply-send'), btn); };
    });
  }

  function sendReply(messageId, btn) {
    var msg5 = document.getElementById('msg5');
    var area = document.getElementById('replyContent');
    var content = area ? area.value.trim() : '';
    if (!content) { show(msg5, '返信内容を入力してください', false); return; }
    var allowMentions = document.getElementById('replyMentions').checked;
    if (allowMentions && !confirm('返信先とメンションへ通知されます。送信しますか？')) return;
    btn.disabled = true;
    api('/api/admin/reply', {
      method: 'POST',
      body: JSON.stringify({
        guildId: logData.guildId,
        channelId: logData.channelId,
        replyToMessageId: messageId,
        content: content,
        allowMentions: allowMentions,
      }),
    }).then(function (r) {
      btn.disabled = false;
      if (!r.data.ok) { show(msg5, r.data.error || '返信できませんでした', false); return; }
      openReplyId = null;
      show(msg5, r.data.message, true);
      loadMessages('');
    }).catch(function () { btn.disabled = false; show(msg5, '通信エラー', false); });
  }

  document.getElementById('logChannel').onchange = function () { logData = null; loadMessages(''); };
  document.getElementById('logReload').onclick = function () { loadMessages(''); };
  document.getElementById('logMore').onclick = function () {
    if (logData && logData.messages.length) loadMessages(logData.messages[0].id);
  };
  document.getElementById('tabMessages').onclick = function () { logTab = 'messages'; renderLogList(); };
  document.getElementById('tabHistory').onclick = function () { logTab = 'history'; renderLogList(); };

  function renderMaintenance() {
    var m = (state && state.maintenance) || { enabled: false, reason: '', stopped: {}, categories: [] };
    var isOwner = !state || state.isOwner !== false;
    var stoppedNames = (m.categories || []).filter(function (c) {
      return m.stopped && m.stopped[c.value];
    }).map(function (c) { return c.name; });
    document.getElementById('maintenanceState').textContent = m.enabled
      ? '🛠️ メンテナンス中です。停止中: ' + (stoppedNames.join('、') || 'なし')
        + '（認証と管理系は通常どおり）。'
        + (m.reason ? ' 理由: ' + m.reason : '')
        + (m.updatedAt ? '（開始: ' + new Date(m.updatedAt).toLocaleString('ja-JP') + '）' : '')
      : '✅ 通常運転中です。';
    document.getElementById('maintenanceForm').hidden = !isOwner;
    document.getElementById('maintenanceNote').hidden = isOwner;
    document.getElementById('maintenanceOn').disabled = m.enabled;
    document.getElementById('maintenanceUpdate').disabled = !m.enabled;
    document.getElementById('maintenanceOff').disabled = !m.enabled;
    if (m.enabled && m.reason) document.getElementById('maintenanceReason').value = m.reason;
    var area = document.getElementById('maintenanceCategories');
    area.innerHTML = (m.categories || []).map(function (c) {
      var checked = m.stopped && m.stopped[c.value] ? ' checked' : '';
      var disabled = isOwner ? '' : ' disabled';
      return '<label class="check"><input type="checkbox" data-maint="' + esc(c.value) + '"'
        + checked + disabled + '><span><strong>' + esc(c.name) + 'を停止する</strong>'
        + (c.note ? '<br><span class="muted">' + esc(c.note) + '</span>' : '')
        + '</span></label>';
    }).join('');
  }

  function maintenanceSelection() {
    var stopped = {};
    document.querySelectorAll('[data-maint]').forEach(function (el) {
      stopped[el.getAttribute('data-maint')] = el.checked;
    });
    return stopped;
  }

  function setMaintenance(enabled) {
    var msg4 = document.getElementById('msg4');
    var stopped = maintenanceSelection();
    var names = ((state && state.maintenance && state.maintenance.categories) || [])
      .filter(function (c) { return stopped[c.value]; })
      .map(function (c) { return c.name; });
    if (enabled && state && state.maintenance && state.maintenance.enabled) {
      if (!confirm('停止する機能を更新しますか？停止中: ' + (names.join('、') || 'なし'))) return;
    } else if (enabled) {
      if (!confirm('メンテナンスを開始しますか？停止する機能: ' + (names.join('、') || 'なし')
        + '（認証と管理系は動き続けます）')) return;
    } else if (!confirm('メンテナンスを終了して通常運転に戻しますか？')) return;
    document.getElementById('maintenanceOn').disabled = true;
    document.getElementById('maintenanceUpdate').disabled = true;
    document.getElementById('maintenanceOff').disabled = true;
    api('/api/admin/maintenance', {
      method: 'POST',
      body: JSON.stringify({
        enabled: enabled,
        reason: document.getElementById('maintenanceReason').value.trim(),
        stopped: stopped,
      }),
    }).then(function (r) {
      if (!r.data.ok) { show(msg4, r.data.error || '切り替えできませんでした', false); renderMaintenance(); return; }
      if (state) state.maintenance = r.data.maintenance;
      renderMaintenance();
      show(msg4, r.data.message, true);
    }).catch(function () { show(msg4, '通信エラー。切り替わったか分からないため、再読み込みして状態を確認してください。', false); });
  }
  document.getElementById('maintenanceOn').onclick = function () { setMaintenance(true); };
  document.getElementById('maintenanceUpdate').onclick = function () { setMaintenance(true); };
  document.getElementById('maintenanceOff').onclick = function () { setMaintenance(false); };

  var loadSeq = 0;
  function loadState(guildIdArg) {
    // guildIdは引数で受け取る。未描画のselectのvalueに頼ると空のまま
    // 読み込みを繰り返して一覧が出なくなるため。
    var guildId = typeof guildIdArg === 'string' ? guildIdArg : (guildSel.value || '');
    var seq = ++loadSeq;
    document.getElementById('status').textContent = '読み込み中…';
    api('/api/admin/state' + (guildId ? '?guildId=' + encodeURIComponent(guildId) : ''))
      .then(function (r) {
        if (seq !== loadSeq) return;
        if (!r.data.ok) {
          document.getElementById('status').textContent = '';
          show(msg2, r.data.error || '読み込めませんでした。再読み込みしてください。', false);
          if (r.status === 401) show(msg, r.data.error || 'ログインが必要です', false);
          return;
        }
        state = r.data;
        render();
      })
      .catch(function () {
        if (seq !== loadSeq) return;
        document.getElementById('status').textContent = '';
        show(msg2, '通信エラー。Botが起動中か確認して、「更新」を押してください。', false);
      });
  }

  guildSel.onchange = function () { loadState(guildSel.value); };
  typeSel.onchange = renderValueArea;
  document.getElementById('reload').onclick = function () { loadState(guildSel.value); };

  document.getElementById('add').onclick = function () {
    var valueEl = document.getElementById('value');
    var value = valueEl ? valueEl.value.trim() : '';
    if (!guildSel.value) { show(msg2, 'サーバーを選んでください', false); return; }
    if (!value) { show(msg2, '値を入力してください', false); return; }
    var btn = document.getElementById('add');
    btn.disabled = true;
    api('/api/admin/entries', {
      method: 'POST',
      body: JSON.stringify({ guildId: guildSel.value, type: typeSel.value, value: value }),
    }).then(function (r) {
      btn.disabled = false;
      if (!r.data.ok) { show(msg2, r.data.error || '追加できませんでした', false); return; }
      state = r.data.state;
      render();
      show(msg2, r.data.message + (r.data.effect ? '\\n' + r.data.effect : ''), true);
      var v = document.getElementById('value');
      if (v && v.tagName === 'INPUT') v.value = '';
    }).catch(function () { btn.disabled = false; show(msg2, '通信エラー', false); });
  };

  var msgContent = document.getElementById('msgContent');
  msgContent.oninput = function () {
    document.getElementById('msgCount').textContent = msgContent.value.length;
  };
  document.getElementById('sendMsg').onclick = function () {
    var msg3 = document.getElementById('msg3');
    var channelId = document.getElementById('msgChannel').value;
    var content = msgContent.value.trim();
    if (!guildSel.value) { show(msg3, 'サーバーを選んでください', false); return; }
    if (!channelId) { show(msg3, '送信先チャンネルを選んでください', false); return; }
    if (!content) { show(msg3, 'メッセージ本文を入力してください', false); return; }
    var allowMentions = document.getElementById('msgMentions').checked;
    if (allowMentions && !confirm('メンションが有効です。@everyone なども通知されます。送信しますか？')) return;
    var btn = document.getElementById('sendMsg');
    btn.disabled = true;
    api('/api/admin/message', {
      method: 'POST',
      body: JSON.stringify({
        guildId: guildSel.value,
        channelId: channelId,
        title: document.getElementById('msgTitle').value.trim(),
        content: content,
        allowMentions: allowMentions,
      }),
    }).then(function (r) {
      btn.disabled = false;
      if (!r.data.ok) { show(msg3, r.data.error || '送信できませんでした', false); return; }
      show(msg3, r.data.message, true);
      msgContent.value = '';
      document.getElementById('msgTitle').value = '';
      document.getElementById('msgMentions').checked = false;
      document.getElementById('msgCount').textContent = '0';
    }).catch(function () { btn.disabled = false; show(msg3, '通信エラー', false); });
  };

  function removeEntry(entryId) {
    if (!confirm('この追加データを削除しますか？')) return;
    api('/api/admin/entries/delete', {
      method: 'POST',
      body: JSON.stringify({ guildId: guildSel.value, entryId: entryId }),
    }).then(function (r) {
      if (!r.data.ok) { show(msg2, r.data.error || '削除できませんでした', false); return; }
      state = r.data.state;
      render();
      show(msg2, r.data.message, true);
    }).catch(function () { show(msg2, '通信エラー', false); });
  }
})();
</script>
</body>
</html>`;
}

/**
 * 管理ページ系ルートを処理する。処理したら true、対象外なら false。
 * deps: { client, sendLog, onError }
 */
async function handleAdminRoute(req, res, url, deps = {}) {
  try {
    if (url.pathname === '/admin' && req.method === 'GET') {
      sendPageHtml(req, res, adminPageHtml());
      return true;
    }
    if (url.pathname === '/runner' && req.method === 'GET') {
      // コードファイル起動の専用ページ。ページ自体はログイン画面で、
      // 利用可否はログイン後のAPI側でオーナー判定を必須にする。
      sendPageHtml(req, res, runnerPageHtml());
      return true;
    }
    if (url.pathname === '/api/admin/login' && req.method === 'POST') {
      await handleLogin(req, res, deps);
      return true;
    }
    if (url.pathname === '/api/admin/logout' && req.method === 'POST') {
      handleLogout(req, res);
      return true;
    }
    if (url.pathname === '/api/admin/state' && req.method === 'GET') {
      const session = requireSession(req, res);
      if (!session) return true;
      session.sendGuilds = await adminGuildIds(deps.client, session.uid);
      if (!isOwnerId(session.uid)) session.guilds = session.sendGuilds;
      sendAdminJson(res, 200, statePayload(deps.client, url.searchParams.get('guildId'), session));
      return true;
    }
    if (url.pathname === '/api/admin/entries' && req.method === 'POST') {
      await handleAddEntry(req, res, deps);
      return true;
    }
    if (url.pathname === '/api/admin/entries/delete' && req.method === 'POST') {
      await handleDeleteEntry(req, res, deps);
      return true;
    }
    if (url.pathname === '/api/admin/message' && req.method === 'POST') {
      await handleSendMessage(req, res, deps);
      return true;
    }
    if (url.pathname === '/api/admin/messages' && req.method === 'GET') {
      await handleMessages(req, res, deps, url);
      return true;
    }
    if (url.pathname === '/api/admin/reply' && req.method === 'POST') {
      await handleSendMessage(req, res, deps, { requireReply: true });
      return true;
    }
    if (url.pathname === '/api/admin/guild-settings' && req.method === 'POST') {
      await handleGuildSettings(req, res, deps);
      return true;
    }
    if (url.pathname === '/api/admin/maintenance' && req.method === 'POST') {
      await handleMaintenance(req, res, deps);
      return true;
    }
    if (url.pathname === '/api/admin/status' && req.method === 'GET') {
      await handleStatus(req, res, deps);
      return true;
    }
    if (url.pathname === '/api/admin/scripts' && req.method === 'GET') {
      handleScriptsList(req, res);
      return true;
    }
    const scriptAction = url.pathname.match(/^\/api\/admin\/scripts\/(upload|upload-multi|run|stop|delete|publish|configure|ping|replace|code|update-code|restart|install|install-cancel|create-tts-bot|create-sample)$/);
    if (scriptAction && req.method === 'POST') {
      await handleScriptAction(req, res, scriptAction[1]);
      return true;
    }
    // 起動中Webアプリ/HTML: オーナー用（要オーナー認証）と公開用（公開ON時のみ）
    const ownerApp = url.pathname.match(/^\/runner\/app\/([a-f0-9]{16})(\/.*)?$/);
    if (ownerApp) {
      const session = currentSession(req);
      if (!session || !isOwnerId(session.uid)) {
        res.writeHead(401, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        res.end('<!doctype html><html lang="ja"><head><meta charset="utf-8">'
          + '<meta name="viewport" content="width=device-width, initial-scale=1">'
          + '<title>オーナー専用</title></head>'
          + '<body style="font-family:system-ui,sans-serif;background:#1e1f22;color:#f2f3f5;padding:24px">'
          + '<h1 style="font-size:20px">オーナー専用ページです</h1>'
          + '<p><a href="/runner" >/runner</a> でオーナーログインしてから開いてください。</p>'
          + '</body></html>');
        return true;
      }
      return scriptsRunner.handleAppRequest(
        req, res, ownerApp[1], ownerApp[2] || '/', url.search, 'owner',
      );
    }
    const publicApp = url.pathname.match(/^\/app\/([a-f0-9]{16})(\/.*)?$/);
    if (publicApp) {
      return scriptsRunner.handleAppRequest(
        req, res, publicApp[1], publicApp[2] || '/', url.search, 'public',
      );
    }
    return false;
  } catch (err) {
    let errorId = null;
    if (deps.onError) {
      errorId = await deps.onError(`管理ページAPI ${url.pathname}`, err).catch((reportErr) => {
        console.error('管理ページエラーの報告に失敗:', reportErr);
        console.error('管理ページエラー:', err);
        return null;
      });
    } else {
      console.error('管理ページエラー:', err);
    }
    if (!res.headersSent) {
      sendAdminJson(res, 500, {
        ok: false,
        error: `サーバーエラーが発生しました${errorId ? `（エラーID: ${errorId}）` : ''}`,
        ...(errorId ? { errorId } : {}),
      });
    }
    return true;
  }
}

/** WebSocket Upgradeを起動中Webアプリへ中継する（オーナー用/公開用） */
function handleAdminUpgrade(req, socket, head) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return true; }
  const ownerApp = url.pathname.match(/^\/runner\/app\/([a-f0-9]{16})(\/.*)?$/);
  if (ownerApp) {
    const session = currentSession(req);
    if (!session || !isOwnerId(session.uid)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }
    return scriptsRunner.handleAppUpgrade(
      req, socket, head, ownerApp[1], ownerApp[2] || '/', url.search, 'owner',
    );
  }
  const publicApp = url.pathname.match(/^\/app\/([a-f0-9]{16})(\/.*)?$/);
  if (publicApp) {
    return scriptsRunner.handleAppUpgrade(
      req, socket, head, publicApp[1], publicApp[2] || '/', url.search, 'public',
    );
  }
  socket.destroy();
  return true;
}

module.exports = {
  handleAdminRoute, handleAdminUpgrade, adminPageHtml, runnerPageHtml, issueSession, verifySession,
  checkMessageContent, statusPayload, guildSettingsPayload, parseGuildSettingsPatch, GUILD_SETTING_FIELDS,
};
