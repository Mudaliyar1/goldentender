import { createHmac, randomUUID } from 'node:crypto';
import { clearInterval, setInterval } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { MemoryStore, ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { Audit, LoginLock, TrafficCounter } from './db.js';

const defaults = {
  PAGE: [180, 60_000], SEARCH: [60, 60_000], LOGIN_IP: [5, 180_000], LOGIN_ACCOUNT: [5, 900_000],
  MAIL_IP: [5, 180_000], MAIL_DESTINATION: [5, 180_000], OTP_IP: [5, 180_000], CONTACT: [5, 600_000], SUBSCRIBE: [8, 600_000],
  IMPORT: [12, 900_000], AUTH_LINK: [20, 900_000], STAFF_MFA: [12, 900_000], GOOGLE: [20, 900_000],
  GOOGLE_CALLBACK: [30, 900_000], STAFF_INVITE: [15, 900_000], STAFF_WRITE: [35, 900_000],
  UPLOAD: [15, 900_000], ACCOUNT_WRITE: [40, 900_000], UNSUBSCRIBE: [20, 900_000],
};
const LOGIN_FAILURE_WINDOW_MS = 3 * 60_000;
const LOGIN_LOCK_MS = 5 * 60_000;
const LOGIN_FAILURE_THRESHOLD = 5;

export function trafficSettings(env = {}) {
  return Object.fromEntries(Object.entries(defaults).map(([name, [defaultLimit, defaultWindow]]) => {
    const limit = Number(env[`RATE_${name}_LIMIT`] ?? defaultLimit);
    const windowMs = Number(env[`RATE_${name}_WINDOW_MS`] ?? defaultWindow);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1_000_000 || !Number.isInteger(windowMs) || windowMs < 1 || windowMs > 86_400_000) {
      throw new Error(`Check RATE_${name}_LIMIT and RATE_${name}_WINDOW_MS.`);
    }
    return [name, { limit, windowMs }];
  }));
}

class MongoRateStore {
  constructor(prefix) { this.prefix = `${prefix}:`; }
  init({ windowMs }) { this.windowMs = windowMs; }

  async increment(key) {
    const now = new Date();
    const id = this.prefix + key;
    const active = { $gt: ['$expiresAt', now] };
    const update = [{ $set: {
      hits: { $cond: [active, { $add: ['$hits', 1] }, 1] },
      expiresAt: { $cond: [active, '$expiresAt', new Date(now.getTime() + this.windowMs)] },
    } }];
    const options = { upsert: true, returnDocument: 'after', timeoutMS: 2000 };
    let row;
    try {
      row = await TrafficCounter.collection.findOneAndUpdate({ _id: id }, update, options);
    } catch (error) {
      if (error.code !== 11000) throw error;
      row = await TrafficCounter.collection.findOneAndUpdate({ _id: id }, update, options);
    }
    return { totalHits: row.hits, resetTime: row.expiresAt };
  }

  async get(key) {
    const row = await TrafficCounter.collection.findOne({ _id: this.prefix + key, expiresAt: { $gt: new Date() } }, { timeoutMS: 2000 });
    return row && { totalHits: row.hits, resetTime: row.expiresAt };
  }

  async decrement(key) {
    await TrafficCounter.collection.updateOne({ _id: this.prefix + key, hits: { $gt: 0 }, expiresAt: { $gt: new Date() } },
      { $inc: { hits: -1 } }, { timeoutMS: 2000 });
  }

  async resetKey(key) { await TrafficCounter.collection.deleteOne({ _id: this.prefix + key }, { timeoutMS: 2000 }); }
}

const ip = (req) => ipKeyGenerator(req.ip ?? req.socket.remoteAddress ?? 'unknown');
const userOrIp = (req) => req.user?._id ? `user:${req.user._id}` : ip(req);
const outage = (name, error, res) => {
  console.error('Traffic policy unavailable', { policy: name, requestId: res.locals.requestId, type: error.name, code: error.code });
};
function unavailable(res) {
  return res.status(503).set('Retry-After', '30').page('message', {
    title: 'Please try again shortly', message: 'This action is temporarily unavailable. Try again in 30 seconds.',
  });
}

export const guard = (name) => (req, res, next) => req.app.locals.traffic[name](req, res, next);
export const loginLockGuard = (req, res, next) => req.app.locals.traffic.loginLock(req, res, next);

