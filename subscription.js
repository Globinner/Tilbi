/**
 * Tilbi Subscription Management
 * Handles license validation, authentication, and subscription status
 */
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { licenseStore: store, migrateFromClipboardStore, readDurableCoupon, writeDurableCoupon } = require('./license-store');

migrateFromClipboardStore();

// Configuration
const API_BASE_URL = process.env.API_BASE_URL || 'http://127.0.0.1:3001';
const API_TIMEOUT_MS = 8000;
const DEVICE_ID = getDeviceId();

// Get unique device ID
function getDeviceId() {
  let deviceId = store.get('deviceId');
  if (!deviceId) {
    // Generate device ID based on machine info
    const machineId = os.hostname() + os.platform() + os.arch();
    deviceId = crypto.createHash('sha256').update(machineId).digest('hex').substring(0, 32);
    store.set('deviceId', deviceId);
  }
  return deviceId;
}

// Get device name
function getDeviceName() {
  return os.hostname() || 'Unknown Device';
}

// Make API request
async function apiRequest(endpoint, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint, API_BASE_URL);
    const protocol = url.protocol === 'https:' ? https : http;
    const body = options.body ? JSON.stringify(options.body) : null;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    if (body) {
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    if (options.headers) {
      Object.assign(headers, options.headers);
    }
    Object.keys(headers).forEach((key) => {
      if (headers[key] === undefined || headers[key] === null) {
        delete headers[key];
      }
    });

    const req = protocol.request({
      hostname: url.hostname === 'localhost' ? '127.0.0.1' : url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method: options.method || 'GET',
      family: 4,
      headers
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const refreshed = (res.headers && (res.headers['x-new-token'] || res.headers['X-New-Token'])) || (json && json.token);
          if (refreshed) saveAuthToken(refreshed);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(json);
          } else {
            const message = (json && (json.error || (json.errors && json.errors[0] && json.errors[0].msg))) || `HTTP ${res.statusCode}`;
            reject(new Error(message));
          }
        } catch (error) {
          reject(new Error(data ? `Invalid JSON response: ${data}` : `Empty response (HTTP ${res.statusCode})`));
        }
      });
    });

    req.on('error', (err) => {
      if (err && err.code === 'ABORT_ERR') return;
      if (err && (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND')) {
        reject(new Error('Billing server is not running. Start it with: cd server && npm start'));
        return;
      }
      reject(err);
    });
    req.setTimeout(API_TIMEOUT_MS, () => {
      req.destroy();
      reject(new Error('Billing request timed out. Retry Refresh status.'));
    });

    if (body) {
      req.write(body);
    }

    req.end();
  });
}

// Authentication
async function login(email, password) {
  try {
    const response = await apiRequest('/api/auth/login', {
      method: 'POST',
      body: { email, password }
    });
    
    if (response.success && response.token) {
      store.set('authToken', response.token);
      store.set('userEmail', email);
      store.set('userId', response.user.id);
      return { success: true, user: response.user, token: response.token };
    }
    
    throw new Error('Invalid response from server');
  } catch (error) {
    return { success: false, error: error.message };
  }
}

async function register(email, password) {
  try {
    const response = await apiRequest('/api/auth/register', {
      method: 'POST',
      body: { email, password }
    });
    
    if (response.success && response.token) {
      store.set('authToken', response.token);
      store.set('userEmail', email);
      store.set('userId', response.user.id);
      return { success: true, user: response.user, token: response.token };
    }
    
    throw new Error('Invalid response from server');
  } catch (error) {
    return { success: false, error: error.message };
  }
}

function logout() {
  store.delete('authToken');
  store.delete('userEmail');
  store.delete('userId');
}

function isAuthenticated() {
  return !!store.get('authToken');
}

function getAccount() {
  return {
    authenticated: isAuthenticated(),
    email: store.get('userEmail') || null,
    userId: store.get('userId') || null,
  };
}

function getAuthToken() {
  return store.get('authToken');
}

function looksLikeJwt(value) {
  return typeof value === 'string' && value.split('.').length === 3 && value.length > 20;
}

function saveAuthToken(token) {
  if (looksLikeJwt(token)) {
    store.set('authToken', token);
  }
}

function isSessionErrorMessage(message) {
  return /invalid or expired token|access token required|invalid session|please sign in again/i.test(String(message || ''));
}

