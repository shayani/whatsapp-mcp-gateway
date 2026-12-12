import { test } from 'node:test';
import assert from 'node:assert/strict';
import { whatsappService } from '../src/whatsapp/connection.js';

/**
 * Executa um bloco com socket/estado controlados e restaura tudo ao final.
 *
 * @param sock Sockets falsos usados no lugar do Baileys.
 * @param fn Corpo do teste.
 */
async function withFakeSocket(sock: Record<string, unknown>, fn: (svc: any) => Promise<void>): Promise<void> {
  const svc = whatsappService as any;
  const old = {
    sock: svc.sock,
    state: svc.state,
    isUnregistered: svc.isUnregistered,
    pairingCodeRequested: svc.pairingCodeRequested,
    pairingCodeExpiresAt: svc.pairingCodeExpiresAt,
    generation: svc.generation
  };
  svc.sock = sock;
  svc.state = { status: 'connecting', qrCodeRaw: null, qrCodeDataUrl: 'qr', userJid: null, userName: null, pairingCode: null };
  svc.isUnregistered = true;
  svc.pairingCodeRequested = false;
  try {
    await fn(svc);
  } finally {
    svc.sock = old.sock;
    svc.state = old.state;
    svc.isUnregistered = old.isUnregistered;
    svc.pairingCodeRequested = old.pairingCodeRequested;
    svc.pairingCodeExpiresAt = old.pairingCodeExpiresAt;
    svc.generation = old.generation;
  }
}

test('a successful pairing request clears its 15s guard timer instead of leaving it pending', async () => {
  // Observa quantos timers de 15s ainda ficam referenciados após o sucesso.
  const created: NodeJS.Timeout[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const cleared = new Set<unknown>();
  (globalThis as any).setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    const timer = realSetTimeout(fn, ms, ...args);
    if (ms === 15_000) created.push(timer);
    return timer;
  }) as typeof setTimeout;
  (globalThis as any).clearTimeout = ((timer: any) => {
    cleared.add(timer);
    return realClearTimeout(timer);
  }) as typeof clearTimeout;

  try {
    await withFakeSocket({ requestPairingCode: async () => 'PAIR-OK' }, async (svc) => {
      await whatsappService.requestPairingCode('15551234567');
      assert.equal(svc.state.pairingCode, 'PAIR-OK');
    });
    assert.equal(created.length, 1, 'exactly one guard timer per request');
    assert.ok(cleared.has(created[0]), 'the 15s guard timer must be cleared on the success path');
  } finally {
    (globalThis as any).setTimeout = realSetTimeout;
    (globalThis as any).clearTimeout = realClearTimeout;
    for (const timer of created) realClearTimeout(timer);
  }
});

test('a socket rejection arriving after the timeout is handled and never produces an unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let rejectSocket!: (err: Error) => void;
    await withFakeSocket(
      { requestPairingCode: () => new Promise<string>((_resolve, reject) => { rejectSocket = reject; }) },
      async (svc) => {
        const pending = whatsappService.requestPairingCode('15551234567');
        // O socket falha imediatamente e o guard é liberado para nova tentativa.
        rejectSocket(new Error('late socket failure'));
        await assert.rejects(pending, /Não foi possível/);
        assert.equal(svc.pairingCodeRequested, false, 'guard released so the user can retry');
        assert.equal(svc.state.pairingCode, null);
        assert.equal(svc.state.qrCodeDataUrl, 'qr', 'QR is preserved for a retry');
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(unhandled, [], 'no unhandled rejection leaked from the pairing promise');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('a socket swap during the request discards the code instead of exposing it', async () => {
  await withFakeSocket({ requestPairingCode: async () => 'STALE-CODE' }, async (svc) => {
    const pending = whatsappService.requestPairingCode('15551234567');
    // Simula reconexão (nova geração de socket) enquanto o pedido estava em voo.
    svc.generation += 1;
    await assert.rejects(pending, /Não foi possível/);
    assert.equal(svc.state.pairingCode, null, 'code from a stale socket must not be surfaced');
    assert.equal(svc.pairingCodeRequested, false);
  });
});
