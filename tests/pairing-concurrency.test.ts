import { test } from 'node:test';
import assert from 'node:assert/strict';
import { whatsappService } from '../src/whatsapp/connection.js';

/**
 * Substitui o método interno de inicialização por um stub controlável para medir
 * quantos sockets seriam criados sob chamadas concorrentes, sem tocar Baileys,
 * rede ou diretório de credenciais reais.
 */
function withStubbedStart<T>(fn: (calls: { count: number; release: () => void }) => Promise<T>): Promise<T> {
  const svc = whatsappService as any;
  const original = svc.startInternal;
  const originalSock = svc.sock;
  const originalStatus = svc.state.status;
  const state = { count: 0, release: () => {} };
  svc.sock = null;
  svc.state.status = 'disconnected';
  svc.startInternal = function () {
    state.count += 1;
    return new Promise<void>((resolve) => { state.release = resolve; });
  };
  return fn(state).finally(() => {
    svc.startInternal = original;
    svc.sock = originalSock;
    svc.state.status = originalStatus;
  });
}

test('concurrent restart() calls serialize into one running operation plus one queued restart', async () => {
  await withStubbedStart(async (calls) => {
    const first = whatsappService.restart(false);
    const second = whatsappService.restart(false);
    const third = whatsappService.restart(false);
    assert.equal(calls.count, 1, 'only one socket start while the first restart is in flight');

    calls.release();
    await new Promise((resolve) => setImmediate(resolve));
    // A fila do restart roda um único reinício adicional, não três.
    assert.equal(calls.count, 2, 'queued restarts collapse into exactly one additional restart');

    calls.release();
    await Promise.allSettled([first, second, third]);
    assert.equal(calls.count, 2);
  });
});

test('concurrent start() and restart() never create two sockets simultaneously', async () => {
  await withStubbedStart(async (calls) => {
    const restarting = whatsappService.restart(false);
    const started = whatsappService.start();
    assert.equal(calls.count, 1, 'start() joins the in-flight operation instead of starting a second socket');
    calls.release();
    await Promise.allSettled([restarting, started]);
  });
});

test('a forceClean request arriving during an in-flight restart is not silently dropped', async () => {
  const svc = whatsappService as any;
  const calls = { count: 0, release: (() => {}) as () => void, modes: [] as boolean[] };
  const original = svc.startInternal;
  const originalRestartInternal = svc.restartInternal;
  const originalState = svc.state;
  try {
    svc.restartInternal = function (forceClean: boolean) {
      calls.modes.push(forceClean);
      calls.count += 1;
      return new Promise<void>((resolve) => { calls.release = resolve; });
    };
    const first = whatsappService.restart(false);
    const second = whatsappService.restart(true);
    assert.deepEqual(calls.modes, [false], 'only the first restart has started');
    calls.release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls.modes, [false, true], 'queued restart preserves the forceClean intent');
    calls.release();
    await Promise.allSettled([first, second]);
  } finally {
    svc.startInternal = original;
    svc.restartInternal = originalRestartInternal;
    svc.state = originalState;
  }
});

test('canRequestPairingCode is false for registered sessions, disconnected state, and while a request is pending', () => {
  const svc = whatsappService as any;
  const old = { sock: svc.sock, state: svc.state, isUnregistered: svc.isUnregistered, pairingCodeRequested: svc.pairingCodeRequested };
  try {
    svc.sock = { requestPairingCode: async () => 'X' };
    svc.state = { status: 'connecting', qrCodeRaw: null, qrCodeDataUrl: 'qr', userJid: null, userName: null, pairingCode: null };
    svc.isUnregistered = true;
    svc.pairingCodeRequested = false;
    assert.equal(whatsappService.canRequestPairingCode(), true);

    svc.isUnregistered = false;
    assert.equal(whatsappService.canRequestPairingCode(), false, 'registered session must not offer a code');

    svc.isUnregistered = true;
    svc.state.status = 'disconnected';
    assert.equal(whatsappService.canRequestPairingCode(), false);

    svc.state.status = 'connected';
    assert.equal(whatsappService.canRequestPairingCode(), false);

    svc.state.status = 'connecting';
    svc.pairingCodeRequested = true;
    assert.equal(whatsappService.canRequestPairingCode(), false, 'no second code while one is pending');

    svc.pairingCodeRequested = false;
    svc.sock = null;
    assert.equal(whatsappService.canRequestPairingCode(), false);
  } finally {
    svc.sock = old.sock;
    svc.state = old.state;
    svc.isUnregistered = old.isUnregistered;
    svc.pairingCodeRequested = old.pairingCodeRequested;
  }
});
