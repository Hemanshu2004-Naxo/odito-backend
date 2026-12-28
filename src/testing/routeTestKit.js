/**
 * Shared setup for route tests: a throwaway local database, a small Express server, and a block on the outside network.
 * Test support only: never import it from application code. Import testDbGuard.js first in the test file.
 *
 * Environment values are set here, before any application module is loaded, so a developer's real .env keys are never used.
 */
import net from 'node:net';
import mongoose from 'mongoose';
import express from 'express';
import jwt from 'jsonwebtoken';

const MONGO = process.env.ROUTE_TEST_MONGO_URI || 'mongodb://127.0.0.1:27017';
const dbName = `odito_test_routes_${process.pid}`;

Object.assign(process.env, {
  NODE_ENV: 'test',
  MONGO_URI: `${MONGO}/${dbName}`,
  JWT_SECRET: 'route-test-secret-not-a-real-one-0123456789',
  CORS_ORIGIN: 'http://frontend.test',
  RESEND_API_KEY: 're_fake_for_tests',
  SALES_NOTIFICATION_EMAIL: 'sales@test.local',
});

// Outside network: every connection that is not to this computer is refused and remembered.
export const blockedConnections = [];
const isLocal = (host) => !host || /^(localhost|127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/i.test(host);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof options === 'object' ? options?.host : args[1];
  if (typeof host === 'string' && !isLocal(host)) {
    blockedConnections.push(host);
    process.nextTick(() => this.destroy(new Error(`Outside network is blocked in tests: ${host}`)));
    return this;
  }
  return connect.apply(this, args);
};

// Email: the provider sends through fetch, so mails are caught here instead of being sent.
export const sentMails = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (new URL(String(url?.url || url)).hostname !== 'api.resend.com') return realFetch(url, init);
  sentMails.push(JSON.parse(init.body));
  return new Response(JSON.stringify({ id: 'fake-mail' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

export const newId = () => new mongoose.Types.ObjectId();
export const tokenFor = (userId) => jwt.sign({ id: String(userId) }, process.env.JWT_SECRET, { expiresIn: '10m' });

/** Connects, adds users (`{ name: { roleId } }`), and returns their ids by name. */
export async function openDatabase(users = {}) {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  const ids = {};
  for (const [name, fields] of Object.entries(users)) {
    ids[name] = newId();
    await mongoose.connection.db.collection('users').insertOne({ _id: ids[name], email: `${name}@test.local`, firstName: name, lastName: 'Test', roleId: 5, isActive: true, ...fields });
  }
  return ids;
}

export async function closeDatabase() {
  if (mongoose.connection.readyState !== 1) return;
  await Promise.allSettled(Object.values(mongoose.models).map((m) => m.init()));
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
}

export async function addProject(ownerId, fields = {}) {
  const _id = newId();
  await mongoose.connection.db.collection('seoprojects').insertOne({ _id, user_id: ownerId, project_name: `P ${_id}`, main_url: 'https://site.test/', ...fields });
  return _id;
}

/** Mounts routers on a real server. `request(method, path, { as, body, headers })` signs in as a user id. */
export async function startServer(mounts) {
  const app = express();
  app.use(express.json());
  for (const [path, router] of Object.entries(mounts)) app.use(path, router);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    request: (method, path, { as, body, headers = {} } = {}) => realFetch(`${base}${path}`, {
      method,
      headers: { ...(as ? { Authorization: `Bearer ${tokenFor(as)}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    }),
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

/**
 * Replaces Chrome. Shared by every service that uses the `puppeteer` package. `browser.fail` makes the next page load fail.
 */
export async function fakePuppeteer() {
  const { default: puppeteer } = await import('puppeteer');
  const state = { launches: 0, closed: 0, urls: [], fail: null, pdf: Buffer.from('%PDF-1.7 fake report') };
  const page = {
    on() {}, setRequestInterception: async () => {}, evaluateOnNewDocument: async () => {},
    goto: async (url) => { state.urls.push(url); if (state.fail) throw new Error(state.fail); },
    waitForFunction: async () => {}, waitForSelector: async () => {},
    evaluate: async () => ({ ready: true, error: null, pages: 3, loadingVisible: false, errorVisible: false }),
    pdf: async () => state.pdf,
  };
  puppeteer.executablePath = async () => null;
  puppeteer.launch = async () => { state.launches += 1; return { newPage: async () => page, pages: async () => [], close: async () => { state.closed += 1; } }; };
  return state;
}
