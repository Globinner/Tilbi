const fs = require('fs');
const path = require('path');
const os = require('os');
const Store = require('electron-store');

const LICENSE_KEYS = [
  'authToken',
  'userEmail',
  'userId',
  'localCoupon',
  'redeemedCouponHashes',
  'subscriptionStatus',
  'lastValidationTime',
  'trialStartedAt',
  'deviceId',
];

function couponDirs() {
  const dirs = [];
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  dirs.push(path.join(appData, 'Tilbi'));
  if (process.env.PROGRAMDATA) dirs.push(path.join(process.env.PROGRAMDATA, 'Tilbi'));
  return dirs;
}

const COUPON_FILE = 'tilbi-coupon.json';

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeJsonFile(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  try {
    fs.renameSync(tmp, file);
  } catch (_) {
    fs.copyFileSync(tmp, file);
    try { fs.unlinkSync(tmp); } catch (__) {}
  }
}

function readDurableCoupon() {
  let best = null;
  couponDirs().forEach((dir) => {
    const data = readJsonFile(path.join(dir, COUPON_FILE));
    if (!data || !data.expiresAt) return;
    if (!best || new Date(data.expiresAt).getTime() > new Date(best.expiresAt).getTime()) {
      best = data;
    }
  });
  return best;
}

function writeDurableCoupon(local) {
  let wrote = 0;
  couponDirs().forEach((dir) => {
    try {
      writeJsonFile(path.join(dir, COUPON_FILE), local);
      wrote += 1;
    } catch (_) {}
  });
  return wrote;
}

const licenseStore = new Store({
  name: 'tilbi-license',
  cwd: path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Tilbi'),
});

function migrateFromClipboardStore() {
  try {
    const clipboardStore = new Store({ name: 'clipboard-history' });
    LICENSE_KEYS.forEach((key) => {
      if (licenseStore.has(key)) return;
      if (!clipboardStore.has(key)) return;
      licenseStore.set(key, clipboardStore.get(key));
    });
  } catch (_) {}
}

module.exports = {
  licenseStore,
  LICENSE_KEYS,
  migrateFromClipboardStore,
  readDurableCoupon,
  writeDurableCoupon,
};
