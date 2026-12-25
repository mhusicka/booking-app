// Testovací server: dočasná databáze v paměti a falešné GoPay, TTLock i Brevo.
// Nikdy nesahá na ostrá data, i když je v .env ostré připojení.
const http = require('http');
const { MongoMemoryServer } = require('mongodb-memory-server-core');

const CONTROL_PORT = Number(process.env.CONTROL_PORT || 3101);
const state = { payments: {}, nextId: 9000000001, lockFails: false, emailFails: false, pins: {}, nextPin: 1, emails: [] };

function fakeRequest(config) {
  const url = config.url;
  const reply = (data) => Promise.resolve({ data, status: 200, statusText: 'OK', headers: {}, config });
  const fail = (msg) => Promise.reject(new Error(msg));
  if (url.includes('gate.gopay.cz')) {
    if (url.endsWith('/oauth2/token')) return reply({ access_token: 'x' });
    if (config.method === 'post') {
      const id = state.nextId++;
      state.payments[id] = { state: 'CREATED', body: JSON.parse(config.data) };
      return reply({ id, gw_url: `http://127.0.0.1:${process.env.PORT}/?fake-gateway=${id}` });
    }
    const p = state.payments[url.split('/').pop()];
    return p ? reply({ state: p.state }) : fail('payment not found');
  }
  if (url.includes('euapi.ttlock.com')) {
    if (url.endsWith('/oauth2/token')) return reply({ access_token: 'x' });
    if (state.lockFails) return fail('lock offline');
    const q = new URLSearchParams(config.data);
    if (url.endsWith('/add')) {
      const id = state.nextPin++;
      state.pins[id] = { pin: q.get('keyboardPwd'), start: Number(q.get('startDate')), end: Number(q.get('endDate')) };
      return reply({ keyboardPwdId: id });
    }
    if (q.get('deleteType') !== '2') return reply({ errcode: -1, errmsg: 'not deleted from lock' });
    delete state.pins[q.get('keyboardPwdId')];
    return reply({ errcode: 0 });
  }
  if (url.includes('api.brevo.com')) {
    if (state.emailFails) return fail('email down');
    const m = JSON.parse(config.data);
    state.emails.push({ to: m.to[0].email, subject: m.subject, html: m.htmlContent });
    return reply({});
  }
  return fail('Nepovolené volání ven: ' + url);
}

(async () => {
  const mongo = await MongoMemoryServer.create();
  Object.assign(process.env, {
    MONGO_URI: mongo.getUri('vozik_test'), PORT: process.env.PORT || '3100', BASE_URL: `http://127.0.0.1:${process.env.PORT || 3100}`,
    ADMIN_PASSWORD: 'test-admin', DEBUG_PASSWORD: 'test-debug', BREVO_API_KEY: 'x', SENDER_EMAIL: 'test@example.com',
    TTLOCK_CLIENT_ID: 'x', TTLOCK_CLIENT_SECRET: 'x', TTLOCK_USERNAME: 'x', TTLOCK_PASSWORD: 'x', MY_LOCK_ID: '1',
    GOPAY_GOID: '1', GOPAY_CLIENT_ID: 'x', GOPAY_CLIENT_SECRET: 'x', BACKGROUND_JOBS: '0', TRUST_PROXY: '1', NODE_ENV: 'test',
  });
  const axios = require('axios');
  axios.defaults.adapter = fakeRequest;
  const mongoose = require('mongoose');
  const { runBackgroundJobs } = require('../server.js');
  await mongoose.connection.asPromise();
  await mongoose.connection.collection('settings').insertOne({ type: 'global', dailyPrice: 235, taxRate: 15, webLocked: false });

  // Ovládání falešných služeb z testů
  http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    let out = { ok: true };
    const col = mongoose.connection.collection('reservations');
    if (req.url === '/reset') {
      await col.deleteMany({});
      Object.assign(state, { payments: {}, lockFails: false, emailFails: false, pins: {}, emails: [] });
    } else if (req.url === '/set') Object.assign(state, body);
    else if (req.url === '/pay') state.payments[body.id].state = body.state || 'PAID';
    else if (req.url === '/jobs') await runBackgroundJobs();
    else if (req.url === '/update') {
      for (const k of ['created', 'holdUntil']) if (body.set[k]) body.set[k] = new Date(body.set[k]);
      await col.updateOne({ reservationCode: body.code }, { $set: body.set });
    } else if (req.url === '/insert') { await col.insertOne({ ...body, created: new Date(body.created || Date.now()) }); }
    else if (req.url === '/state') out = { ...state, reservations: await col.find().toArray() };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(out));
  }).listen(CONTROL_PORT, '127.0.0.1');
})().catch((e) => { console.error(e); process.exit(1); });
