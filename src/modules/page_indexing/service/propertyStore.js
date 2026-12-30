import PageIndexProperty from '../model/PageIndexProperty.js';

const PACIFIC = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
/** Google counts daily quotas from midnight Pacific time. */
export const quotaDay = (now = new Date()) => PACIFIC.format(now);

/** The next quota day's start, found by stepping (so a daylight-saving day of 23 or 25 hours is right too). */
export function nextQuotaDay(now = new Date()) {
  const today = quotaDay(now);
  const step = 15 * 60_000;
  let t = Math.ceil((now.getTime() + 1) / step) * step;
  while (quotaDay(new Date(t)) === today) t += step;
  return new Date(t);
}

async function ensure(siteUrl) {
  try {
    await PageIndexProperty.updateOne({ site_url: siteUrl }, { $setOnInsert: { site_url: siteUrl } }, { upsert: true });
  } catch (error) {
    if (error?.code !== 11000) throw error; // another process created it at the same moment
  }
}

/** One conditional update, so only one worker can hold a property. The same owner cannot take it twice either. */
export async function acquireLease(siteUrl, owner, leaseMs, now = new Date()) {
  await ensure(siteUrl);
  const res = await PageIndexProperty.updateOne(
    { site_url: siteUrl, $or: [{ lease_until: null }, { lease_until: { $lte: now } }] },
    { $set: { lease_owner: owner, lease_until: new Date(now.getTime() + leaseMs) } },
  );
  return res.modifiedCount === 1;
}
export async function renewLease(siteUrl, owner, leaseMs, now = new Date()) {
  const res = await PageIndexProperty.updateOne({ site_url: siteUrl, lease_owner: owner, lease_until: { $gt: now } }, { $set: { lease_until: new Date(now.getTime() + leaseMs) } });
  return res.matchedCount === 1;
}
export const releaseLease = (siteUrl, owner) => PageIndexProperty.updateOne({ site_url: siteUrl, lease_owner: owner }, { $set: { lease_owner: null, lease_until: null } });

/** Takes ONE call of today's quota, or returns false. The limit is part of the update, so parallel calls cannot pass it. */
export async function reserveCall(siteUrl, limit, now = new Date()) {
  const day = quotaDay(now);
  await PageIndexProperty.updateOne({ site_url: siteUrl, quota_day: { $ne: day } }, { $set: { quota_day: day, quota_used: 0 } });
  const res = await PageIndexProperty.updateOne({ site_url: siteUrl, quota_day: day, quota_used: { $lt: limit } }, { $inc: { quota_used: 1 } });
  return res.modifiedCount === 1;
}

/** Counts a call made outside the worker (the URL Inspection box, the AI Agent), which uses the same Google quota. */
export async function recordCall(siteUrl, now = new Date()) {
  await ensure(siteUrl);
  await reserveCall(siteUrl, Number.MAX_SAFE_INTEGER, now);
}

export async function usedToday(siteUrl, now = new Date()) {
  const doc = await PageIndexProperty.findOne({ site_url: siteUrl }).lean();
  return doc?.quota_day === quotaDay(now) ? doc.quota_used : 0;
}