async function refreshSession() {
  const token = getAuthToken();
  if (!token) return false;
  try {
    const response = await apiRequest('/api/auth/refresh', {
      method: 'POST',
      token,
    });
    if (response && response.token) saveAuthToken(response.token);
    return true;
  } catch (_) {
    return false;
  }
}

async function authRequest(endpoint, options = {}) {
  const token = getAuthToken();
  if (!token) {
    throw new Error('Please sign in again.');
  }
  try {
    return await apiRequest(endpoint, { ...options, token: getAuthToken() });
  } catch (error) {
    if (!isSessionErrorMessage(error.message)) throw error;
    const ok = await refreshSession();
    if (!ok) throw new Error('Please sign in again.');
    return await apiRequest(endpoint, { ...options, token: getAuthToken() });
  }
}

const TRIAL_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

function getTrialState() {
  let started = Number(store.get('trialStartedAt') || 0);
  if (!started) {
    started = Date.now();
    store.set('trialStartedAt', started);
  }
  const ends = started + TRIAL_DURATION_MS;
  const remaining = ends - Date.now();
  return {
    active: remaining > 0,
    trialStartedAt: started,
    trialEndsAt: ends,
    daysLeft: Math.max(0, Math.ceil(remaining / (24 * 60 * 60 * 1000))),
  };
}

const LOCAL_PLAN = {
  1: 'coupon_1m',
  3: 'coupon_3m',
  6: 'coupon_6m',
  12: 'coupon_1y',
};

function normalizeCouponCode(code) {
  return String(code || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

function hashCouponCode(code) {
  return crypto.createHash('sha256').update(normalizeCouponCode(code)).digest('hex');
}

function addMonths(date, months) {
  const d = new Date(date);
  const day = d.getDate();
  d.setMonth(d.getMonth() + months);
  if (d.getDate() < day) d.setDate(0);
  return d;
}

function catalogPaths() {
  const files = [
    path.join(__dirname, 'coupons-catalog.json'),
    path.join(process.cwd(), 'coupons-catalog.json'),
  ];
  if (process.resourcesPath) {
    files.push(path.join(process.resourcesPath, 'coupons-catalog.json'));
    files.push(path.join(process.resourcesPath, 'app.asar', 'coupons-catalog.json'));
    files.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'coupons-catalog.json'));
  }
  return files;
}

function loadCouponCatalog() {
  for (const file of catalogPaths()) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && Array.isArray(data.codes) && data.codes.length) return data.codes;
    } catch (_) {}
  }
  return [];
}

function couponStillValid(local) {
  return !!(local && local.expiresAt && new Date(local.expiresAt).getTime() > Date.now());
}

function monthsForPlan(planType) {
  if (planType === 'coupon_1y') return 12;
  if (planType === 'coupon_6m') return 6;
  if (planType === 'coupon_3m') return 3;
  if (planType === 'coupon_1m') return 1;
  return 0;
}

function getLocalCouponState() {
  let fromStore = null;
  try { fromStore = store.get('localCoupon'); } catch (_) {}
  const fromDisk = readDurableCoupon();
  const candidates = [fromStore, fromDisk].filter(couponStillValid);
  if (!candidates.length) {
    let cached = null;
    try { cached = store.get('subscriptionStatus'); } catch (_) {}
    const months = cached ? monthsForPlan(cached.planType) : 0;
    if (cached && cached.valid && months && new Date(cached.expiresAt).getTime() > Date.now()) {
      const repaired = {
        planType: cached.planType,
        startedAt: cached.lastValidatedAt || new Date().toISOString(),
        expiresAt: cached.expiresAt,
        durationMonths: months,
      };
      try { store.set('localCoupon', repaired); } catch (_) {}
      writeDurableCoupon(repaired);
      return repaired;
    }
    return null;
  }
  candidates.sort((a, b) => new Date(b.expiresAt).getTime() - new Date(a.expiresAt).getTime());
  const best = candidates[0];
  if (!couponStillValid(fromStore) || fromStore.expiresAt !== best.expiresAt) {
    try { store.set('localCoupon', best); } catch (_) {}
    writeDurableCoupon(best);
  }
  return best;
}

function localSubscriptionResponse() {
  const local = getLocalCouponState();
  if (!local) return null;
  return {
    id: 'local-coupon',
    provider: 'coupon',
    planType: local.planType,
    status: 'active',
    currentPeriodStart: local.startedAt,
    currentPeriodEnd: local.expiresAt,
    cancelAtPeriodEnd: true,
  };
}

