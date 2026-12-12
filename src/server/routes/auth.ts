import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { whatsappService } from '../../whatsapp/connection.js';
import { config } from '../../config.js';

const pairingRequests = new Map<string, number>();
const pairingInFlight = new Set<string>();

function getDashboardPassword(req: { headers: Record<string, string | string[] | undefined> }): string {
  const passwordHeader = req.headers['x-dashboard-password'];
  if (typeof passwordHeader === 'string') return passwordHeader;
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Basic ')) {
    const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
    return decoded.slice(decoded.indexOf(':') + 1);
  }
  return '';
}

export const authRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/auth/status', async (req, reply) => {
    const providedPassword = getDashboardPassword(req);
    if (config.dashboardPassword && providedPassword !== config.dashboardPassword) return reply.code(401).send({ error: 'Acesso não autorizado.' });
    const state = whatsappService.state;
    const pairingCode = state.pairingCode && state.status === 'connecting' ? state.pairingCode : null;
    // Só anuncia disponibilidade quando o código ainda pode surtir efeito; a UI
    // usa esse flag para decidir se mostra o formulário em vez de adivinhar pelo status.
    const pairingAvailable = whatsappService.canRequestPairingCode() || Boolean(pairingCode);
    return {
      status: state.status,
      qrCodeDataUrl: state.qrCodeDataUrl,
      pairingCode,
      pairingAvailable,
      userJid: state.userJid,
      userName: state.userName
    };
  });

  fastify.get('/api/auth/required', async () => ({ required: Boolean(config.dashboardPassword) }));

  fastify.addHook('preHandler', async (req, reply) => {
    if (config.dashboardPassword) return;
    if (!['POST'].includes(req.method) || !['/api/auth/pairing-code', '/api/auth/reconnect'].includes(req.url.split('?')[0]!)) return;
    const origin = req.headers.origin;
    if (!origin) return;
    const host = req.headers.host;
    let originHost = '';
    try { originHost = new URL(origin).host; } catch { return reply.code(403).send({ error: 'Origem não autorizada.' }); }
    if (originHost !== host) return reply.code(403).send({ error: 'Origem não autorizada.' });
  });

  fastify.post('/api/auth/pairing-code', async (req, reply) => {
    if (config.dashboardPassword && getDashboardPassword(req) !== config.dashboardPassword) return reply.code(401).send({ error: 'Acesso não autorizado.' });
    const bodySchema = z.object({ phoneNumber: z.string().min(8).max(20) });
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Número de telefone inválido.' });
    const clientKey = req.ip;
    const now = Date.now();
    const previous = pairingRequests.get(clientKey);
    if (previous && now - previous >= 60_000) pairingRequests.delete(clientKey);
    for (const [ip, timestamp] of pairingRequests) if (now - timestamp > 60_000) pairingRequests.delete(ip);
    const lastRequest = pairingRequests.get(clientKey) ?? 0;
    if (now - lastRequest < 60_000) return reply.code(429).send({ error: 'Aguarde antes de tentar novamente.' });
    if (pairingInFlight.has(clientKey)) return reply.code(429).send({ error: 'Aguarde antes de tentar novamente.' });
    pairingInFlight.add(clientKey);
    try {
      await whatsappService.requestPairingCode(parsed.data.phoneNumber);
      pairingRequests.set(clientKey, now);
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const status = message.includes('inválido') ? 400 : message.includes('disponível') ? 409 : message.includes('solicitação') ? 429 : 502;
      return reply.code(status).send({ error: status === 400 || status === 409 || status === 429 ? message : 'Não foi possível solicitar o código de pareamento.' });
    } finally {
      pairingInFlight.delete(clientKey);
    }
  });

  fastify.post('/api/auth/reconnect', async (req, reply) => {
    if (config.dashboardPassword && getDashboardPassword(req) !== config.dashboardPassword) return reply.code(401).send({ error: 'Acesso não autorizado.' });
    if (!config.dashboardPassword) {
      const origin = req.headers.origin;
      if (origin) {
        let sameOrigin = false;
        try { sameOrigin = new URL(origin).host === req.headers.host; } catch {}
        if (!sameOrigin) return reply.code(403).send({ error: 'Origem não autorizada.' });
      }
    }
    const bodySchema = z.object({ forceClean: z.boolean().optional().default(false), refresh: z.boolean().optional().default(false) }).optional();

    const parsed = bodySchema.parse(req.body);
    const forceClean = parsed?.forceClean ?? false;
    const refresh = parsed?.refresh ?? false;

    console.log(`[WhatsApp] Requisição manual de reconexão recebida (forceClean: ${forceClean}, refresh: ${refresh})`);

    try {
      // `refresh` renova o QR de uma sessão não registrada sem descartar pareamento
      // existente; `forceClean` continua sendo a única via destrutiva explícita.
      if (refresh && !forceClean) {
        await whatsappService.refresh();
      } else {
        await whatsappService.restart(forceClean);
      }
      return { success: true, message: 'Reconexão iniciada.' };
    } catch (err) {
      console.error('[WhatsApp] Erro ao reiniciar serviço via /api/auth/reconnect:', err);
      return reply.code(502).send({ success: false, error: 'Não foi possível iniciar a reconexão.' });
    }

  });

  fastify.get('/auth', async (_req, reply) => reply.redirect('/'));
};

