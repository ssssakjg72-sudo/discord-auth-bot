'use strict';

/**
 * 認証ロールの自動セットアップ。
 *
 * - /認証設定 で一度指定したロールは settings に保存され、以後は指定不要。
 * - 環境変数 AUTH_ROLE_ID があれば既定ロールとして使う（settings.js 側で既定値化）。
 * - ロール未設定なら「認証済み」（AUTH_ROLE_NAME で変更可）ロールを自動作成して保存・使用する。
 *   同名ロールが既にあれば作り直さず再利用する（再起動で設定ファイルが消えても重複しない）。
 * - 設定済みロールが削除されていたら、同名ロールを探すか作り直して保存し直す。
 */

const { getSettings, saveSettings } = require('./settings');

const DEFAULT_AUTH_ROLE_NAME = '認証済み';

// サーバーごとに直列化し、同時実行でロールを二重作成しないようにする。
const locks = new Map();

function isUsableRole(guild, role) {
  return Boolean(role && role.id !== guild.id && !role.managed);
}

async function fetchRole(guild, roleId) {
  const cached = guild.roles.cache && guild.roles.cache.get(roleId);
  if (cached) return cached;
  try {
    return await guild.roles.fetch(roleId);
  } catch (err) {
    // 10008 = Unknown Role（削除済み）。それ以外は一時的な失敗の可能性があるため、
    // 勝手に作り直して重複させないよう、そのまま投げる。
    if (err && err.code === 10008) return null;
    throw err;
  }
}

function findRoleByName(guild, name) {
  if (!guild.roles.cache) return null;
  const candidates = [...guild.roles.cache.values()].filter(
    (role) => role.name === name && isUsableRole(guild, role),
  );
  // 同名が複数ある場合は一番上（position が大きい）ものを優先する。
  candidates.sort((a, b) => (b.position || 0) - (a.position || 0));
  return candidates[0] || null;
}

async function ensureAuthRoleInner(guild, deps) {
  const settings = deps.getSettings(guild.id);
  const desiredName =
    String(settings.roleName || DEFAULT_AUTH_ROLE_NAME).trim().slice(0, 100) || DEFAULT_AUTH_ROLE_NAME;
  const configuredRoleId = settings.roleId ? String(settings.roleId) : null;

  if (configuredRoleId) {
    const existing = await fetchRole(guild, configuredRoleId);
    if (isUsableRole(guild, existing)) {
      // 削除されたときに同じ名前で作り直せるよう、現在の名前を覚えておく。
      let nextSettings = settings;
      if (settings.roleName !== existing.name) {
        nextSettings = deps.saveSettings(guild.id, { roleName: existing.name });
      }
      return { role: existing, settings: nextSettings, action: 'existing', created: false, recreated: false, reused: false };
    }
    // ここに来たら設定済みロールが削除済み（または @everyone / 管理ロールで使えない）。
  }

  const recreated = Boolean(configuredRoleId);

  // 同名ロールが残っていれば再利用する（設定ファイル消失・削除後の再作成の重複防止）。
  const sameName = findRoleByName(guild, desiredName);
  if (sameName) {
    const nextSettings = deps.saveSettings(guild.id, {
      roleId: sameName.id,
      roleName: sameName.name,
      roleAutoCreated: false,
    });
    return {
      role: sameName,
      settings: nextSettings,
      action: recreated ? 'recreated' : 'reused',
      created: false,
      recreated,
      reused: true,
    };
  }

  const role = await guild.roles.create({
    name: desiredName,
    color: 0x57f287,
    hoist: false,
    mentionable: false,
    reason: recreated ? '認証ロールが削除されていたため自動で作り直し' : '認証ロール自動セットアップ',
  });
  const nextSettings = deps.saveSettings(guild.id, {
    roleId: role.id,
    roleName: role.name,
    roleAutoCreated: true,
  });
  return {
    role,
    settings: nextSettings,
    action: recreated ? 'recreated' : 'created',
    created: true,
    recreated,
    reused: false,
  };
}

/**
 * 認証ロールを用意して返す。未設定なら自動作成、削除済みなら作り直す。
 * 戻り値: { role, settings, action: 'existing'|'created'|'reused'|'recreated', created, recreated, reused }
 */
async function ensureAuthRole(guild, deps = {}) {
  if (!guild) throw new Error('サーバー内でのみ認証ロールを用意できます');
  const effectiveDeps = {
    getSettings: deps.getSettings || getSettings,
    saveSettings: deps.saveSettings || saveSettings,
  };
  const previous = locks.get(guild.id) || Promise.resolve();
  const run = previous.catch(() => {}).then(() => ensureAuthRoleInner(guild, effectiveDeps));
  locks.set(guild.id, run);
  try {
    return await run;
  } finally {
    if (locks.get(guild.id) === run) locks.delete(guild.id);
  }
}

function authRoleActionNote(result) {
  if (!result) return '';
  const name = result.role ? result.role.name : DEFAULT_AUTH_ROLE_NAME;
  if (result.action === 'created') return `認証ロールが未設定だったため「${name}」ロールを自動作成して保存しました。以後は指定不要です。`;
  if (result.action === 'reused') return `既存の「${name}」ロールを認証ロールとして保存しました。以後は指定不要です。`;
  if (result.action === 'recreated') return '設定済みの認証ロールが見つからなかったため、自動で用意し直して保存しました。';
  return '';
}

module.exports = { ensureAuthRole, authRoleActionNote, DEFAULT_AUTH_ROLE_NAME };
