const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const INACTIVITY_DAYS = 7;
const INACTIVITY_LIMIT_MS = INACTIVITY_DAYS * 24 * 60 * 60 * 1000;
const MASTER_ADMIN_ID = 'user_1794837994948';
const KV_USERS_KEY = 'evocab:users:v1';
const KV_EXPIRED_KEY = 'evocab:expired:v1';

const BUNDLED_DATA_DIR = fs.existsSync(path.join(__dirname, '..', 'data', 'users'))
  ? path.join(__dirname, '..', 'data', 'users')
  : path.join(process.cwd(), 'data', 'users');
const DEFAULT_FS_DIR = process.env.DATA_DIR || (process.env.VERCEL ? '/tmp/data/users' : BUNDLED_DATA_DIR);
const EXPIRED_SUBDIR = '_expired';

let fsDirReady = null;
let seededRemoteOnce = false;
let lastPurgeAt = 0;

function getKvConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    return { type: 'kv', url: url.replace(/\/+$/, ''), token };
  }
  const fbUrl = process.env.FIREBASE_DB_URL || process.env.FIREBASE_DATABASE_URL;
  if (fbUrl) {
    return {
      type: 'firebase',
      url: fbUrl.replace(/\/+$/, ''),
      secret: process.env.FIREBASE_DB_SECRET || ''
    };
  }
  return { type: 'fs' };
}

function getStorageModeInfo() {
  const cfg = getKvConfig();
  return {
    driver: cfg.type,
    persistent: cfg.type !== 'fs' || !process.env.VERCEL,
    inactivityDays: INACTIVITY_DAYS
  };
}

function safeId(rawId) {
  return String(rawId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
}

function normalizeUsername(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 40);
}

function hashPin(pin) {
  const str = String(pin || '');
  if (!str) return '';
  if (str.startsWith('sha256$')) return str;
  const salt = crypto.randomBytes(8).toString('hex');
  const digest = crypto.createHash('sha256').update(`${salt}:${str}`).digest('hex');
  return `sha256$${salt}$${digest}`;
}