function rememberLocalCoupon(months) {
  const now = new Date();
  const existing = getLocalCouponState();
  const startFrom = existing ? new Date(existing.expiresAt) : now;
  const startedAt = existing ? existing.startedAt : now.toISOString();
  const expiresAt = addMonths(startFrom > now ? startFrom : now, months).toISOString();
  const planType = LOCAL_PLAN[months] || 'coupon_1m';
  const local = { planType, startedAt, expiresAt, durationMonths: months };
  try { store.set('localCoupon', local); } catch (_) {}
  writeDurableCoupon(local);
  try { store.set('subscriptionStatus', {
    valid: true,
    planType,
    expiresAt,
    cancelAtPeriodEnd: true,
    lastValidatedAt: now.toISOString(),
    lastValidatedOnline: true,
  }); } catch (_) {}
  try { store.set('lastValidationTime', Date.now()); } catch (_) {}
  return local;
}

function redeemCouponLocally(rawCode) {
  const code = normalizeCouponCode(rawCode);
  if (!/^[A-Z0-9-]{8,32}$/.test(code)) {
    return { success: false, error: 'Invalid coupon code' };
  }
  const hash = hashCouponCode(code);
  const catalog = loadCouponCatalog();
  const redeemed = store.get('redeemedCouponHashes') || [];
  if (redeemed.includes(hash)) {
    const existing = getLocalCouponState();
    if (existing) {
      return {
        success: true,
        message: 'This coupon is already saved on this computer.',
        coupon: { durationMonths: existing.durationMonths, planType: existing.planType },
        subscription: localSubscriptionResponse(),
      };
    }
  }
  const match = catalog.find((row) => row && row.h === hash);
  if (!match) {
    if (!catalog.length) {
      return { success: false, error: 'Coupon list is missing on this Tilbi. Use Check for Updates, then redeem again.' };
    }
    return { success: false, error: 'Coupon not found' };
  }
  const months = Number(match.m);
  if (![1, 3, 6, 12].includes(months)) {
    return { success: false, error: 'Coupon not found' };
  }
  if (!redeemed.includes(hash)) {
    try { store.set('redeemedCouponHashes', redeemed.concat(hash)); } catch (_) {}
  }
  const local = rememberLocalCoupon(months);
  const label = months === 12 ? '1 year' : months === 1 ? '1 month' : `${months} months`;
  return {
    success: true,
    message: `Coupon redeemed. You now have ${label} of Tilbi.`,
    coupon: { durationMonths: months, planType: local.planType, label },
    subscription: localSubscriptionResponse(),
  };
}

async function evaluateAccess() {
  const trial = getTrialState();
  const local = getLocalCouponState();
  if (local) {
    return {
      allowed: true,
      source: 'subscription',
      reason: null,
      trial,
      account: getAccount(),
      planType: local.planType,
    };
  }

  const cached = store.get('subscriptionStatus');
  if (cached && cached.valid && cached.expiresAt && new Date(cached.expiresAt).getTime() > Date.now()) {
    return {
      allowed: true,
      source: 'subscription',
      reason: null,
      trial,
      account: getAccount(),
      planType: cached.planType || null,
    };
  }

  if (getAuthToken()) {
    await refreshSession();
  }
  const account = getAccount();

  if (account.authenticated) {
    const result = await validateLicense();
    if (result && result.valid) {
      return {
        allowed: true,
        source: result.offline ? 'offline' : 'subscription',
        reason: result.offline ? (result.warning || 'Offline grace period') : null,
        trial,
        account,
        planType:
          (result.subscription && result.subscription.planType) ||
          (store.get('subscriptionStatus') || {}).planType ||
          null,
      };
    }
    if (trial.active) {
      return {
        allowed: true,
        source: 'trial',
        reason: result && result.reason ? result.reason : null,
        trial,
        account,
        planType: null,
      };
    }
    const savedAfterCheck = getLocalCouponState();
    if (savedAfterCheck) {
      return {
        allowed: true,
        source: 'subscription',
        reason: null,
        trial,
        account,
        planType: savedAfterCheck.planType,
      };
    }
    return {
      allowed: false,
      source: result && result.requiresOnline ? 'offline-expired' : 'unpaid',
      reason:
        (result && result.reason) ||
        'No active subscription. Choose Monthly $5 or Yearly $29, or redeem a coupon.',
      trial,
      account,
      planType: null,
    };
  }

  if (trial.active) {
    return {
      allowed: true,
      source: 'trial',
      reason: null,
      trial,
      account,
      planType: null,
    };
  }

  const savedAtEnd = getLocalCouponState();
  if (savedAtEnd) {
    return {
      allowed: true,
      source: 'subscription',
      reason: null,
      trial,
      account,
      planType: savedAtEnd.planType,
    };
  }

  return {
    allowed: false,
    source: 'trial-expired',
    reason: 'Your 7-day trial has ended. Sign in and subscribe, or redeem a coupon.',
    trial,
    account,
    planType: null,
  };
}