export function createTraffic(config) {
  const policies = config.traffic || trafficSettings();
  const store = (name) => config.production ? new MongoRateStore(name) : new MemoryStore();
  // Login lock state is also required in localhost/demo mode so operators can verify it safely.
  const loginLockEnabled = true;
  const destination = (email) => createHmac('sha256', config.sessionSecret).update(email).digest('hex');
  const account = store('LOGIN_ACCOUNT');
  account.init(policies.LOGIN_ACCOUNT);
  const limits = Object.fromEntries(Object.entries(policies).filter(([name]) => name !== 'LOGIN_ACCOUNT').map(([name, settings]) => {
    const browse = name === 'PAGE' || name === 'SEARCH';
    const privateCounter = name === 'LOGIN_IP' || name.startsWith('MAIL_') || name === 'OTP_IP';
    const counter = store(name);
    const limiter = rateLimit({
      ...settings, identifier: name.toLowerCase(), store: counter, legacyHeaders: false,
      standardHeaders: privateCounter ? false : 'draft-8', skipSuccessfulRequests: name === 'LOGIN_IP',
      skip: (req) => name === 'MAIL_DESTINATION' && !req.emailDestination,
      keyGenerator: name === 'MAIL_DESTINATION' ? (req) => destination(req.emailDestination)
        : ['SEARCH', 'IMPORT', 'STAFF_WRITE', 'UPLOAD', 'ACCOUNT_WRITE'].includes(name) ? userOrIp : ip,
      // Express resolves req.ip using the explicitly configured proxy trust boundary.
      validate: { xForwardedForHeader: false, forwardedHeader: false },
      handler: (req, res) => {
        const reset = req.rateLimit.resetTime?.getTime() ?? Date.now() + settings.windowMs;
        const retry = Math.max(1, Math.ceil((reset - Date.now()) / 1000));
        res.set('Retry-After', String(retry));
        console.warn('Traffic limit reached', { policy: name, requestId: res.locals.requestId });
        return res.status(429).page('message', {
          title: 'Too many requests', message: `Please try again in ${retry} ${retry === 1 ? 'second' : 'seconds'}.`,
        });
      },
    });
    return [name, (req, res, next) => limiter(req, res, (error) => {
      if (!error) return next();
      outage(name, error, res);
      return browse ? next() : unavailable(res);
    })];
  }));

  const loginLock = async (req, res, next) => {
    if (!loginLockEnabled) return next();
    try {
      const row = await LoginLock.findById(ip(req)).lean();
      if (row?.lockedUntil && row.lockedUntil > new Date()) {
        return res.status(401).page('message', {
          title: 'Sign-in failed', message: 'Sign-in failed. Check your credentials or try again shortly.',
        });
      }
      return next();
    } catch (error) {
      outage('LOGIN_LOCK', error, res);
      return next();
    }
  };

  const recordLoginFailure = async (req, email) => {
    if (!loginLockEnabled) return account.increment(destination(email));
    const address = ip(req);
    const now = new Date();
    const current = await LoginLock.findById(address).lean();
    const activeWindow = current?.windowStartedAt && now.getTime() - new Date(current.windowStartedAt).getTime() < LOGIN_FAILURE_WINDOW_MS;
    const failures = activeWindow ? (current.failures || 0) + 1 : 1;
    const lockedUntil = failures >= LOGIN_FAILURE_THRESHOLD ? new Date(now.getTime() + LOGIN_LOCK_MS) : current?.lockedUntil;
    await LoginLock.updateOne({ _id: address }, {
      $set: { failures, windowStartedAt: activeWindow ? current.windowStartedAt : now, lastFailedAt: now, ...(lockedUntil ? { lockedUntil } : {}), unlockedAt: null, unlockedBy: null },
    }, { upsert: true });
    await Audit.create({
      actor: null, actorName: '', actorEmail: '', actorRole: '', actorEmployeeId: '', ip: address,
      userAgent: String(req.get('user-agent') || '').slice(0, 240), action: 'auth.login.failed', target: address,
      detail: `Invalid credentials${email ? ` for ${String(email).slice(0, 254)}` : ''}`,
    }).catch(() => {});
    if (failures >= LOGIN_FAILURE_THRESHOLD && (!current?.lockedUntil || current.lockedUntil <= now)) {
      await Audit.create({
        actor: null, actorName: '', actorEmail: '', actorRole: '', actorEmployeeId: '', ip: address,
        userAgent: String(req.get('user-agent') || '').slice(0, 240), action: 'security.ip-locked', target: address,
        detail: 'Five failed sign-in attempts; temporary five-minute IP lock applied.',
      }).catch(() => {});
    }
  };

  return { ...limits, loginLock,
    importConcurrency: config.importConcurrency ?? 2,
    importLeaseMs: config.importLeaseMs ?? 120_000,
    async loginDelay(email) {
      if ((await account.get(destination(email)))?.totalHits >= policies.LOGIN_ACCOUNT.limit) await delay(750);
    },
    loginFailure: async (req, email) => {
      await account.increment(destination(email));
      if (loginLockEnabled) await recordLoginFailure(req, email);
    },
    loginSuccess: (email) => account.resetKey(destination(email)),
  };
}

export async function runImport(req, res, operation, completed) {
  const owner = randomUUID();
  const { importConcurrency, importLeaseMs: leaseMs } = req.app.locals.traffic;
  let slot;
  try {
    for (let index = 0; index < importConcurrency; index++) {
      const id = `import-slot:${index}`;
      try {
        const now = new Date();
        const lease = { owner, expiresAt: new Date(now.getTime() + leaseMs) };
        await TrafficCounter.collection.updateOne({ _id: id, $or: [{ expiresAt: { $lte: now } }, { expiresAt: null }] }, { $set: lease }, { upsert: true, timeoutMS: 2000 });
        slot = id;
        break;
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }
  } catch (error) {
    outage('IMPORT_CONCURRENCY', error, res);
    return unavailable(res);
  }
  if (!slot) {
    return res.status(429).set('Retry-After', '30').page('message', {
      title: 'Imports are busy', message: 'Import capacity is in use. Try again in 30 seconds.',
      link: { href: '/admin/imports', text: 'Back to imports' },
    });
  }
  const key = { _id: slot, owner };
  const heartbeat = setInterval(() => {
    TrafficCounter.collection.updateOne(key, { $set: { expiresAt: new Date(Date.now() + leaseMs) } }, { timeoutMS: 2000 })
      .catch((error) => outage('IMPORT_CONCURRENCY', error, res));
  }, Math.min(30_000, Math.floor(leaseMs / 3))).unref();
  let result;
  try {
    result = await operation();
  } finally {
    clearInterval(heartbeat);
    // Release before responding, so a following preview or commit can use the freed slot.
    try {
      await TrafficCounter.collection.deleteOne(key, { timeoutMS: 2000 });
    } catch (error) {
      outage('IMPORT_CONCURRENCY', error, res);
      await TrafficCounter.collection.deleteOne(key, { timeoutMS: 2000 }).catch(retryError => outage('IMPORT_CONCURRENCY', retryError, res));
    }
  }
  return completed(result);
}