function verifyPin(inputPin, userObj) {
  const stored = String((userObj && (userObj.pinHash || userObj.pin)) || '');
  const candidate = String(inputPin || '');
  if (!stored) return candidate === '';
  if (stored.startsWith('sha256$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const check = crypto.createHash('sha256').update(`${parts[1]}:${candidate}`).digest('hex');
    return check === parts[2];
  }
  return stored === candidate;
}

function isProtectedAdmin(u) {
  if (!u) return false;
  return u.id === MASTER_ADMIN_ID || String(u.role || '').toLowerCase() === 'admin';
}

function isExpiredUser(u, now = Date.now()) {
  if (!u || isProtectedAdmin(u)) return false;
  const stamp = u.lastActive || u.updatedAt || u.createdAt;
  if (!stamp) return false;
  const lastMs = Date.parse(stamp);
  if (!Number.isFinite(lastMs) || lastMs <= 0) return false;
  return (now - lastMs) >= INACTIVITY_LIMIT_MS;
}

function computeExpiresAt(lastActiveIso, u) {
  if (isProtectedAdmin(u)) return null;
  const baseMs = Date.parse(lastActiveIso || (u && u.createdAt) || Date.now());
  if (!Number.isFinite(baseMs)) return null;
  return new Date(baseMs + INACTIVITY_LIMIT_MS).toISOString();
}

function normalizeUserRecord(raw, existing = null) {
  const nowIso = new Date().toISOString();
  const base = existing ? { ...existing, ...raw } : { ...raw };
  const id = safeId(base.id);
  const role = (id === MASTER_ADMIN_ID) ? 'admin' : (base.role === 'admin' ? 'admin' : 'user');
  const createdAt = base.createdAt || nowIso;
  const lastActive = raw.lastActive || nowIso;
  const normalized = {
    ...base,
    id,
    name: String(base.name || base.username || "O'quvchi").trim().slice(0, 60),
    username: normalizeUsername(base.username || base.name || id) || id,
    avatar: String(base.avatar || '🦁').slice(0, 12),
    role,
    createdAt,
    lastActive,
    updatedAt: nowIso
  };
  normalized.expiresAt = computeExpiresAt(lastActive, normalized);
  return normalized;
}

function toPublicSummary(u) {
  const st = u.state || {};
  const stUser = st.user || {};
  const progressObj = st.progress || {};
  const role = u.role || stUser.role || 'user';
  return {
    id: u.id,
    name: u.name || stUser.name || u.username || "O'quvchi",
    username: u.username || stUser.username || '',
    avatar: u.avatar || stUser.avatar || '🦁',
    role,
    isAdmin: role === 'admin',
    hasPin: Boolean(u.pinHash || u.pin || stUser.pin),
    dailyGoal: Number(u.dailyGoal || stUser.dailyGoal || 20),
    level: Number(u.level || stUser.level || 1),
    securityQuestion: u.securityQuestion || stUser.securityQuestion || '',
    createdAt: u.createdAt || null,
    lastActive: u.lastActive || u.createdAt || null,
    expiresAt: computeExpiresAt(u.lastActive || u.createdAt, u),
    xp: Number(st.xp || u.xp || 0),
    streak: Number(st.streak || u.streak || 1),
    wordsCount: Object.keys(progressObj).length,
    progressCount: Object.keys(progressObj).length,
    customDecksCount: Array.isArray(st.customDecks) ? st.customDecks.length : 0
  };
}

function sanitizeUserForClient(u) {
  if (!u) return null;
  const copy = { ...u };
  delete copy.pin;
  delete copy.pinHash;
  delete copy.securityAnswer;
  copy.expiresAt = computeExpiresAt(copy.lastActive || copy.createdAt, copy);
  return copy;
}

// --- Filesystem driver helpers ---
function resolveWritableFsDir() {
  if (fsDirReady) return fsDirReady;
  const candidates = [DEFAULT_FS_DIR, '/tmp/data/users'];
  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const testFile = path.join(dir, `.write_test_${process.pid}`);
      fs.writeFileSync(testFile, 'ok');
      fs.unlinkSync(testFile);
      fsDirReady = dir;
      break;
    } catch (_) {
      // Try next candidate
    }
  }
  if (!fsDirReady) fsDirReady = DEFAULT_FS_DIR;

  // Seed bundled JSON files if writable dir is not the bundled dir and is empty
  if (fs.existsSync(BUNDLED_DATA_DIR) && path.resolve(fsDirReady) !== path.resolve(BUNDLED_DATA_DIR)) {
    try {
      const existing = fs.readdirSync(fsDirReady).filter(f => f.endsWith('.json'));
      if (existing.length === 0) {
        for (const f of fs.readdirSync(BUNDLED_DATA_DIR)) {
          if (f.endsWith('.json')) {
            fs.copyFileSync(path.join(BUNDLED_DATA_DIR, f), path.join(fsDirReady, f));
          }
        }
      }
    } catch (_) {}
  }

  try {
    const expDir = path.join(fsDirReady, EXPIRED_SUBDIR);
    if (!fs.existsSync(expDir)) fs.mkdirSync(expDir, { recursive: true });
  } catch (_) {}

  return fsDirReady;
}

// --- KV / Upstash REST helper ---
async function kvCmd(cfg, commandArray) {
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commandArray)
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`KV error ${res.status}: ${txt}`);
  }
  const data = await res.json();
  if (data && data.error) throw new Error(data.error);
  return data ? data.result : null;
}

async function fbReq(cfg, subPath, method = 'GET', bodyObj = undefined) {
  const authQ = cfg.secret ? `?auth=${encodeURIComponent(cfg.secret)}` : '';
  const url = `${cfg.url}/${subPath}.json${authQ}`;
  const res = await fetch(url, {
    method,
    headers: bodyObj !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined
  });
  if (!res.ok) throw new Error(`Firebase error ${res.status}`);
  return await res.json();
}

