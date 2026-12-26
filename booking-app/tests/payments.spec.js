const { test, expect } = require('@playwright/test');
const { ADMIN_PASSWORD, dateFromToday } = require('./helpers');

const CTL = `http://127.0.0.1:${Number(process.env.PLAYWRIGHT_PORT || 3100) + 1}`;
let ip = 0;
const from = () => ({ 'x-real-ip': `10.0.${Math.floor(++ip / 250)}.${ip % 250}` });
const customer = (n = 1) => ({ name: `Zákazník ${n}`, email: `z${n}@example.com`, phone: `+420 777 000 00${n}` });
const term = (from_, to, time = '10:00', endTime = time) => ({ startDate: dateFromToday(from_), endDate: dateFromToday(to), time, endTime });

test.describe('Platby, PIN a admin', () => {
  let ctl, state, reserve, code;

  test.beforeEach(async ({ request }) => {
    ctl = (path, data = {}) => request.post(CTL + path, { data });
    state = async () => (await request.get(CTL + '/state')).json();
    reserve = (data) => request.post('/create-payment', { data, headers: from() });
    code = async (c) => (await state()).reservations.find((r) => r.reservationCode === c);
    await ctl('/reset');
  });
  const login = (request) => request.post('/admin/login', { data: { password: ADMIN_PASSWORD }, headers: from() });
  const last = async () => (await state()).reservations.at(-1);
  const expire = (r) => ctl('/update', { code: r.reservationCode, set: { holdUntil: Date.now() - 1000 } });

  test('zaplacení: jeden PIN a jeden e-mail i při souběhu návratu a notifikace', async ({ request }) => {
    expect((await reserve({ ...term(3, 4), ...customer(), price: 1 })).ok()).toBeTruthy();
    const r = await last();
    expect(r.price).toBe(235);
    await ctl('/pay', { id: r.gopayId });
    await Promise.all([
      request.get(`/payment-return?id=${r.gopayId}`, { maxRedirects: 0 }),
      request.post('/api/payment-notify', { data: { id: Number(r.gopayId) } }),
      request.get(`/api/payment-notify?id=${r.gopayId}`),
    ]);
    await expect.poll(async () => (await code(r.reservationCode)).emailPending).toBe(false);
    const s = await state();
    expect(Object.keys(s.pins)).toHaveLength(1);
    expect(s.emails.filter((e) => e.to === 'z1@example.com')).toHaveLength(1);
    const pin = Object.values(s.pins)[0];
    expect(s.emails[0].html).toContain(pin.pin);
    // PIN platí v českém čase a 30 minut po konci
    expect(new Date(pin.start).toLocaleTimeString('cs-CZ', { timeZone: 'Europe/Prague' })).toBe('10:00:00');
    expect(new Date(pin.end).toLocaleTimeString('cs-CZ', { timeZone: 'Europe/Prague' })).toBe('10:30:00');
    expect((await (await request.get(`/api/check/${r.reservationCode}`)).json()).passcode).toBe(pin.pin);
  });

  test('pozdní platba, termín volný: zákazník dostane PIN', async ({ request }) => {
    await reserve({ ...term(3, 4), ...customer() });
    const r = await last();
    await ctl('/update', { code: r.reservationCode, set: { paymentStatus: 'CANCELED' } });
    await ctl('/pay', { id: r.gopayId });
    await request.get(`/payment-return?id=${r.gopayId}`, { maxRedirects: 0 });
    expect(await code(r.reservationCode)).toMatchObject({ paymentStatus: 'PAID', pinPending: false });
  });

  test('pozdní platba, termín obsazený: upozornění na vrácení peněz', async ({ request }) => {
    await reserve({ ...term(3, 4), ...customer(1) });
    const a = await last();
    await expire(a);
    expect((await reserve({ ...term(3, 4), ...customer(2) })).ok()).toBeTruthy();
    await ctl('/pay', { id: a.gopayId });
    await request.post('/api/payment-notify', { data: { id: a.gopayId } });
    await expect.poll(async () => (await state()).emails.length).toBe(2);
    expect((await code(a.reservationCode)).paymentStatus).toBe('REFUND_NEEDED');
    expect(Object.keys((await state()).pins)).toHaveLength(0);
    await login(request);
    await request.post(`/admin/reservations/${a._id}/refunded`);
    await request.post('/api/payment-notify', { data: { id: a.gopayId } });
    expect((await code(a.reservationCode)).paymentStatus).toBe('CANCELED');
  });

  test('ztracená notifikace: platbu dohledá úklid', async () => {
    await reserve({ ...term(3, 4), ...customer() });
    const r = await last();
    await ctl('/pay', { id: r.gopayId });
    await expire(r);
    await ctl('/jobs');
    expect(await code(r.reservationCode)).toMatchObject({ paymentStatus: 'PAID', pinPending: false, emailPending: false });
  });

  test('zámek nefunguje: žádný neplatný PIN, po opravě se doručí', async ({ request, page }) => {
    await reserve({ ...term(3, 4), ...customer() });
    const r = await last();
    await ctl('/pay', { id: r.gopayId });
    await ctl('/set', { lockFails: true });
    await request.get(`/payment-return?id=${r.gopayId}`, { maxRedirects: 0 });
    let s = await state();
    expect(s.emails.find((e) => e.to === 'z1@example.com').subject).toContain('Platba přijata');
    expect(s.emails.some((e) => e.subject.includes('Zámek nepřijal PIN'))).toBeTruthy();
    await page.goto(`/check.html?id=${r.reservationCode}`);
    await expect(page.locator('#wait-title')).toHaveText('PIN k zámku připravujeme');
    await expect(page.locator('#pin-wrapper')).toBeHidden();
    await ctl('/set', { lockFails: false });
    await ctl('/jobs');
    s = await state();
    const pin = Object.values(s.pins)[0].pin;
    expect(s.emails.at(-2).html).toContain(pin);
    await expect(page.locator('#out-pin')).toHaveText(pin, { timeout: 15_000 });
  });

  test('výpadek e-mailu: potvrzení se pošle později', async ({ request }) => {
    await reserve({ ...term(3, 4), ...customer() });
    const r = await last();
    await ctl('/pay', { id: r.gopayId });
    await ctl('/set', { emailFails: true });
    await request.get(`/payment-return?id=${r.gopayId}`, { maxRedirects: 0 });
    await ctl('/set', { emailFails: false });
    await ctl('/jobs');
    expect((await state()).emails.filter((e) => e.to === 'z1@example.com')).toHaveLength(1);
  });

  test('uvízlá rezervace PROCESSING se dokončí', async () => {
    await ctl('/insert', { ...term(3, 4), ...customer(), reservationCode: 'STUCK1', price: 235, paymentStatus: 'PROCESSING', created: Date.now() - 600000 });
    await ctl('/jobs');
    expect(await code('STUCK1')).toMatchObject({ paymentStatus: 'PAID', pinPending: false });
  });

  test('zrušená platba uvolní termín a web to řekne', async ({ page }) => {
    await reserve({ ...term(3, 4), ...customer(1) });
    const r = await last();
    await ctl('/pay', { id: r.gopayId, state: 'CANCELED' });
    await page.goto(`/payment-return?id=${r.gopayId}`);
    await expect(page.locator('#page-notice')).toContainText('Platba neproběhla');
    expect((await reserve({ ...term(3, 4), ...customer(2) })).ok()).toBeTruthy();
  });

  test('vlastní nezaplacený pokus neblokuje, cizí ano; souběh nepustí dva', async () => {
    expect((await reserve({ ...term(3, 4), ...customer(1) })).ok()).toBeTruthy();
    expect((await reserve({ ...term(3, 4), ...customer(1) })).ok()).toBeTruthy();
    expect((await reserve({ ...term(3, 4), ...customer(2) })).status()).toBe(409);
    const both = await Promise.all([reserve({ ...term(6, 7), ...customer(3) }), reserve({ ...term(6, 7), ...customer(4) })]);
    expect(both.map((x) => x.status()).sort()).toEqual([200, 409]);
  });

  test('mezi rezervacemi je 30 minut, kalendář i server se shodnou', async ({ request }) => {
    await reserve({ ...term(3, 4), ...customer(1) });
    expect((await reserve({ ...term(4, 5, '10:29'), ...customer(2) })).status()).toBe(409);
    expect((await (await request.get('/availability')).json())[0]).toMatchObject({ time: '09:30', endTime: '10:30' });
    expect((await reserve({ ...term(4, 5, '10:30'), ...customer(2) })).ok()).toBeTruthy();
  });

  test('prodloužení: starý PIN se smaže až po nastavení nového', async ({ request }) => {
    await login(request);
    await request.post('/reserve-range', { data: { ...term(3, 4), ...customer() } });
    const r = await last();
    await request.post(`/admin/reservations/${r._id}/create-extension`, { data: term(3, 5) });
    const ext = (await last()).pendingExtension;
    await ctl('/pay', { id: ext.gopayId });
    await ctl('/set', { lockFails: true });
    await request.get(`/payment-return?id=${ext.gopayId}`, { maxRedirects: 0 });
    expect(Object.keys((await state()).pins)).toEqual([String(r.keyboardPwdId)]);
    await ctl('/set', { lockFails: false });
    await ctl('/jobs');
    const s = await state();
    expect(Object.keys(s.pins)).toHaveLength(1);
    expect(s.pins[r.keyboardPwdId]).toBeUndefined();
    expect(await code(r.reservationCode)).toMatchObject({ endDate: dateFromToday(5), price: 470, pinPending: false });
    const admin = s.emails.map((e) => e.subject).filter((x) => /(NOVÁ|ZMĚNA) REZERVACE: /.test(x));
    expect(admin).toEqual([expect.stringMatching(/^NOVÁ/), expect.stringMatching(/^ZMĚNA/)]);
  });

  test('ukončení smaže PIN ze zámku a obnovení vydá nový', async ({ request }) => {
    await login(request);
    await request.post('/reserve-range', { data: { ...term(3, 4), ...customer() } });
    const r = await last();
    await ctl('/set', { lockFails: true });
    expect((await request.post(`/admin/reservations/${r._id}/archive`, { data: {} })).status()).toBe(502);
    await ctl('/set', { lockFails: false });
    expect((await request.post(`/admin/reservations/${r._id}/archive`, { data: { reason: 'konec' } })).ok()).toBeTruthy();
    expect(Object.keys((await state()).pins)).toHaveLength(0);
    expect(await (await request.get('/availability')).json()).toHaveLength(0);
    expect((await request.put(`/admin/reservations/${r._id}`, { data: { restore: true } })).ok()).toBeTruthy();
    expect(await code(r.reservationCode)).toMatchObject({ endDate: r.endDate, endTime: r.endTime, archived: false });
  });

  test('výzva k platbě z adminu drží termín 24 hodin', async ({ request }) => {
    await login(request);
    await request.post('/reserve-range', { data: { ...term(3, 4), ...customer(), requestPayment: true } });
    const r = await last();
    await ctl('/update', { code: r.reservationCode, set: { created: Date.now() - 3 * 3600e3 } });
    await ctl('/jobs');
    expect((await code(r.reservationCode)).paymentStatus).toBe('PENDING');
    expect((await reserve({ ...term(3, 4), ...customer(2) })).status()).toBe(409);
  });

  test('připomínka před koncem přijde jednou', async () => {
    const local = (ms) => {
      const d = new Date(ms).toLocaleString('sv-SE', { timeZone: 'Europe/Prague' });
      return [d.slice(0, 10), d.slice(11, 16)];
    };
    const [startDate, time] = local(Date.now() - 20 * 3600e3);
    const [endDate, endTime] = local(Date.now() + 40 * 60e3);
    await ctl('/insert', { startDate, time, endDate, endTime, ...customer(), reservationCode: 'REMIND', passcode: '123456', keyboardPwdId: 5, price: 235, paymentStatus: 'PAID' });
    await ctl('/jobs');
    await ctl('/jobs');
    expect((await state()).emails.map((e) => e.subject)).toEqual([expect.stringContaining('Blíží se vrácení')]);
  });

  test('server odmítne skript ve jméně a admin ho nespustí ani ze starých dat', async ({ page }) => {
    expect((await reserve({ ...term(3, 4), ...customer(), name: '<img src=x onerror=alert(1)>' })).status()).toBe(400);
    await ctl('/insert', { ...term(3, 4), ...customer(), name: '<img src=x onerror="window.hacked=1">', reservationCode: 'XSS001', price: 235, paymentStatus: 'CANCELED' });
    await page.goto('/admin');
    await page.fill('#admin-pass', ADMIN_PASSWORD);
    await page.click('#login-form button[type="submit"]');
    await expect(page.locator('#res-table tbody tr')).toHaveCount(1);
    await page.locator('#res-table tbody td').nth(2).click();
    await expect(page.locator('#selected-res-text')).toContainText('<img src=x');
    expect(await page.evaluate(() => window.hacked)).toBeUndefined();
    expect(await page.evaluate(() => localStorage.getItem('adminPass'))).toBeNull();
    await page.reload();
    await expect(page.locator('#admin-content')).toBeVisible();
  });

  test('admin bez přihlášení nepustí a hádání hesla se zablokuje', async ({ playwright, baseURL }) => {
    const anon = await playwright.request.newContext({ baseURL });
    expect((await anon.get('/admin/reservations')).status()).toBe(403);
    expect((await anon.get('/admin/reservations', { headers: { 'x-admin-password': ADMIN_PASSWORD } })).status()).toBe(403);
    expect((await anon.get('/admin/reservations', { headers: { cookie: `vozik_admin=${Date.now() + 1e6}.${'0'.repeat(64)}` } })).status()).toBe(403);
    const headers = { 'x-real-ip': '10.9.9.9' };
    for (let i = 0; i < 10; i++) await anon.post('/admin/login', { data: { password: 'x' }, headers });
    expect((await anon.post('/admin/login', { data: { password: ADMIN_PASSWORD }, headers })).status()).toBe(429);
    await anon.dispose();
  });

  test('Clarity se načte až po souhlasu, na stránce s PINem nikdy', async ({ page }) => {
    const calls = [];
    await page.route('**/*clarity.ms/**', (r) => { calls.push(r.request().url()); return r.abort(); });
    await page.goto('/');
    await expect(page.locator('#consent-bar')).toBeVisible();
    expect(calls).toHaveLength(0);
    await page.click('#consent-bar button:has-text("Povolit")');
    await expect.poll(() => calls.length).toBe(1);
    await page.goto('/check.html');
    expect(calls.length).toBeLessThanOrEqual(2);
    expect(await (await page.request.get('/check.html')).text()).not.toContain('consent.js');
  });
});