// License validation
async function validateLicense() {
  const token = getAuthToken();
  if (!token) {
    return { valid: false, reason: 'Not authenticated' };
  }

  try {
    const response = await authRequest('/api/license/validate', {
      method: 'POST',
      body: {
        deviceId: DEVICE_ID,
        deviceName: getDeviceName()
      }
    });

    if (response.valid) {
      // Store validation result with server timestamp
      store.set('subscriptionStatus', {
        valid: true,
        planType: response.subscription.planType,
        expiresAt: response.subscription.expiresAt,
        cancelAtPeriodEnd: response.subscription.cancelAtPeriodEnd,
        lastValidatedAt: response.serverTime || new Date().toISOString(), // Server's time, not local!
        lastValidatedOnline: true
      });
      
      // Store last successful validation timestamp
      store.set('lastValidationTime', Date.now());
    } else if (!getLocalCouponState()) {
      store.set('subscriptionStatus', {
        valid: false,
        reason: response.reason,
        expiresAt: response.expiresAt,
        lastValidatedAt: response.serverTime || new Date().toISOString(),
        lastValidatedOnline: true
      });
    }

    return response;
  } catch (error) {
    console.error('License validation error:', error);
    
    // Offline grace period - but with security checks
    const lastStatus = store.get('subscriptionStatus');
    const lastValidationTime = store.get('lastValidationTime');
    
    if (lastStatus && lastStatus.valid && lastValidationTime) {
      // Check if last validation was recent (within 7 days)
      const daysSinceValidation = (Date.now() - lastValidationTime) / (1000 * 60 * 60 * 24);
      
      if (daysSinceValidation > 7) {
        // Too long offline - require online validation
        return { 
          valid: false, 
          reason: 'Online validation required. Please connect to internet.',
          requiresOnline: true
        };
      }
      
      // Check expiry using server-provided expiry date (not local clock!)
      const expiresAt = new Date(lastStatus.expiresAt);
      const now = new Date();
      
      // Use server time if available, otherwise estimate based on last validation
      if (lastStatus.lastValidatedAt) {
        const serverTimeWhenValidated = new Date(lastStatus.lastValidatedAt);
        const timeSinceValidation = now.getTime() - lastValidationTime;
        const estimatedServerTime = new Date(serverTimeWhenValidated.getTime() + timeSinceValidation);
        
        if (expiresAt > estimatedServerTime) {
          return { 
            valid: true, 
            offline: true, 
            subscription: lastStatus,
            warning: 'Offline mode - will require online validation soon'
          };
        }
      } else {
        // Fallback: use local time but warn
        if (expiresAt > now) {
          return { 
            valid: true, 
            offline: true, 
            subscription: lastStatus,
            warning: 'Offline mode - please connect to internet to verify subscription'
          };
        }
      }
    }
    
    return { valid: false, reason: 'Validation failed: ' + error.message, requiresOnline: true };
  }
}

// Get subscription status
async function getSubscriptionStatus() {
  const localSub = localSubscriptionResponse();
  const token = getAuthToken();
  if (!token) {
    return { subscription: localSub };
  }

  try {
    const response = await authRequest('/api/subscription', {
      method: 'GET',
    });
    
    if (response.subscription && !localSub) {
      store.set('subscriptionStatus', {
        valid: response.subscription.status === 'active',
        planType: response.subscription.planType,
        expiresAt: response.subscription.currentPeriodEnd,
        cancelAtPeriodEnd: response.subscription.cancelAtPeriodEnd
      });
    }

    if (localSub) return { subscription: localSub };
    return response.subscription ? response : { subscription: null };
  } catch (error) {
    console.error('Get subscription error:', error);
    return { subscription: localSub, error: error.message };
  }
}

