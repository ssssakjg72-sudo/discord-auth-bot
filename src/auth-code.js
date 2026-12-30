'use strict';

const crypto = require('crypto');

/**
 * 認証コード形式:
 *   AUTH1.<payload>.<signature>
 * payload   = base64url(JSON { uid, iat, exp, nonce })
 * signature = base64url(HMAC-SHA256(payload, AUTH_SECRET))
 *
 * AUTH_SECRET は Bot（Renderの環境変数）と、コードを発行するサーバー側だけが知る秘密鍵。
 * 静的なWebページのJavaScriptに埋め込むと誰でも見えてしまうので、絶対に入れないこと。
 * このBotでは同梱のHTTPサーバー（/api/issue）がサーバー側で発行するので、
 * Webページ側に秘密鍵を持つ必要はない。
 */

const PREFIX = 'AUTH1';
const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10分

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function sign(payloadPart, secret) {
  return crypto.createHmac('sha256', secret).update(payloadPart).digest('base64url');
}

function issueCode(userId, secret, ttlMs = DEFAULT_TTL_MS) {
  if (!secret) throw new Error('AUTH_SECRET が設定されていません');
  const now = Date.now();
  const payload = {
    uid: String(userId),
    iat: now,
    exp: now + ttlMs,
    nonce: crypto.randomBytes(9).toString('base64url'),
  };
  const payloadPart = base64url(JSON.stringify(payload));
  return `${PREFIX}.${payloadPart}.${sign(payloadPart, secret)}`;
}

/**
 * コードを検証する。成功時は { ok: true, payload }、失敗時は { ok: false, reason }。
 */
function verifyCode(code, secret) {
  if (!secret) return { ok: false, reason: 'サーバー側の秘密鍵（AUTH_SECRET）が未設定です' };
  if (typeof code !== 'string') return { ok: false, reason: 'コードの形式が違います' };

  const parts = code.trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) {
    return { ok: false, reason: 'コードの形式が違います' };
  }
  const [, payloadPart, signature] = parts;

  const expected = sign(payloadPart, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'コードが正しくありません（改ざん検出）' };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'コードの形式が違います' };
  }
  if (!payload.uid || !payload.exp) return { ok: false, reason: 'コードの形式が違います' };
  if (Date.now() > payload.exp) {
    return { ok: false, reason: 'コードの有効期限が切れています。もう一度Web認証してください' };
  }
  return { ok: true, payload };
}

/** DiscordのユーザーID（snowflake）からアカウント作成日時を求める */
function accountCreatedAt(userId) {
  const DISCORD_EPOCH = 1420070400000n;
  const timestamp = Number((BigInt(userId) >> 22n) + DISCORD_EPOCH);
  return new Date(timestamp);
}

function accountAgeDays(userId) {
  return Math.floor((Date.now() - accountCreatedAt(userId).getTime()) / 86400000);
}

module.exports = { issueCode, verifyCode, accountCreatedAt, accountAgeDays };
