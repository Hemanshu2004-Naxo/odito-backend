import mongoose from 'mongoose';
import { LoggerUtil } from '../../../../utils/LoggerUtil.js';
import { getAiVisibilityDailyLimit } from '../../../../config/plans.js';
import { SpendDay, SpendReservation } from '../models/AiVisibilitySpend.js';

/**
 * Daily spending limits: per account ($1.00) and for the whole system ($25.00, alert at $15.00). UTC days. There is no monthly limit.
 *
 * A run RESERVES the most it may cost before anything is queued and is settled to its real cost when it ends. Reserving is one conditional
 * update on the day's counter, so runs that start together can never pass a limit. A crash at any point can only leave too MUCH money
 * counted for that day, never too little.
 */

const round6 = (n) => Math.round(n * 1e6) / 1e6;
const positive = (raw, dflt) => { const n = Number(raw); return raw != null && String(raw).trim() !== '' && Number.isFinite(n) && n > 0 ? n : dflt; };
const isDuplicateKey = (e) => e && (e.code === 11000 || e.code === 11001);

export const DEFAULT_ACCOUNT_DAILY_LIMIT = 1;
export const DEFAULT_SYSTEM_DAILY_LIMIT = 25;
export const DEFAULT_SYSTEM_DAILY_ALERT = 15;

/** Always on: 0 or an invalid value means the default, never "no limit". */
export function getSpendConfig(env = process.env) {
  return Object.freeze({
    accountPerDay: positive(env.AI_VISIBILITY_ACCOUNT_DAILY_LIMIT, DEFAULT_ACCOUNT_DAILY_LIMIT),
    systemPerDay: positive(env.AI_VISIBILITY_SYSTEM_DAILY_LIMIT, DEFAULT_SYSTEM_DAILY_LIMIT),
    systemAlert: positive(env.AI_VISIBILITY_SYSTEM_DAILY_ALERT, DEFAULT_SYSTEM_DAILY_ALERT),
  });
}

export const dayOf = (now) => now.toISOString().slice(0, 10);
export const nextDay = (now) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));

/** The account's limit: its plan's own number when the plan sets one, else the configured default. */
export async function accountLimitFor(userId, { config = getSpendConfig(), loadPlanId = defaultLoadPlanId } = {}) {
  let planId = null;
  try { planId = await loadPlanId(userId); } catch { /* an unreadable plan falls back to the default limit */ }
  return getAiVisibilityDailyLimit(planId) ?? config.accountPerDay;
}
async function defaultLoadPlanId(userId) {
  if (!mongoose.isValidObjectId(userId)) return null;
  const user = await mongoose.connection.collection('users').findOne({ _id: new mongoose.Types.ObjectId(String(userId)) }, { projection: { 'subscription.plan': 1 } });
  return user?.subscription?.plan ?? null;
}

/** Adds `amount` to a day counter only when it stays within `limit`. One atomic update. @returns the counter, or null when it does not fit */
async function addWithin(id, day, amount, limit, now) {
  if (amount > limit) return null;
  const update = { $inc: { amount }, $setOnInsert: { day, purgeAt: new Date(now.getTime() + 400 * 86_400_000) } };
  for (let i = 0; i < 2; i += 1) {
    try {
      // The tolerance only absorbs floating-point dust (0.1 + 0.2), it is far below any price.
      return await SpendDay.findOneAndUpdate({ _id: id, amount: { $lte: limit - amount + 1e-9 } }, update, { upsert: true, returnDocument: 'after' }).lean();
    } catch (error) {
      if (!isDuplicateKey(error)) throw error; // the counter exists but is too full, or another run created it just now: look once more
    }
  }
  return null;
}

/**
 * @param {{ id:string, userId:string, projectId?:string, amount:number, base?:number, kind?:string, now?:Date }} input  `id` = the run (or round)
 * @returns {Promise<{ok:true}|{ok:false, code:'ACCOUNT_DAILY_LIMIT'|'SYSTEM_DAILY_LIMIT', availableAt:Date}>}
 */
export async function reserveSpend({ id, userId, projectId = null, amount, base = 0, kind = 'run', now = new Date() }, { config = getSpendConfig(), loadPlanId } = {}) {
  const day = dayOf(now);
  const user = String(userId);
  const sum = round6(amount);
  const limit = await accountLimitFor(user, { config, ...(loadPlanId ? { loadPlanId } : {}) });
  if (!(await addWithin(`user:${user}:${day}`, day, sum, limit, now))) return { ok: false, code: 'ACCOUNT_DAILY_LIMIT', availableAt: nextDay(now) };
  const system = await addWithin(`system:${day}`, day, sum, config.systemPerDay, now);
  if (!system) {
    await SpendDay.updateOne({ _id: `user:${user}:${day}` }, { $inc: { amount: -sum } });
    LoggerUtil.error('AI Visibility: the daily system spending limit is reached', { day, limit: config.systemPerDay });
    return { ok: false, code: 'SYSTEM_DAILY_LIMIT', availableAt: nextDay(now) };
  }
  try {
    await SpendReservation.create({ _id: String(id), kind, userId: user, projectId: mongoose.isValidObjectId(projectId) ? projectId : null, day, reserved: sum, base: round6(base) });
  } catch (error) {
    await releaseFrom({ userId: user, day }, sum);
    if (!isDuplicateKey(error)) throw error;
    return { ok: true, existing: true }; // this run already holds its reservation
  }
  if (system.amount >= config.systemAlert && !system.alertedAt) await alertOnce(day, system.amount, config);
  return { ok: true };
}

async function releaseFrom({ userId, day }, amount) {
  if (!amount) return;
  await Promise.all([
    SpendDay.updateOne({ _id: `user:${userId}:${day}` }, { $inc: { amount: -amount } }),
    SpendDay.updateOne({ _id: `system:${day}` }, { $inc: { amount: -amount } }),
  ]);
}

async function alertOnce(day, amount, config) {
  const first = await SpendDay.updateOne({ _id: `system:${day}`, alertedAt: null }, { $set: { alertedAt: new Date() } });
  if (first.modifiedCount === 1) LoggerUtil.error('AI Visibility: daily spending passed the alert level', { day, amount: round6(amount), alertAt: config.systemAlert, limit: config.systemPerDay });
}

/** The work is over: the day keeps its real cost and gets the rest back. `total` = everything the run has cost so far. Idempotent. */
export async function settleSpend({ id, total }) {
  const open = await SpendReservation.findOne({ _id: String(id), status: 'open' }).lean();
  if (!open) return false;
  const actual = round6(Math.max(0, (total ?? 0) - open.base));
  const mine = await SpendReservation.updateOne({ _id: open._id, status: 'open' }, { $set: { status: 'settled', actual } });
  if (mine.modifiedCount !== 1) return false;
  await releaseFrom(open, round6(open.reserved - actual));
  return true;
}

export const spendIdOf = (run) => (run.retryCount > 0 ? `${run._id}:r${run.retryCount}` : String(run._id));

/** What the account has left today, for the page. */
export async function accountSpendToday({ userId, now = new Date() }, deps = {}) {
  const [limit, day] = await Promise.all([accountLimitFor(String(userId), deps), SpendDay.findById(`user:${userId}:${dayOf(now)}`).lean()]);
  return { limit, used: round6(day?.amount ?? 0), resetsAt: nextDay(now) };
}

export default { reserveSpend, settleSpend, accountSpendToday, getSpendConfig, accountLimitFor, spendIdOf };