/* disabled legacy HTML which exposed QR and force-cleaned auth */
/*
    if (state.status === 'connected') {
      return reply.send(`
        <!DOCTYPE html>
        <html lang="pt-BR">
        <head>
          <meta charset="UTF-8">
          <title>WhatsApp Conectado</title>
          <script src="https://cdn.tailwindcss.com"></script>
        </head>
        <body class="bg-gray-900 text-white flex flex-col items-center justify-center min-h-screen p-4">
          <div class="bg-gray-800 p-8 rounded-2xl shadow-xl max-w-md w-full text-center border border-emerald-500/30">
            <div class="w-16 h-16 bg-emerald-500/20 text-emerald-400 rounded-full flex items-center justify-center mx-auto mb-4 text-3xl">
              ✓
            </div>
            <h1 class="text-2xl font-bold mb-2 text-emerald-400">WhatsApp Conectado!</h1>
            <p class="text-gray-300 text-sm mb-4">Sessão ativa como: <span class="font-semibold text-white">${state.userName || state.userJid}</span></p>
            <a href="/" class="inline-block bg-emerald-600 hover:bg-emerald-500 text-white font-medium px-6 py-2.5 rounded-lg transition">
              Abrir Dashboard de Mensagens
            </a>
          </div>
        </body>
        </html>
      `);
    }

    return reply.send(`
      <!DOCTYPE html>
      <html lang="pt-BR">
      <head>
        <meta charset="UTF-8">
        <title>Conectar WhatsApp — Escanear QR Code</title>
        <script src="https://cdn.tailwindcss.com"></script>
      </head>
      <body class="bg-gray-900 text-white flex flex-col items-center justify-center min-h-screen p-4">
        <div class="bg-gray-800 p-8 rounded-2xl shadow-xl max-w-md w-full text-center border border-gray-700">
          <h1 class="text-2xl font-bold mb-2">Conectar ao WhatsApp</h1>
          <p class="text-gray-400 text-sm mb-6">Abra o WhatsApp no seu celular > Aparelhos conectados > Conectar um aparelho.</p>

          <div id="qr-container" class="bg-white p-4 rounded-xl inline-block mx-auto mb-4">
            ${
              state.qrCodeDataUrl
                ? `<img src="${state.qrCodeDataUrl}" alt="QR Code WhatsApp" class="w-64 h-64 mx-auto" />`
                : `<div class="w-64 h-64 flex flex-col items-center justify-center text-gray-500 text-sm">
                     <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-emerald-500 mb-2"></div>
                     Aguardando geração do QR Code...
                   </div>`
            }
          </div>

          <div class="mt-2">
            <button id="btn-reconnect" onclick="triggerReconnect()" class="text-xs bg-gray-700 hover:bg-gray-600 text-gray-200 px-4 py-2 rounded-lg transition inline-flex items-center gap-1.5 cursor-pointer">
              <span>🔄 Gerar Novo QR Code</span>
            </button>
          </div>

          <p class="text-xs text-gray-500 mt-4">O QR Code atualiza automaticamente a cada 20 segundos.</p>
        </div>

        <script>
          async function triggerReconnect() {
            const btn = document.getElementById('btn-reconnect');
            if (btn) btn.innerText = 'Solicitando novo QR...';
            try {
              await fetch('/api/auth/reconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ forceClean: true }) });
            } catch (e) {}
            setTimeout(() => { if (btn) btn.innerText = '🔄 Gerar Novo QR Code'; }, 2000);
          }

          // Polling para recarregar se o status mudar
          setInterval(async () => {
            try {
              const res = await fetch('/api/auth/status');
              const data = await res.json();
              if (data.status === 'connected') {
                window.location.reload();
              } else if (data.qrCodeDataUrl) {
                const img = document.querySelector('#qr-container img');
                if (img) {
                  if (img.src !== data.qrCodeDataUrl) img.src = data.qrCodeDataUrl;
                } else {
                  document.querySelector('#qr-container').innerHTML = '<img src="' + data.qrCodeDataUrl + '" alt="QR Code" class="w-64 h-64 mx-auto" />';
                }
              }
            } catch (e) {}
          }, 2000);
        </script>
      </body>
      </html>
    `);
  });
*/