async function seedRemoteIfEmpty(cfg) {
  if (seededRemoteOnce || !fs.existsSync(BUNDLED_DATA_DIR)) {
    seededRemoteOnce = true;
    return;
  }
  seededRemoteOnce = true;
  try {
    const files = fs.readdirSync(BUNDLED_DATA_DIR).filter(f => f.endsWith('.json'));
    if (files.length === 0) return;

    if (cfg.type === 'kv') {
      const len = await kvCmd(cfg, ['HLEN', KV_USERS_KEY]);
      if (Number(len || 0) === 0) {
        for (const f of files) {
          const parsed = JSON.parse(fs.readFileSync(path.join(BUNDLED_DATA_DIR, f), 'utf8'));
          if (parsed && parsed.id) {
            await kvCmd(cfg, ['HSET', KV_USERS_KEY, parsed.id, JSON.stringify(parsed)]);
          }
        }
      }
    } else if (cfg.type === 'firebase') {
      const existing = await fbReq(cfg, 'users', 'GET');
      if (!existing || Object.keys(existing).length === 0) {
        const seedMap = {};
        for (const f of files) {
          const parsed = JSON.parse(fs.readFileSync(path.join(BUNDLED_DATA_DIR, f), 'utf8'));
          if (parsed && parsed.id) seedMap[parsed.id] = parsed;
        }
        await fbReq(cfg, 'users', 'PUT', seedMap);
      }
    }
  } catch (err) {
    console.warn('Seed remote warning:', err.message);
  }
}

async function rawListAllUsers() {
  const cfg = getKvConfig();
  if (cfg.type === 'kv') {
    await seedRemoteIfEmpty(cfg);
    const flat = await kvCmd(cfg, ['HGETALL', KV_USERS_KEY]);
    const list = [];
    if (Array.isArray(flat)) {
      for (let i = 0; i < flat.length; i += 2) {
        try {
          const obj = JSON.parse(flat[i + 1]);
          if (obj && obj.id) list.push(obj);
        } catch (_) {}
      }
    } else if (flat && typeof flat === 'object') {
      for (const val of Object.values(flat)) {
        try {
          const obj = typeof val === 'string' ? JSON.parse(val) : val;
          if (obj && obj.id) list.push(obj);
        } catch (_) {}
      }
    }
    return list;
  }

  if (cfg.type === 'firebase') {
    await seedRemoteIfEmpty(cfg);
    const obj = await fbReq(cfg, 'users', 'GET');
    if (!obj || typeof obj !== 'object') return [];
    return Object.values(obj).filter(u => u && u.id);
  }

  const dir = resolveWritableFsDir();
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  const list = [];
  for (const f of files) {
    try {
      const u = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (u && u.id) list.push(u);
    } catch (_) {}
  }
  return list;
}

async function rawGetUser(id) {
  const clean = safeId(id);
  if (!clean) return null;
  const cfg = getKvConfig();
  if (cfg.type === 'kv') {
    await seedRemoteIfEmpty(cfg);
    const raw = await kvCmd(cfg, ['HGET', KV_USERS_KEY, clean]);
    if (!raw) return null;
    try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return null; }
  }
  if (cfg.type === 'firebase') {
    await seedRemoteIfEmpty(cfg);
    const u = await fbReq(cfg, `users/${encodeURIComponent(clean)}`, 'GET');
    return (u && u.id) ? u : null;
  }
  const dir = resolveWritableFsDir();
  const fp = path.join(dir, `${clean}.json`);
  if (!fs.existsSync(fp)) return null;
  try {
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch (_) {
    return null;
  }
}

