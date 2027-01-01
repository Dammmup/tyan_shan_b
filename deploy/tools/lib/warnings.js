'use strict';
const { siteUrl } = require('./net');

const HOUR = 3600_000;

/**
 * What the owner and the cashier should see on the site. Codes only: the site
 * has the words in three languages.
 */
function warningsFor({
  now = Date.now(),
  upSeconds,
  settings,
  backup = {},
  cloudOn,
  freeGb,
  addresses,
  lan,
}) {
  const out = [];
  const age = (iso) => (iso ? now - new Date(iso).getTime() : Infinity);
  const { local = {}, cloud = {}, extra = {} } = backup;

  // After a switch-on the first copy takes a few minutes, and a fresh
  // installation has had no time for copies yet.
  const settled = upSeconds > 20 * 60 && age(settings.installedAt) > 24 * HOUR;
  if (settled && age(local.lastOkAt) > 26 * HOUR) {
    out.push({ code: 'BACKUP_LOCAL', lastOkAt: local.lastOkAt ?? null });
  }
  if (settled && cloudOn && age(cloud.lastOkAt) > 50 * HOUR) {
    out.push({ code: 'BACKUP_CLOUD', lastOkAt: cloud.lastOkAt ?? null });
  }
  if (settings.backup?.extraDir && extra.lastError) {
    out.push({ code: 'BACKUP_EXTRA', lastOkAt: extra.lastOkAt ?? null });
  }
  if (freeGb !== null && freeGb !== undefined && freeGb < 5) {
    out.push({ code: 'DISK_LOW', freeGb: Math.round(freeGb * 10) / 10 });
  }
  // No network at all is the router's problem, not a changed address.
  if (settings.address && lan && !addresses.includes(settings.address)) {
    out.push({
      code: 'ADDRESS_CHANGED',
      was: siteUrl(settings.address, settings.port),
      now: siteUrl(lan, settings.port),
    });
  }
  return out;
}

module.exports = { warningsFor };
