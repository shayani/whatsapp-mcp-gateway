import test from 'node:test';
import assert from 'node:assert/strict';
import { whatsappService } from '../src/whatsapp/connection.js';

test('requestPairingCode validates and normalizes a valid number; supports only unregistered connecting sessions', async () => {
  const svc = whatsappService as any;
  const old = { sock: svc.sock, state: svc.state, isUnregistered: svc.isUnregistered, pairingCodeRequested: svc.pairingCodeRequested };
  const requests: string[] = [];
  try {
    svc.sock = { requestPairingCode: async (number: string) => { requests.push(number); return 'PAIR-123'; } };
    svc.state = { status: 'connecting', qrCodeRaw: 'raw-qr', qrCodeDataUrl: 'qr-data', pairingCode: null };
    svc.isUnregistered = true;
    svc.pairingCodeRequested = false;
    await whatsappService.requestPairingCode('+1 (555) 123-4567');
    assert.deepEqual(requests, ['15551234567']);
    assert.equal(svc.state.pairingCode, 'PAIR-123');
    assert.equal(svc.state.qrCodeDataUrl, 'qr-data');
  } finally {
    svc.sock = old.sock; svc.state = old.state; svc.isUnregistered = old.isUnregistered; svc.pairingCodeRequested = old.pairingCodeRequested;
  }
});

test('requestPairingCode rejects invalid numbers, registered/disconnected states, and releases guard on socket errors', async () => {
  const svc = whatsappService as any;
  const old = { sock: svc.sock, state: svc.state, isUnregistered: svc.isUnregistered, pairingCodeRequested: svc.pairingCodeRequested };
  try {
    svc.sock = { requestPairingCode: async () => 'PAIR' };
    svc.state = { status: 'connecting', qrCodeRaw: 'raw', qrCodeDataUrl: 'qr-data', pairingCode: null };
    svc.isUnregistered = true;
    svc.pairingCodeRequested = false;
    await assert.rejects(whatsappService.requestPairingCode('12345'), /inválido/);
    svc.state.status = 'disconnected';
    await assert.rejects(whatsappService.requestPairingCode('15551234567'), /disponível/);
    svc.state.status = 'connecting'; svc.isUnregistered = false;
    await assert.rejects(whatsappService.requestPairingCode('15551234567'), /disponível/);
    svc.isUnregistered = true;
    svc.sock = { requestPairingCode: async () => { throw new Error('socket failure'); } };
    await assert.rejects(whatsappService.requestPairingCode('15551234567'), /Não foi possível/);
    assert.equal(svc.pairingCodeRequested, false);
    assert.equal(svc.state.pairingCode, null);
    assert.equal(svc.state.qrCodeDataUrl, 'qr-data');
  } finally {
    svc.sock = old.sock; svc.state = old.state; svc.isUnregistered = old.isUnregistered; svc.pairingCodeRequested = old.pairingCodeRequested;
  }
});

test('requestPairingCode serializes overlapping requests and expires the returned code after one minute', async () => {
  const svc = whatsappService as any;
  const old = { sock: svc.sock, state: svc.state, isUnregistered: svc.isUnregistered, pairingCodeRequested: svc.pairingCodeRequested, expires: svc.pairingCodeExpiresAt };
  let finish!: (code: string) => void;
  try {
    svc.sock = { requestPairingCode: () => new Promise<string>((resolve) => { finish = resolve; }) };
    svc.state = { status: 'connecting', qrCodeRaw: null, qrCodeDataUrl: 'qr-data', pairingCode: null };
    svc.isUnregistered = true; svc.pairingCodeRequested = false;
    const pending = whatsappService.requestPairingCode('15551234567');
    await assert.rejects(whatsappService.requestPairingCode('15551234567'), /solicitação/);
    finish('PAIR-EXPIRING');
    await pending;
    assert.equal(svc.state.pairingCode, 'PAIR-EXPIRING');
    await new Promise((resolve) => setTimeout(resolve, 60_100));
    assert.equal(svc.state.pairingCode, null);
    assert.equal(svc.pairingCodeRequested, false);
    assert.equal(svc.state.qrCodeDataUrl, 'qr-data');
  } finally {
    svc.sock = old.sock; svc.state = old.state; svc.isUnregistered = old.isUnregistered; svc.pairingCodeRequested = old.pairingCodeRequested; svc.pairingCodeExpiresAt = old.expires;
  }
});

test('timed-out pairing request ignores late result and blocks a second underlying request', async () => {
  const svc = whatsappService as any;
  const old = { sock: svc.sock, state: svc.state, isUnregistered: svc.isUnregistered, pairingCodeRequested: svc.pairingCodeRequested, generation: svc.generation };
  let resolveCall!: (code: string) => void;
  let calls = 0;
  try {
    svc.sock = { requestPairingCode: () => { calls++; return new Promise<string>((resolve) => { resolveCall = resolve; }); } };
    svc.state = { status: 'connecting', qrCodeRaw: null, qrCodeDataUrl: 'qr-preserved', pairingCode: null };
    svc.isUnregistered = true; svc.pairingCodeRequested = false;
    const attempt = whatsappService.requestPairingCode('15551234567');
    const settled = assert.rejects(attempt, /Não foi possível/);
    await new Promise((resolve) => setTimeout(resolve, 15_050));
    await settled;
    assert.equal(calls, 1);
    resolveCall('LATE-CODE');
    await assert.rejects(whatsappService.requestPairingCode('15551234567'), /Não foi possível/);
    assert.equal(svc.state.pairingCode, null);
    assert.equal(svc.state.qrCodeDataUrl, 'qr-preserved');
  } finally {
    svc.sock = old.sock; svc.state = old.state; svc.isUnregistered = old.isUnregistered; svc.pairingCodeRequested = old.pairingCodeRequested; svc.generation = old.generation;
  }
});