async function rawSaveUser(userObj) {
  const clean = safeId(userObj.id);
  if (!clean) throw new Error('Invalid user id');
  const cfg = getKvConfig();
  if (cfg.type === 'kv') {
    await kvCmd(cfg, ['HSET', KV_USERS_KEY, clean, JSON.stringify(userObj)]);
    await kvCmd(cfg, ['HDEL', KV_EXPIRED_KEY, clean]).catch(() => {});
    return userObj;
  }
  if (cfg.type === 'firebase') {
    await fbReq(cfg, `users/${encodeURIComponent(clean)}`, 'PUT', userObj);
    await fbReq(cfg, `expired/${encodeURIComponent(clean)}`, 'DELETE').catch(() => {});
    return userObj;
  }
  const dir = resolveWritableFsDir();
  fs.writeFileSync(path.join(dir, `${clean}.json`), JSON.stringify(userObj, null, 2), 'utf8');
  const expFp = path.join(dir, EXPIRED_SUBDIR, `${clean}.json`);
  if (fs.existsSync(expFp)) fs.unlinkSync(expFp);
  return userObj;
}

async function rawDeleteUser(id) {
  const clean = safeId(id);
  if (!clean) return false;
  const cfg = getKvConfig();
  if (cfg.type === 'kv') {
    const removed = await kvCmd(cfg, ['HDEL', KV_USERS_KEY, clean]);
    return Number(removed || 0) > 0;
  }
  if (cfg.type === 'firebase') {
    await fbReq(cfg, `users/${encodeURIComponent(clean)}`, 'DELETE');
    return true;
  }
  const dir = resolveWritableFsDir();
  const fp = path.join(dir, `${clean}.json`);
  if (fs.existsSync(fp)) {
    fs.unlinkSync(fp);
    return true;
  }
  return false;
}

async function markExpiredUser(u) {
  if (!u || !u.id) return;
  const marker = {
    id: u.id,
    username: u.username || '',
    expiredAt: new Date().toISOString(),
    lastActive: u.lastActive || u.createdAt || null
  };
  const cfg = getKvConfig();
  try {
    if (cfg.type === 'kv') {
      await kvCmd(cfg, ['HSET', KV_EXPIRED_KEY, u.id, JSON.stringify(marker)]);
    } else if (cfg.type === 'firebase') {
      await fbReq(cfg, `expired/${encodeURIComponent(u.id)}`, 'PUT', marker);
    } else {
      const dir = resolveWritableFsDir();
      fs.writeFileSync(path.join(dir, EXPIRED_SUBDIR, `${safeId(u.id)}.json`), JSON.stringify(marker), 'utf8');
    }
  } catch (_) {}
}

async function wasRecentlyExpired(idOrUsername) {
  const needle = String(idOrUsername || '').trim();
  if (!needle) return null;
  const clean = safeId(needle);
  const normUser = normalizeUsername(needle);
  const cfg = getKvConfig();
  try {
    if (cfg.type === 'kv') {
      const byId = clean ? await kvCmd(cfg, ['HGET', KV_EXPIRED_KEY, clean]) : null;
      if (byId) return typeof byId === 'string' ? JSON.parse(byId) : byId;
      const all = await kvCmd(cfg, ['HGETALL', KV_EXPIRED_KEY]);
      if (Array.isArray(all)) {
        for (let i = 1; i < all.length; i += 2) {
          const item = JSON.parse(all[i]);
          if (item && (item.id === needle || (normUser && item.username === normUser))) return item;
        }
      }
      return null;
    }
    if (cfg.type === 'firebase') {
      const byId = clean ? await fbReq(cfg, `expired/${encodeURIComponent(clean)}`, 'GET') : null;
      if (byId && byId.expiredAt) return byId;
      const all = await fbReq(cfg, 'expired', 'GET');
      if (all && typeof all === 'object') {
        for (const item of Object.values(all)) {
          if (item && (item.id === needle || (normUser && item.username === normUser))) return item;
        }
      }
      return null;
    }
    const dir = resolveWritableFsDir();
    const expDir = path.join(dir, EXPIRED_SUBDIR);
    if (!fs.existsSync(expDir)) return null;
    if (clean) {
      const fp = path.join(expDir, `${clean}.json`);
      if (fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, 'utf8'));
    }
    for (const f of fs.readdirSync(expDir).filter(x => x.endsWith('.json'))) {
      const item = JSON.parse(fs.readFileSync(path.join(expDir, f), 'utf8'));
      if (item && (item.id === needle || (normUser && item.username === normUser))) return item;
    }
  } catch (_) {}
  return null;
}

