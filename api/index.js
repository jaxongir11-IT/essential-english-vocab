const os = require('os');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const storage = require('./_storage');

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  setCorsHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    if (req.body && typeof req.body === 'object') {
      resolve(req.body);
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function getNetworkAddress() {
  try {
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      if (!Array.isArray(entries)) continue;
      for (const info of entries) {
        if (info && info.family === 'IPv4' && !info.internal) {
          return info.address;
        }
      }
    }
  } catch (_) {}
  return '127.0.0.1';
}

function verifyPasswordCandidate(pin, userRecord) {
  if (storage.verifyPin(pin, userRecord)) return true;
  const legacyStatePin = userRecord && userRecord.state && userRecord.state.user && userRecord.state.user.pin;
  if (legacyStatePin !== undefined && legacyStatePin !== null && String(legacyStatePin) !== '') {
    return String(legacyStatePin) === String(pin || '');
  }
  return false;
}

async function handleApiRequest(req, res) {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }

  const host = req.headers.host || 'localhost';
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const rawUrl = req.headers['x-matched-path'] || req.url || '/';
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl, `${proto}://${host}`);
  } catch (_) {
    parsedUrl = new URL('/', 'http://localhost');
  }

  let pathname = parsedUrl.pathname || '/';
  if (pathname.startsWith('/api/api/')) pathname = pathname.slice(4);

  try {
    // 1. GET /api/accounts (auto-purges 7-day inactive users)
    if (pathname === '/api/accounts' && req.method === 'GET') {
      const users = await storage.listUsers(true);
      return sendJson(res, 200, {
        success: true,
        accounts: users.map(storage.toPublicSummary),
        inactivityDays: storage.INACTIVITY_DAYS,
        storage: storage.getStorageModeInfo()
      });
    }

    // 2. GET /api/account?id=...
    if (pathname === '/api/account' && req.method === 'GET') {
      const id = parsedUrl.searchParams.get('id') || '';
      if (!id) return sendJson(res, 400, { success: false, error: 'Missing id' });

      const status = await storage.getUserStatus(id);
      if (status.expired) {
        return sendJson(res, 410, {
          success: false,
          expired: true,
          error: "Akkauntingizga 7 kun davomida kirilmaganligi sababli ma'lumotlaringiz serverdan avtomatik o'chirildi. Iltimos, qaytadan ro'yxatdan o'ting."
        });
      }
      if (!status.user) {
        return sendJson(res, 404, { success: false, notFound: true, error: 'Akkaunt topilmadi' });
      }

      const updated = await storage.touchUserActivity(status.user);
      return sendJson(res, 200, {
        success: true,
        user: storage.sanitizeUserForClient(updated),
        state: updated.state || {},
        lastActive: updated.lastActive,
        expiresAt: updated.expiresAt
      });
    }

    // 3. POST /api/auth/register
    if (pathname === '/api/auth/register' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const rawName = String(body.name || body.username || '').trim();
      const rawLogin = String(body.username || rawName || '').trim();
      const pin = String(body.pin || '').trim();

      if (!rawName) {
        return sendJson(res, 400, { success: false, error: 'Iltimos, ism yoki login kiriting!' });
      }
      if (!pin || pin.length < 1) {
        return sendJson(res, 400, { success: false, error: 'Iltimos, kamida 1 belgili PIN kod yoki parol yarating!' });
      }

      const normUsername = storage.normalizeUsername(rawLogin);
      if (!normUsername) {
        return sendJson(res, 400, { success: false, error: 'Login kamida 1 ta harf yoki raqamdan iborat bo\'lishi kerak!' });
      }

      const existing = await storage.findUserByUsernameOrId(normUsername);
      if (existing.user) {
        return sendJson(res, 409, {
          success: false,
          error: `"${normUsername}" logini allaqachon band! Boshqa login kiriting yoki tizimga kiring.`
        });
      }

      const requestedId = storage.safeId(body.id);
      if (requestedId === storage.MASTER_ADMIN_ID) {
        return sendJson(res, 403, { success: false, error: 'Taqiqlangan ID' });
      }
      const userId = requestedId || `user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const nowIso = new Date().toISOString();
      const safeRole = 'user';
      const avatar = String(body.avatar || '🦁').slice(0, 12);
      const dailyGoal = Number(body.dailyGoal || 20) || 20;
      const incomingState = (body.state && typeof body.state === 'object') ? { ...body.state } : {};

      const cleanStateUser = {
        ...(incomingState.user && typeof incomingState.user === 'object' ? incomingState.user : {}),
        id: userId,
        name: rawName.slice(0, 60),
        username: normUsername,
        avatar,
        role: safeRole,
        dailyGoal,
        level: Number((incomingState.user && incomingState.user.level) || 1),
        securityQuestion: String(body.securityQuestion || "Yoshingiz nechida? (Necha yoshsiz?)"),
        securityAnswer: String(body.securityAnswer || '').trim(),
        createdAt: nowIso
      };
      delete cleanStateUser.pin;

      const userRecord = storage.normalizeUserRecord({
        id: userId,
        name: rawName,
        username: normUsername,
        avatar,
        role: safeRole,
        dailyGoal,
        level: cleanStateUser.level,
        pinHash: storage.hashPin(pin),
        securityQuestion: cleanStateUser.securityQuestion,
        securityAnswer: cleanStateUser.securityAnswer,
        createdAt: nowIso,
        lastActive: nowIso,
        state: {
          ...incomingState,
          user: cleanStateUser,
          lastActiveDate: nowIso.slice(0, 10)
        }
      });

      await storage.saveUser(userRecord);
      return sendJson(res, 201, {
        success: true,
        user: storage.sanitizeUserForClient(userRecord),
        summary: storage.toPublicSummary(userRecord),
        state: userRecord.state
      });
    }

    // 4. POST /api/auth/login
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const identifier = String(body.usernameOrName || body.username || body.id || '').trim();
      const pin = String(body.pin || '');
      if (!identifier) {
        return sendJson(res, 400, { success: false, error: 'Login yoki ism kiriting!' });
      }

      const found = await storage.findUserByUsernameOrId(identifier);
      if (found.expired) {
        return sendJson(res, 410, {
          success: false,
          expired: true,
          error: "Bu akkauntga 7 kun davomida kirilmaganligi sababli serverdan avtomatik o'chirilgan. Iltimos, qaytadan ro'yxatdan o'ting!"
        });
      }
      if (!found.user) {
        return sendJson(res, 401, {
          success: false,
          error: "Bunday akkaunt topilmadi! Ro'yxatdan o'tish bo'limidan yangi hisob oching."
        });
      }

      if (!verifyPasswordCandidate(pin, found.user)) {
        return sendJson(res, 401, { success: false, error: "Noto'g'ri parol / PIN kod!" });
      }

      const updated = await storage.touchUserActivity(found.user);
      return sendJson(res, 200, {
        success: true,
        user: storage.sanitizeUserForClient(updated),
        summary: storage.toPublicSummary(updated),
        state: updated.state || {}
      });
    }

    // 5. POST /api/account/save
    if (pathname === '/api/account/save' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const userId = storage.safeId(body.id || (body.state && body.state.user && body.state.user.id));
      if (!userId) {
        return sendJson(res, 400, { success: false, error: 'Akkaunt ID ko\'rsatilmagan' });
      }

      const status = await storage.getUserStatus(userId);
      if (status.expired) {
        return sendJson(res, 410, {
          success: false,
          expired: true,
          error: "Akkaunt 7 kun nofaol bo'lgani uchun o'chirilgan. Qaytadan ro'yxatdan o'ting."
        });
      }

      const existing = status.user;
      const nowIso = new Date().toISOString();
      const incomingState = (body.state && typeof body.state === 'object')
        ? { ...body.state }
        : (existing && existing.state ? { ...existing.state } : {});

      if (incomingState.user && typeof incomingState.user === 'object') {
        incomingState.user = { ...incomingState.user };
        if (incomingState.user.pin && !existing) {
          // Hash incoming pin on user object and avoid persisting plain text
        }
        delete incomingState.user.pin;
      }

      // Prevent unauthorized privilege escalation via /api/account/save
      const preservedRole = existing
        ? existing.role
        : (userId === storage.MASTER_ADMIN_ID ? 'admin' : 'user');

      const merged = storage.normalizeUserRecord({
        ...(existing || {}),
        id: userId,
        name: body.name || (incomingState.user && incomingState.user.name) || (existing && existing.name) || "O'quvchi",
        username: body.username || (incomingState.user && incomingState.user.username) || (existing && existing.username) || userId,
        avatar: body.avatar || (incomingState.user && incomingState.user.avatar) || (existing && existing.avatar) || '🦁',
        role: preservedRole,
        dailyGoal: Number(body.dailyGoal || (incomingState.user && incomingState.user.dailyGoal) || (existing && existing.dailyGoal) || 20),
        level: Number(body.level || (incomingState.user && incomingState.user.level) || (existing && existing.level) || 1),
        securityQuestion: body.securityQuestion || (existing && existing.securityQuestion) || "Yoshingiz nechida? (Necha yoshsiz?)",
        securityAnswer: body.securityAnswer !== undefined ? String(body.securityAnswer) : ((existing && existing.securityAnswer) || ''),
        ...(body.pin ? { pinHash: storage.hashPin(body.pin) } : {}),
        createdAt: (existing && existing.createdAt) || body.createdAt || nowIso,
        lastActive: nowIso,
        state: incomingState
      }, existing);

      if (body.pin && merged.pin) {
        delete merged.pin;
      }

      await storage.saveUser(merged);
      return sendJson(res, 200, {
        success: true,
        id: merged.id,
        lastActive: merged.lastActive,
        expiresAt: merged.expiresAt,
        summary: storage.toPublicSummary(merged)
      });
    }

    // 6. POST /api/account/delete
    if (pathname === '/api/account/delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const id = storage.safeId(body.id);
      if (!id) return sendJson(res, 400, { success: false, error: 'Missing id' });
      if (id === storage.MASTER_ADMIN_ID) {
        return sendJson(res, 403, { success: false, error: 'Asosiy admin hisobini o\'chirib bo\'lmaydi!' });
      }
      await storage.deleteUser(id);
      return sendJson(res, 200, { success: true });
    }

    // 7. GET /api/auth/security-question?user=...
    if (pathname === '/api/auth/security-question' && req.method === 'GET') {
      const identifier = parsedUrl.searchParams.get('user') || '';
      const found = await storage.findUserByUsernameOrId(identifier);
      if (found.expired) {
        return sendJson(res, 410, {
          success: false,
          expired: true,
          error: "Bu akkaunt 7 kun nofaol bo'lgani uchun o'chirilgan."
        });
      }
      return sendJson(res, 200, {
        success: Boolean(found.user),
        securityQuestion: (found.user && found.user.securityQuestion) || "Yoshingiz nechida? (Necha yoshsiz?)"
      });
    }

    // 8. POST /api/auth/reset-pin
    if (pathname === '/api/auth/reset-pin' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const identifier = String(body.usernameOrName || body.username || '').trim();
      const recoveryKey = String(body.recoveryKey || '').trim().toLowerCase();
      const newPin = String(body.newPin || '').trim();
      if (!newPin) return sendJson(res, 400, { success: false, error: 'Yangi PIN kod kiriting!' });

      const found = await storage.findUserByUsernameOrId(identifier || storage.MASTER_ADMIN_ID);
      if (found.expired) {
        return sendJson(res, 410, { success: false, expired: true, error: "Akkaunt 7 kun kirmagani uchun o'chirilgan." });
      }
      if (!found.user) {
        return sendJson(res, 404, { success: false, error: 'Foydalanuvchi topilmadi!' });
      }

      const storedAns = String(found.user.securityAnswer || (found.user.state && found.user.state.user && found.user.state.user.securityAnswer) || '').trim().toLowerCase();
      const isMasterFallback = found.user.id === storage.MASTER_ADMIN_ID && (recoveryKey === '2011' || (storedAns && recoveryKey === storedAns));
      const ansMatches = isMasterFallback || (storedAns && recoveryKey === storedAns);

      if (!ansMatches) {
        return sendJson(res, 403, { success: false, error: "Xavfsizlik savolining javobi noto'g'ri!" });
      }

      const updated = await storage.touchUserActivity({
        ...found.user,
        pinHash: storage.hashPin(newPin),
        pin: undefined
      });
      delete updated.pin;
      await storage.saveUser(updated);

      return sendJson(res, 200, {
        success: true,
        userId: updated.id,
        user: storage.sanitizeUserForClient(updated)
      });
    }

    // 9. POST /api/admin/verify
    if (pathname === '/api/admin/verify' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const adminStatus = await storage.getUserStatus(storage.MASTER_ADMIN_ID);
      const ok = adminStatus.user && verifyPasswordCandidate(body.pin, adminStatus.user);
      if (!ok) return sendJson(res, 401, { success: false, error: "Admin PIN noto'g'ri" });
      return sendJson(res, 200, { success: true });
    }

    // 10. POST /api/account/update-role
    if (pathname === '/api/account/update-role' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const id = storage.safeId(body.id);
      const newRole = body.role === 'admin' ? 'admin' : 'user';
      if (!id) return sendJson(res, 400, { success: false, error: 'Missing id' });
      if (id === storage.MASTER_ADMIN_ID && newRole !== 'admin') {
        return sendJson(res, 403, { success: false, error: 'Asosiy admin rolini tushirib bo\'lmaydi!' });
      }

      const status = await storage.getUserStatus(id);
      if (!status.user) return sendJson(res, 404, { success: false, error: 'Foydalanuvchi topilmadi' });

      const updated = storage.normalizeUserRecord({
        ...status.user,
        role: newRole,
        state: {
          ...(status.user.state || {}),
          user: {
            ...((status.user.state && status.user.state.user) || {}),
            role: newRole
          }
        }
      }, status.user);
      await storage.saveUser(updated);
      return sendJson(res, 200, { success: true, user: storage.toPublicSummary(updated) });
    }

    // 11. POST /api/account/reset-pin (Admin reset for another user)
    if (pathname === '/api/account/reset-pin' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const id = storage.safeId(body.id);
      const newPin = String(body.newPin || '').trim();
      if (!id || !newPin) return sendJson(res, 400, { success: false, error: 'Missing id or newPin' });

      const status = await storage.getUserStatus(id);
      if (!status.user) return sendJson(res, 404, { success: false, error: 'Foydalanuvchi topilmadi' });

      const updated = storage.normalizeUserRecord({
        ...status.user,
        pinHash: storage.hashPin(newPin),
        pin: undefined
      }, status.user);
      delete updated.pin;
      await storage.saveUser(updated);
      return sendJson(res, 200, { success: true });
    }

    // 12. GET /api/backup/export
    if (pathname === '/api/backup/export' && req.method === 'GET') {
      const users = await storage.listUsers(true);
      setCorsHeaders(res);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="essential-vocab-backup-${new Date().toISOString().slice(0, 10)}.json"`
      });
      res.end(JSON.stringify({
        exportedAt: new Date().toISOString(),
        inactivityDays: storage.INACTIVITY_DAYS,
        accounts: users
      }, null, 2));
      return true;
    }

    // 13. POST /api/backup/import
    if (pathname === '/api/backup/import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body) ? body : (Array.isArray(body.accounts) ? body.accounts : []);
      if (items.length === 0) {
        return sendJson(res, 400, { success: false, error: 'Zaxira faylida akkauntlar topilmadi' });
      }
      let imported = 0;
      for (const item of items) {
        if (!item || !item.id) continue;
        const normalized = storage.normalizeUserRecord(item);
        if (!storage.isExpiredUser(normalized)) {
          await storage.saveUser(normalized);
          imported++;
        }
      }
      return sendJson(res, 200, { success: true, imported });
    }

    // 14. GET /api/server/status
    if (pathname === '/api/server/status' && req.method === 'GET') {
      const users = await storage.listUsers(true);
      const port = process.env.PORT || 3000;
      const netIp = getNetworkAddress();
      const protoUrl = req.headers['x-forwarded-host']
        ? `${proto}://${req.headers['x-forwarded-host']}`
        : `http://localhost:${port}`;
      let cachedAudioFiles = 0;
      try {
        const audioDir = path.join(process.cwd(), 'data', 'audio_cache');
        if (fs.existsSync(audioDir)) {
          cachedAudioFiles = fs.readdirSync(audioDir).length;
        }
      } catch (_) {}

      return sendJson(res, 200, {
        ok: true,
        status: 'online',
        nodeVersion: process.version,
        uptimeSeconds: Math.floor(process.uptime()),
        totalAccounts: users.length,
        cachedAudioFiles,
        inactivityDays: storage.INACTIVITY_DAYS,
        storage: storage.getStorageModeInfo(),
        serverLocalUrl: protoUrl,
        serverNetworkUrl: `http://${netIp}:${port}`
      });
    }

    return false;
  } catch (err) {
    console.error('[API Error]', pathname, err);
    return sendJson(res, 500, { success: false, error: err.message || 'Server xatoligi' });
  }
}

module.exports = async (req, res) => {
  const handled = await handleApiRequest(req, res);
  if (!handled && !res.headersSent) {
    sendJson(res, 404, { success: false, error: 'API endpoint topilmadi' });
  }
};
module.exports.handleApiRequest = handleApiRequest;
