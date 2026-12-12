import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server/app.js';
import { config } from '../src/config.js';
import { whatsappService } from '../src/whatsapp/connection.js';

const PASSWORD = 'route-secret';

/**
 * Executa um bloco com estado de serviço e senha controlados e restaura tudo ao final.
 *
 * @param overrides Campos de estado/`service` aplicados antes do teste.
 * @param fn Corpo do teste.
 */
async function withServiceState(
  overrides: { state?: Partial<typeof whatsappService.state>; sock?: unknown; isUnregistered?: boolean },
  fn: (app: Awaited<ReturnType<typeof createServer>>) => Promise<void>
): Promise<void> {
  const svc = whatsappService as any;
  const old = {
    password: config.dashboardPassword,
    state: { ...whatsappService.state },
    sock: svc.sock,
    isUnregistered: svc.isUnregistered,
    pairingCodeRequested: svc.pairingCodeRequested
  };
  config.dashboardPassword = PASSWORD;
  whatsappService.state = {
    status: 'connecting',
    qrCodeRaw: null,
    qrCodeDataUrl: 'data:image/png;base64,qr',
    userJid: null,
    userName: null,
    pairingCode: null,
    ...overrides.state
  };
  svc.sock = overrides.sock ?? { requestPairingCode: async () => 'CODE' };
  svc.isUnregistered = overrides.isUnregistered ?? true;
  svc.pairingCodeRequested = false;
  const app = await createServer();
  try {
    await fn(app);
  } finally {
    await app.close();
    config.dashboardPassword = old.password;
    whatsappService.state = old.state;
    svc.sock = old.sock;
    svc.isUnregistered = old.isUnregistered;
    svc.pairingCodeRequested = old.pairingCodeRequested;
  }
}

const auth = { 'x-dashboard-password': PASSWORD };

test('status advertises pairingAvailable only for a fresh unregistered session', async () => {
  await withServiceState({ isUnregistered: true }, async (app) => {
    const res = await app.inject({ url: '/api/auth/status', headers: auth });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().pairingAvailable, true);
  });

  await withServiceState({ isUnregistered: false }, async (app) => {
    const res = await app.inject({ url: '/api/auth/status', headers: auth });
    assert.equal(res.json().pairingAvailable, false, 'already-registered session must not offer a code');
  });

  await withServiceState({ state: { pairingCode: 'PAIR-XYZ' }, isUnregistered: false }, async (app) => {
    const res = await app.inject({ url: '/api/auth/status', headers: auth });
    assert.equal(res.json().pairingAvailable, true, 'an issued code stays visible while it is valid');
    assert.equal(res.json().pairingCode, 'PAIR-XYZ');
  });

  await withServiceState({ state: { pairingCode: 'PAIR-XYZ', status: 'connected' } }, async (app) => {
    const res = await app.inject({ url: '/api/auth/status', headers: auth });
    assert.equal(res.json().pairingCode, null, 'code is never exposed once connected');
  });
});

test('pairing route rejects a registered session without calling the socket, and never leaks the code on error', async () => {
  let calls = 0;
  await withServiceState({ isUnregistered: false, sock: { requestPairingCode: async () => { calls++; return 'LEAK'; } } }, async (app) => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/pairing-code', headers: auth, payload: { phoneNumber: '15551234567' } });
    assert.equal(res.statusCode, 409);
    assert.equal(calls, 0);
    assert.equal(res.body.includes('LEAK'), false);
  });
});

test('pairing route accepts a formatted phone number and forwards the normalized value', async () => {
  const seen: string[] = [];
  await withServiceState({ sock: { requestPairingCode: async (n: string) => { seen.push(n); return 'CODE'; } } }, async (app) => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/pairing-code', headers: auth, payload: { phoneNumber: '0055 81 99999-9999' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(seen, ['5581999999999'], 'the 00 trunk prefix must be stripped before reaching Baileys');
  });
});

test('reconnect with refresh=true goes through the non-destructive path; forceClean stays destructive', async () => {
  const calls: string[] = [];
  const svc = whatsappService as any;
  const originalRefresh = svc.refresh;
  const originalRestart = svc.restart;
  try {
    svc.refresh = async () => { calls.push('refresh'); };
    svc.restart = async (force: boolean) => { calls.push(`restart:${force}`); };
    await withServiceState({}, async (app) => {
      assert.equal((await app.inject({ method: 'POST', url: '/api/auth/reconnect', headers: auth, payload: { refresh: true } })).statusCode, 200);
      assert.equal((await app.inject({ method: 'POST', url: '/api/auth/reconnect', headers: auth, payload: {} })).statusCode, 200);
      assert.equal((await app.inject({ method: 'POST', url: '/api/auth/reconnect', headers: auth, payload: { forceClean: true } })).statusCode, 200);
    });
    assert.deepEqual(calls, ['refresh', 'restart:false', 'restart:true']);
  } finally {
    svc.refresh = originalRefresh;
    svc.restart = originalRestart;
  }
});

test('status requires the dashboard password when one is configured', async () => {
  await withServiceState({}, async (app) => {
    assert.equal((await app.inject('/api/auth/status')).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/auth/status', headers: { 'x-dashboard-password': 'wrong' } })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/auth/status', headers: auth })).statusCode, 200);
  });
});
