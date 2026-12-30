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
 * - GET  /api/admin/state    : Bot参加サーバー一覧・種類・追加済み一覧（要セッション）
 * - POST /api/admin/entries  : /計 と同じデータを追加して即時稼働（要セッション）
 * - POST /api/admin/entries/delete : 追加データを取り除く（要セッション）
 * - POST /api/admin/message  : Bot経由でチャンネルへEmbedメッセージ送信（要セッション）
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
const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { getSettings, isOwnerId } = require('./settings');
const { getMaintenance, setMaintenance, isStopped, maintenanceMessage } = require('./maintenance');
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
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 20000) {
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
  const ids = [];
  for (const guild of client.guilds.cache.values()) {
    if (guild.ownerId === String(userId)) { ids.push(guild.id); continue; }
    const member = guild.members.cache.get(String(userId))
      || await guild.members.fetch(String(userId)).catch(() => null);
    if (member && member.permissions && member.permissions.has(PermissionFlagsBits.Administrator)) {
      ids.push(guild.id);
    }
  }
  return ids;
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

function statePayload(client, guildId, session = null) {
  const owner = session ? isOwnerId(session.uid) : true;
  const allowed = session && Array.isArray(session.guilds) ? new Set(session.guilds) : null;
  const guilds = guildList(client).filter((g) => owner || !allowed || allowed.has(g.id));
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
            const parent = channel.parent && channel.parent.name ? `${channel.parent.name} / ` : '';
            return { id: channel.id, name: `${parent}#${channel.name}`, canSend };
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
    maintenance: getMaintenance(),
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
    state: statePayload(deps.client, guild.id, session),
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
    state: statePayload(deps.client, guild.id, session),
  });
}

async function handleSendMessage(req, res, deps) {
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
  // 同じ内容の連投防止（5分以内・同じサーバー）
  const sendHash = crypto.createHash('sha256').update(`${title}\n${content}`).digest('hex');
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
  const sent = await channel.send({
    ...(mentionLine ? { content: mentionLine } : {}),
    embeds: [embed],
    allowedMentions: allowMentions
      ? { parse: ['users', 'roles', 'everyone'] }
      : { parse: [] },
  });

  recentSends.set(recentKey, { hash: sendHash, at: Date.now() });
  recordSend(session.uid);
  if (deps.sendLog) {
    await deps.sendLog(
      guild,
      getSettings(guild.id),
      new EmbedBuilder()
        .setTitle('📨 管理ページからメッセージ送信')
        .setColor(0x5865f2)
        .setAuthor({ name: senderName, iconURL: icon })
        .setDescription(
          `送信者: <@${session.uid}>（${senderName}）\n送信先: <#${channel.id}>\n`
          + `メンション: ${allowMentions ? '許可' : '無効'}\n`
          + `内容:\n${content.slice(0, 1000)}${content.length > 1000 ? '…' : ''}`)
        .setTimestamp(),
    ).catch((err) => console.error('メッセージ送信のログ送信に失敗:', err));
  }
  return sendAdminJson(res, 200, {
    ok: true,
    message: `✅ #${channel.name} に送信しました（送信者: ${senderName} と表示されます）`,
    messageId: sent.id,
    url: sent.url || null,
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

// ---------- 管理ページHTML ----------

function adminPageHtml() {
  const clientId = process.env.CLIENT_ID || '';
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>管理ページ（オーナー・サーバー管理者専用）</title>
<style>
  * { box-sizing: border-box; }
  [hidden] { display:none !important; }
  html, body { max-width:100%; overflow-x:hidden; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background:#1e1f22; color:#f2f3f5; margin:0; padding:24px 16px; }
  .wrap { width:100%; max-width:640px; margin:0 auto; min-width:0; }
  .card { background:#2b2d31; border-radius:16px; padding:20px; margin-bottom:16px; min-width:0; overflow-wrap:anywhere; }
  .alert { background:#3a2d1e; border:1px solid #f0b232; border-radius:12px; padding:16px; margin:16px 0; line-height:1.7; }
  .alert a { color:#f0b232; font-weight:700; word-break:break-all; }
  @media (min-width: 900px) {
    body { padding:40px 24px; }
    .wrap { max-width:960px; }
    #main { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:16px; align-items:start; }
    #main[hidden] { display:none !important; }
    #main .card { margin-bottom:0; }
    #messageCard, #maintenanceCard { grid-column:1 / -1; }
  }
  @media (max-width: 520px) {
    body { padding:12px; }
    .card { padding:16px; border-radius:12px; }
    button, a.btn { max-width:100%; }
  }
  h1 { font-size:20px; margin:0 0 8px; }
  h2 { font-size:16px; margin:0 0 12px; }
  .muted { color:#b5bac1; font-size:13px; line-height:1.7; }
  label { display:block; font-size:13px; color:#b5bac1; margin:14px 0 6px; }
  select, input[type="text"], textarea { display:block; width:100%; max-width:100%; min-width:0; padding:12px; border-radius:10px; border:1px solid #3f4147;
    background:#1e1f22; color:#f2f3f5; font-size:16px; text-overflow:ellipsis; }
  button, a.btn { display:inline-block; background:#5865f2; color:#fff; border:0; border-radius:10px;
    padding:13px 20px; font-size:16px; font-weight:700; cursor:pointer; text-decoration:none; }
  button:disabled { opacity:.5; }
  button.sub { background:#3f4147; font-size:14px; padding:10px 14px; }
  button.danger { background:#da373c; font-size:13px; padding:8px 12px; }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
  .grow { flex:1 1 auto; min-width:0; }
  button, a.btn { white-space:nowrap; }
  .entry { display:flex; gap:10px; align-items:center; background:#1e1f22; border-radius:10px;
    padding:10px 12px; margin-bottom:8px; }
  .entry .meta { flex:1; min-width:0; word-break:break-all; font-size:14px; }
  .entry .type { color:#b5bac1; font-size:12px; }
  #msg { white-space:pre-wrap; font-size:14px; line-height:1.6; }
  .ok { color:#57f287; } .err { color:#f04747; }
  img.avatar { width:40px; height:40px; border-radius:50%; vertical-align:middle; }
  textarea { resize:vertical; min-height:110px; line-height:1.6; font-family:inherit; }
  .check { display:flex; gap:8px; align-items:flex-start; font-size:14px; color:#dbdee1; margin:14px 0; }
  .check input { width:20px; height:20px; margin-top:1px; flex:0 0 auto; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card" id="loginCard">
    <h1>🧮 管理ページ（オーナー・サーバー管理者専用）</h1>
    <p class="muted">サイトから /計 の追加稼働データ（オーナー専用）と、Bot経由のメッセージ送信ができます。<br>
    Discord公式の認証画面で本人確認をしてから使えます（セッションは30分）。</p>
    <p><a class="btn" id="login" href="#">Discordでログイン</a></p>
    <p id="msg"></p>
  </div>

  <div id="main" hidden>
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
      <p class="muted" id="adminNote" hidden>サーバー管理者としてログイン中です。/計 の追加はオーナー専用のため、下の「メッセージ送信」だけ使えます。</p>
    </div>
    <div class="card" id="listCard">
      <div class="row"><h2 class="grow" style="margin:0">追加済み一覧</h2>
      <button class="sub" id="reload">更新</button></div>
      <p class="muted" id="total"></p>
      <div id="list"></div>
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
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(adminPageHtml());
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
    if (url.pathname === '/api/admin/maintenance' && req.method === 'POST') {
      await handleMaintenance(req, res, deps);
      return true;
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

module.exports = { handleAdminRoute, adminPageHtml, issueSession, verifySession, checkMessageContent };
