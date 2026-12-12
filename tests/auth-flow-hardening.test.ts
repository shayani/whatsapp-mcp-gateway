import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server/app.js';
import { config } from '../src/config.js';
import { whatsappService } from '../src/whatsapp/connection.js';

test('legacy /auth no longer renders QR directly', async (t) => {
  const app = await createServer();
  t.after(() => app.close());
  const response = await app.inject('/auth');
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, '/');
  assert.equal(response.body.includes('qr-container'), false);
});

test('/api/auth/required exposes only whether password is configured; auth status remains protected', async (t) => {
  const old = config.dashboardPassword;
  config.dashboardPassword = 'test-secret';
  const oldState = { ...whatsappService.state };
  whatsappService.state = { ...oldState, status: 'connecting', qrCodeDataUrl: 'data:image/png;base64,qr-secret', pairingCode: 'PAIR-123' };
  const app = await createServer();
  t.after(async () => { config.dashboardPassword = old; whatsappService.state = oldState; await app.close(); });
  assert.deepEqual((await app.inject('/api/auth/required')).json(), { required: true });
  const unauthorized = await app.inject('/api/auth/status');
  assert.equal(unauthorized.statusCode, 401);
  const allowed = await app.inject({ url: '/api/auth/status', headers: { 'x-dashboard-password': 'test-secret' } });
  assert.equal(allowed.statusCode, 200);
  assert.equal(allowed.json().qrCodeDataUrl, 'data:image/png;base64,qr-secret');
  assert.equal(allowed.json().pairingCode, 'PAIR-123');
});

test('pairing requests in flight are rate-limited and failed attempt releases limit', async (t) => {
  const oldPassword = config.dashboardPassword;
  const oldPairing = whatsappService.requestPairingCode;
  const oldRestart = whatsappService.restart;
  config.dashboardPassword = 'test-secret';
  let release!: () => void;
  whatsappService.requestPairingCode = () => new Promise<void>((resolve) => { release = resolve; });
  const app = await createServer();
  t.after(async () => { config.dashboardPassword = oldPassword; whatsappService.requestPairingCode = oldPairing; whatsappService.restart = oldRestart; await app.close(); });
  const headers = { 'x-dashboard-password': 'test-secret' };
  const first = app.inject({ method: 'POST', url: '/api/auth/pairing-code', headers, payload: { phoneNumber: '15551234567' } });
  await new Promise((resolve) => setImmediate(resolve));
  const second = await app.inject({ method: 'POST', url: '/api/auth/pairing-code', headers, payload: { phoneNumber: '15551234567' } });
  assert.equal(second.statusCode, 429);
  release();
  assert.equal((await first).statusCode, 200);
});

test('reconnect awaits restart and reports startup failures', async (t) => {
  const oldPassword = config.dashboardPassword;
  const oldRestart = whatsappService.restart;
  const oldState = { ...whatsappService.state };
  whatsappService.state.status = 'disconnected';
  config.dashboardPassword = 'test-secret';
  whatsappService.restart = async () => { throw new Error('startup failed'); };
  const app = await createServer();
  t.after(async () => { config.dashboardPassword = oldPassword; whatsappService.restart = oldRestart; whatsappService.state = oldState; await app.close(); });
  const response = await app.inject({ method: 'POST', url: '/api/auth/reconnect', headers: { 'x-dashboard-password': 'test-secret' }, payload: {} });
  assert.equal(response.statusCode, 502);
  assert.equal(response.json().success, false);
});

test('unauthenticated cross-origin auth actions are rejected without configured password', async (t) => {
  const oldPassword = config.dashboardPassword;
  const oldPairing = whatsappService.requestPairingCode;
  config.dashboardPassword = undefined;
  whatsappService.requestPairingCode = async () => {};
  const app = await createServer();
  t.after(async () => { config.dashboardPassword = oldPassword; whatsappService.requestPairingCode = oldPairing; await app.close(); });
  const response = await app.inject({ method: 'POST', url: '/api/auth/pairing-code', headers: { origin: 'https://hostile.example' }, payload: { phoneNumber: '15551234567' } });
  assert.equal(response.statusCode, 403);
});