// Create subscription checkout — provider: 'stripe' | 'paypal'
function notifyServerOfCoupon(code) {
  if (!getAuthToken()) return;
  authRequest('/api/coupon/redeem', {
    method: 'POST',
    body: { code },
  }).catch(() => {});
}

async function redeemCoupon(code) {
  const localResult = redeemCouponLocally(code);
  if (localResult.success) {
    notifyServerOfCoupon(code);
    return localResult;
  }

  const token = getAuthToken();
  if (!token) return localResult;

  try {
    await refreshSession();
    const response = await authRequest('/api/coupon/redeem', {
      method: 'POST',
      body: { code },
    });

    const months = Number((response.coupon && response.coupon.durationMonths) || 0);
    if ([1, 3, 6, 12].includes(months)) {
      rememberLocalCoupon(months);
      const hash = hashCouponCode(code);
      const redeemed = store.get('redeemedCouponHashes') || [];
      if (!redeemed.includes(hash)) {
        store.set('redeemedCouponHashes', redeemed.concat(hash));
      }
    } else if (response.subscription) {
      store.set('subscriptionStatus', {
        valid: response.subscription.status === 'active',
        planType: response.subscription.planType,
        expiresAt: response.subscription.currentPeriodEnd,
        cancelAtPeriodEnd: response.subscription.cancelAtPeriodEnd,
        lastValidatedAt: new Date().toISOString(),
        lastValidatedOnline: true,
      });
      store.set('lastValidationTime', Date.now());
    }

    return {
      success: true,
      message: response.message,
      coupon: response.coupon,
      subscription: response.subscription,
    };
  } catch (error) {
    const localResult = redeemCouponLocally(code);
    if (localResult.success) return localResult;
    const message = error.message || 'Could not redeem coupon';
    if (/billing server is not running|timed out|econnrefused/i.test(message)) {
      return { success: false, error: localResult.error || message };
    }
    if (isSessionErrorMessage(message)) {
      return { success: false, error: localResult.error || 'Please sign in again, then redeem the coupon.' };
    }
    return { success: false, error: localResult.error && localResult.error !== 'Coupon not found' ? localResult.error : message };
  }
}

async function createSubscription(planType, provider = 'stripe') {
  const token = getAuthToken();
  if (!token) {
    return { success: false, error: 'Not authenticated' };
  }

  try {
    const response = await authRequest('/api/subscription/create', {
      method: 'POST',
      body: { planType, provider },
    });

    return {
      success: true,
      provider: response.provider || provider,
      checkoutUrl: response.checkoutUrl,
      subscriptionId: response.subscriptionId || null,
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

async function confirmPayPalSubscription(subscriptionId) {
  const token = getAuthToken();
  if (!token) {
    return { success: false, error: 'Not authenticated' };
  }

  try {
    const response = await authRequest('/api/subscription/paypal/confirm', {
      method: 'POST',
      body: { subscriptionId },
    });
    return { success: true, subscription: response.subscription };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

// Cancel subscription
async function cancelSubscription(cancelImmediately = false) {
  const token = getAuthToken();
  if (!token) {
    return { success: false, error: 'Not authenticated' };
  }

  try {
    const response = await authRequest('/api/subscription/cancel', {
      method: 'POST',
      body: { cancelImmediately }
    });
    
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

// Resume subscription
async function resumeSubscription() {
  const token = getAuthToken();
  if (!token) {
    return { success: false, error: 'Not authenticated' };
  }

  try {
    const response = await authRequest('/api/subscription/resume', {
      method: 'POST',
    });
    
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

// Get billing portal URL
async function getBillingPortalUrl() {
  const token = getAuthToken();
  if (!token) {
    return { success: false, error: 'Not authenticated' };
  }

  try {
    const response = await authRequest('/api/subscription/billing-portal', {
      method: 'POST',
    });
    
    return { success: true, url: response.url };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

module.exports = {
  login,
  register,
  logout,
  isAuthenticated,
  getAccount,
  getAuthToken,
  getTrialState,
  evaluateAccess,
  validateLicense,
  getSubscriptionStatus,
  createSubscription,
  redeemCoupon,
  confirmPayPalSubscription,
  cancelSubscription,
  resumeSubscription,
  getBillingPortalUrl,
  getDeviceId: () => DEVICE_ID,
  getDeviceName
};