async function expireSingleUser(u) {
  await markExpiredUser(u);
  await rawDeleteUser(u.id);
}

async function purgeInactiveAccounts(force = false) {
  const now = Date.now();
  if (!force && (now - lastPurgeAt) < 15000) {
    return { deletedIds: [], checked: false };
  }
  lastPurgeAt = now;
  const users = await rawListAllUsers();
  const deletedIds = [];
  for (const u of users) {
    if (isExpiredUser(u, now)) {
      await expireSingleUser(u);
      deletedIds.push(u.id);
    }
  }
  return { deletedIds, checked: true };
}

async function listUsers(forcePurge = false) {
  await purgeInactiveAccounts(forcePurge);
  const users = await rawListAllUsers();
  const active = [];
  const now = Date.now();
  for (const u of users) {
    if (isExpiredUser(u, now)) {
      await expireSingleUser(u);
      continue;
    }
    active.push(u);
  }
  active.sort((a, b) => {
    if (a.id === MASTER_ADMIN_ID) return -1;
    if (b.id === MASTER_ADMIN_ID) return 1;
    return Date.parse(b.lastActive || b.createdAt || 0) - Date.parse(a.lastActive || a.createdAt || 0);
  });
  return active;
}

async function getUserStatus(id) {
  const clean = safeId(id);
  if (!clean) return { user: null, expired: false };
  const u = await rawGetUser(clean);
  if (!u) {
    const marker = await wasRecentlyExpired(clean);
    return { user: null, expired: !!marker, expiredInfo: marker };
  }
  if (isExpiredUser(u)) {
    await expireSingleUser(u);
    return {
      user: null,
      expired: true,
      expiredInfo: { id: u.id, username: u.username, lastActive: u.lastActive || u.createdAt }
    };
  }
  return { user: u, expired: false };
}

async function findUserByUsernameOrId(identifier) {
  const raw = String(identifier || '').trim();
  if (!raw) return { user: null, expired: false };
  const norm = normalizeUsername(raw);
  const users = await listUsers(false);
  const found = users.find(u =>
    u.id === raw ||
    normalizeUsername(u.username) === norm ||
    normalizeUsername(u.name) === norm
  );
  if (found) return { user: found, expired: false };

  const marker = await wasRecentlyExpired(raw);
  if (marker) return { user: null, expired: true, expiredInfo: marker };
  return { user: null, expired: false };
}

async function touchUserActivity(userObj, patchState = null) {
  const nowIso = new Date().toISOString();
  const updated = normalizeUserRecord({
    ...userObj,
    lastActive: nowIso,
    ...(patchState !== null ? { state: patchState } : {})
  }, userObj);
  await rawSaveUser(updated);
  return updated;
}

module.exports = {
  INACTIVITY_DAYS,
  INACTIVITY_LIMIT_MS,
  MASTER_ADMIN_ID,
  getStorageModeInfo,
  safeId,
  normalizeUsername,
  hashPin,
  verifyPin,
  isProtectedAdmin,
  isExpiredUser,
  computeExpiresAt,
  normalizeUserRecord,
  toPublicSummary,
  sanitizeUserForClient,
  purgeInactiveAccounts,
  listUsers,
  getUser: rawGetUser,
  getUserStatus,
  saveUser: rawSaveUser,
  deleteUser: rawDeleteUser,
  findUserByUsernameOrId,
  touchUserActivity,
  wasRecentlyExpired
};
