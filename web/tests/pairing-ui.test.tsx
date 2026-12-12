import React from 'react';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '../src/i18n';
import { QrModal } from '../src/components/QrModal';
import { fetchAuthStatus, fetchSettings, setDashboardPassword, resetDashboardPasswordForTests } from '../src/api';
import type { AuthStatus } from '../src/api';

const baseStatus: AuthStatus = {
  status: 'connecting',
  qrCodeDataUrl: 'data:image/png;base64,qr-visible',
  pairingCode: null,
  pairingAvailable: true,
  userJid: null,
  userName: null
};

/**
 * Renderiza o modal de conexão em modo estático para inspeção do HTML.
 *
 * @param status Estado de autenticação exibido.
 * @param password Senha atual do dashboard.
 * @returns HTML resultante.
 */
function renderModal(status: AuthStatus, password = ''): string {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
  return renderToStaticMarkup(
    <I18nProvider>
      <QrModal
        isOpen
        authStatus={status}
        dashboardPassword={password}
        authError=""
        onPasswordChange={() => {}}
        onClose={() => {}}
      />
    </I18nProvider>
  );
}

test('QR stays visible when the session is not connected, even after auth was handled', () => {
  const html = renderModal(baseStatus);
  assert.match(html, /data:image\/png;base64,qr-visible/, 'QR image must render before pairing');
  assert.doesNotMatch(html, /Connected Successfully/);
});

test('pairing code form is offered only when pairingAvailable is true', () => {
  const available = renderModal({ ...baseStatus, pairingAvailable: true });
  assert.match(available, /Phone number with country code/);
  assert.match(available, /Get code/);

  const unavailable = renderModal({ ...baseStatus, pairingAvailable: false });
  assert.doesNotMatch(unavailable, /Get code/, 'no code form for a registered or reconnecting session');
  assert.match(unavailable, /data:image\/png;base64,qr-visible/, 'QR remains the fallback');

  const missing = renderModal({ ...baseStatus, pairingAvailable: undefined });
  assert.doesNotMatch(missing, /Get code/, 'absent flag must not be treated as available');
});

test('when a code was issued it is displayed instead of the form and is not duplicated', () => {
  const html = renderModal({ ...baseStatus, pairingCode: 'PAIR-ABCD' });
  assert.match(html, /PAIR-ABCD/);
  assert.doesNotMatch(html, /Get code/, 'form is replaced by the issued code');
});

test('connected state shows the account and hides both QR and code form', () => {
  const html = renderModal({ ...baseStatus, status: 'connected', userName: 'Gateway', qrCodeDataUrl: null, pairingAvailable: false });
  assert.match(html, /Connected Successfully/);
  assert.match(html, /Gateway/);
  assert.doesNotMatch(html, /Get code/);
  assert.doesNotMatch(html, /base64,qr-visible/);
});

test('authenticated API calls carry the dashboard password after it is registered', async () => {
  const originalFetch = globalThis.fetch;
  const seen: Array<Record<string, string>> = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push((init?.headers as Record<string, string>) || {});
    return new Response(JSON.stringify({ hasGroqKey: false, groqKeyMasked: null, readOnly: true, status: 'connecting', qrCodeDataUrl: null, pairingCode: null, userJid: null, userName: null }), { status: 200 });
  }) as typeof fetch;
  try {
    resetDashboardPasswordForTests();
    setDashboardPassword('dash-pass');
    await fetchAuthStatus();
    await fetchSettings();
    assert.equal(seen[0]['x-dashboard-password'], 'dash-pass', 'status poll must authenticate');
    assert.equal(seen[1]['x-dashboard-password'], 'dash-pass', 'settings must authenticate too');

    setDashboardPassword(undefined);
    await fetchAuthStatus();
    assert.equal(seen[2]['x-dashboard-password'], undefined, 'no header when no password is configured');
  } finally {
    resetDashboardPasswordForTests();
    globalThis.fetch = originalFetch;
  }
});

test('an authentication failure surfaces instead of silently blanking the dashboard', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{"error":"no"}', { status: 401 })) as typeof fetch;
  try {
    setDashboardPassword('wrong');
    await assert.rejects(fetchAuthStatus(), /Acesso não autorizado/);
  } finally {
    resetDashboardPasswordForTests();
    globalThis.fetch = originalFetch;
  }
});
