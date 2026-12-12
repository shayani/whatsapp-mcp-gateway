import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../src/config.js';
import { whatsappService } from '../src/whatsapp/connection.js';

/**
 * Cria um diretório de credenciais temporário com um `creds.json` mínimo.
 *
 * @param registered Define se a sessão salva deve parecer pareada.
 * @returns Caminho absoluto do diretório criado.
 */
function makeAuthDir(registered: boolean): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wag-auth-'));
  fs.writeFileSync(
    path.join(dir, 'creds.json'),
    JSON.stringify({ registered, me: registered ? { id: '5511999999999:1@s.whatsapp.net' } : undefined })
  );
  return dir;
}

test('refresh() preserves credentials of a registered session and never wipes it', async () => {
  const authDir = makeAuthDir(true);
  const oldAuthDir = config.authDir;
  const svc = whatsappService as any;
  const originalStart = svc.startInternal;
  const originalSock = svc.sock;
  try {
    config.authDir = authDir;
    const filesBefore = fs.readdirSync(authDir).sort();
    svc.sock = null;
    svc.state.status = 'disconnected';
    svc.startInternal = async () => {}; // não abre socket real

    // Espelha o que restartInternal faz antes de delegar ao Baileys.
    await svc.clearAuthIfUnregistered();

    assert.deepEqual(fs.readdirSync(authDir).sort(), filesBefore, 'registered credentials must remain on disk');
    const creds = JSON.parse(fs.readFileSync(path.join(authDir, 'creds.json'), 'utf8'));
    assert.equal(creds.registered, true);
  } finally {
    config.authDir = oldAuthDir;
    svc.startInternal = originalStart;
    svc.sock = originalSock;
    fs.rmSync(authDir, { recursive: true, force: true });
  }
});

test('refresh() clears an unregistered (never-paired) session so a new QR can be issued', async () => {
  const authDir = makeAuthDir(false);
  const oldAuthDir = config.authDir;
  const svc = whatsappService as any;
  try {
    config.authDir = authDir;
    assert.deepEqual(fs.readdirSync(authDir), ['creds.json']);
    await svc.clearAuthIfUnregistered();
    assert.deepEqual(fs.readdirSync(authDir), [], 'unregistered session files are removed');
  } finally {
    config.authDir = oldAuthDir;
    fs.rmSync(authDir, { recursive: true, force: true });
  }
});

test('refresh() keeps credentials when they cannot be read (fails safe, never destructive)', async () => {
  const authDir = makeAuthDir(false);
  const oldAuthDir = config.authDir;
  const svc = whatsappService as any;
  try {
    config.authDir = authDir;
    // Conteúdo corrompido: não é possível provar que a sessão está livre para descarte.
    fs.writeFileSync(path.join(authDir, 'creds.json'), '{not-json');
    await svc.clearAuthIfUnregistered();
    assert.deepEqual(fs.readdirSync(authDir), ['creds.json'], 'unreadable credentials are preserved');
  } finally {
    config.authDir = oldAuthDir;
    fs.rmSync(authDir, { recursive: true, force: true });
  }
});
