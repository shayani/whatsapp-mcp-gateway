import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server/app.js';
import { config } from '../src/config.js';
import { whatsappService } from '../src/whatsapp/connection.js';

const originalPassword = config.dashboardPassword;
const originalState = { ...whatsappService.state };
const originalRequest = whatsappService.requestPairingCode;
const originalRestart = whatsappService.restart;

test('pairing route authenticates before calling WhatsApp; only emits generic failure and preserves QR', async (t) => {
  config.dashboardPassword = 'unit-secret';
  whatsappService.state = { status: 'connecting', qrCodeRaw: null, qrCodeDataUrl: 'data:image/png;base64,qr-test', userJid: null, userName: null, pairingCode: null };
  let calls = 0;
  whatsappService.requestPairingCode = async () => { calls++; throw new Error('upstream includes secret'); };
  const app = await createServer();
  t.after(async () => { await app.close(); config.dashboardPassword = originalPassword; whatsappService.state = originalState; whatsappService.requestPairingCode = originalRequest; });

  const unauthorized = await app.inject({ method: 'POST', url: '/api/auth/pairing-code', payload: { phoneNumber: '15551234567' } });
  assert.equal(unauthorized.statusCode, 401);
  assert.equal(calls, 0);
  assert.equal(unauthorized.body.includes('secret'), false);

  const invalid = await app.inject({ method: 'POST', url: '/api/auth/pairing-code', headers: { 'x-dashboard-password': 'unit-secret' }, payload: { phoneNumber: 'bad' } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(calls, 0);

  const failed = await app.inject({ method: 'POST', url: '/api/auth/pairing-code', headers: { 'x-dashboard-password': 'unit-secret' }, payload: { phoneNumber: '15551234567' } });
  assert.equal(failed.statusCode, 502);
  assert.equal(failed.body.includes('upstream includes secret'), false);
  assert.equal(calls, 1);
  assert.equal(whatsappService.state.qrCodeDataUrl, 'data:image/png;base64,qr-test');
});

test('status with password is authenticated and does not leak QR or pairing code; no-password status keeps QR compatibility', async (t) => {
  whatsappService.state = { status: 'connecting', qrCodeRaw: null, qrCodeDataUrl: 'data:image/png;base64,qr-private', userJid: null, userName: null, pairingCode: 'PAIR-CODE' };
  config.dashboardPassword = 'unit-secret';
  const app = await createServer();
  t.after(async () => { await app.close(); config.dashboardPassword = originalPassword; whatsappService.state = originalState; });
  assert.equal((await app.inject('/api/auth/status')).statusCode, 401);
  const auth = await app.inject({ url: '/api/auth/status', headers: { 'x-dashboard-password': 'unit-secret' } });
  assert.equal(auth.statusCode, 200);
  assert.equal(JSON.parse(auth.body).qrCodeDataUrl, 'data:image/png;base64,qr-private');
  assert.equal(JSON.parse(auth.body).pairingCode, 'PAIR-CODE');
  config.dashboardPassword = undefined;
  const open = await app.inject('/api/auth/status');
  assert.equal(JSON.parse(open.body).qrCodeDataUrl, 'data:image/png;base64,qr-private');
});

test('reconnect defaults to non-destructive and remains authenticated when password configured', async (t) => {
  config.dashboardPassword = 'unit-secret';
  let restartArgs: boolean[] = [];
  whatsappService.restart = async (forceClean = false) => { restartArgs.push(forceClean); };
  const app = await createServer();
  t.after(async () => { await app.close(); config.dashboardPassword = originalPassword; whatsappService.restart = originalRestart; });
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/reconnect' })).statusCode, 401);
  const result = await app.inject({ method: 'POST', url: '/api/auth/reconnect', headers: { 'x-dashboard-password': 'unit-secret' }, payload: {} });
  assert.equal(result.statusCode, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(restartArgs, [false]);
});
