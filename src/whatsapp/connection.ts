import fs from 'node:fs';
import path from 'node:path';
import {
  makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  extractMessageContent,
  jidNormalizedUser,
  Browsers,
  BufferJSON,
  type WAMessage,
  type WASocket,
  type ConnectionState
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcodeTerminal from 'qrcode-terminal';
import QRCode from 'qrcode';
import { config, loadYamlConfig } from '../config.js';
import { upsertContact, getContact, linkJids, isSendAllowedForContact } from '../db/contacts.js';
import { insertMessage } from '../db/messages.js';
import { getDatabase } from '../db/index.js';
import { messageFilter } from './filter.js';
import { handleMediaDownload } from './media.js';
import { useAtomicMultiFileAuthState } from './authState.js';
import { normalizePairingPhone } from './phone.js';
import { RecentSentMessageCache, resolveBaileysMessage } from './messageStore.js';

export const RECONNECT_BASE_DELAY_MS = 3000;
export const RECONNECT_MAX_DELAY_MS = 120_000;
export const RECONNECT_STABILITY_MS = 30_000;
export const MAX_CONSECUTIVE_515_ATTEMPTS = 5;

export function getMaxReconnectAttempts(): number {
  const parsed = Number(process.env.WHATSAPP_MAX_RECONNECT_ATTEMPTS);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 20;
}

export function computeReconnectDelay(
  attempt: number,
  options: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    jitterRatio?: number;
    randomValue?: number;
  } = {}
): number {
  const baseDelayMs = options.baseDelayMs ?? RECONNECT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? RECONNECT_MAX_DELAY_MS;
  const jitterRatio = options.jitterRatio ?? 0.2;
  const randomValue = options.randomValue ?? Math.random();

  const exponent = Math.max(0, attempt - 1);
  const capped = Math.min(baseDelayMs * Math.pow(2, exponent), maxDelayMs);
  const jitterFactor = 1 + (randomValue * 2 - 1) * jitterRatio;
  return Math.max(500, Math.round(capped * jitterFactor));
}

export interface WhatsAppServiceState {
  status: 'disconnected' | 'connecting' | 'connected';
  qrCodeRaw: string | null;
  qrCodeDataUrl: string | null;
  userJid: string | null;
  userName: string | null;
  pairingCode: string | null;
}

class WhatsAppService {
  public sock: WASocket | null = null;
  public state: WhatsAppServiceState = {
    status: 'disconnected',
    qrCodeRaw: null,
    qrCodeDataUrl: null,
    userJid: null,
    userName: null,
    pairingCode: null
  };

  public isStarting = false;
  public reconnectAttempts = 0;
  private consecutive515Count = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stabilityTimer: NodeJS.Timeout | null = null;
  private recentSentMessages = new RecentSentMessageCache();
  private pairingCodeRequested = false;
  private pairingCodeExpiresAt: number | null = null;
  private operation: Promise<void> | null = null;
  private restartQueued: Promise<void> | null = null;
  private generation = 0;
  private isUnregistered = false;
  private refreshOnRestart = false;
  private forceCleanPending = false;

  /**
   * Indica se o pareamento por código pode ser oferecido agora.
   *
   * Só é verdadeiro em sessão sem credenciais registradas e com socket ativo em
   * estado `connecting`. Isso evita oferecer código a um aparelho já pareado ou
   * durante uma reconexão (ex.: 515), quando o código não tem efeito.
   *
   * @returns `true` quando o pareamento por código é aplicável.
   */
  public canRequestPairingCode(): boolean {
    return Boolean(this.sock) && this.state.status === 'connecting' && this.isUnregistered && !this.pairingCodeRequested;
  }

  public async requestPairingCode(phoneNumber: string): Promise<void> {
    const normalized = normalizePairingPhone(phoneNumber);
    if (this.pairingCodeRequested) throw new Error('Já existe uma solicitação de código em andamento.');
    const generation = this.generation;
    const socket = this.sock;
    if (!socket || this.state.status !== 'connecting' || !this.isUnregistered) {
      throw new Error('Pareamento por código disponível apenas durante uma nova sessão não registrada.');
    }
    this.pairingCodeRequested = true;
    let timeout: NodeJS.Timeout | undefined;
    try {
      const request = socket.requestPairingCode(normalized);
      const code = await new Promise<string>((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Pairing request timed out')), 15_000);
        // Anexa handler à promise original mesmo após o timeout, para não deixar
        // rejeição não tratada se o socket falhar depois do vencimento do timer.
        request.then(resolve, reject);
      });
      if (generation !== this.generation || socket !== this.sock) throw new Error('Socket changed during pairing request');
      this.state.pairingCode = code;
      this.pairingCodeExpiresAt = Date.now() + 60_000;
      const expectedCode = this.state.pairingCode;
      const codeGeneration = generation;
      const timer = setTimeout(() => {
        if (this.generation === codeGeneration && this.state.pairingCode === expectedCode && Date.now() >= (this.pairingCodeExpiresAt ?? 0)) {
          this.state.pairingCode = null;
          this.pairingCodeExpiresAt = null;
          this.pairingCodeRequested = false;
        }
      }, 60_000);
      timer.unref();
    } catch {
      this.pairingCodeRequested = false;
      if (generation === this.generation) {
        this.state.pairingCode = null;
        this.pairingCodeExpiresAt = null;
      }
      throw new Error('Não foi possível solicitar o código de pareamento.');
    } finally {
      // Libera o timer do timeout em ambos os caminhos (sucesso e falha): sem isso
      // cada pedido bem-sucedido mantinha um timer de 15s vivo.
      if (timeout) clearTimeout(timeout);
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearStabilityTimer(): void {
    if (this.stabilityTimer) {
      clearTimeout(this.stabilityTimer);
      this.stabilityTimer = null;
    }
  }

  private cleanupSocket(): void {
    this.clearStabilityTimer();
    const sock = this.sock;
    this.generation += 1;
    this.sock = null;
    if (!sock) return;

    try {
      const ev = sock.ev as any;
      if (typeof ev?.removeAllListeners === 'function') {
        for (const eventName of [
          'connection.update',
          'creds.update',
          'contacts.upsert',
          'contacts.update',
          'messaging-history.set',
          'chats.upsert',
          'lid-mapping.update',
          'messages.upsert',
          'messages.update'
        ]) {
          ev.removeAllListeners(eventName);
        }
      }
      if (typeof sock.end === 'function') {
        sock.end(undefined);
      }
    } catch (e) {
      console.warn('[WhatsApp] Erro ao encerrar socket anterior:', e);
    }
  }

  private scheduleReconnect(delayMs: number, reason: string): void {
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.start().catch((err) => {
        console.error(`[WhatsApp] Falha ao reconectar (${reason}):`, err);
      });
    }, delayMs);
    this.reconnectTimer.unref();
  }

  public stop(): void {
    this.generation += 1;
    this.clearReconnectTimer();
    this.cleanupSocket();
    this.isStarting = false;
    this.state.status = 'disconnected';
  }

  public cleanAuthDir(): void {
    try {
      if (fs.existsSync(config.authDir)) {
        const files = fs.readdirSync(config.authDir);
        for (const file of files) {
          fs.rmSync(path.join(config.authDir, file), { recursive: true, force: true });
        }
        console.log('[WhatsApp] Credenciais antigas de autenticação removidas com sucesso.');
      }
    } catch (err) {
      console.error('[WhatsApp] Erro ao limpar diretório de autenticação:', err);
    }
  }

  public refresh(): Promise<void> {
    this.refreshOnRestart = true;
    return this.restart(false);
  }

  /**
   * Reinicia o socket, preservando credenciais registradas.
   *
   * Chamadas concorrentes são serializadas: a segunda espera a primeira terminar
   * e dispara um único reinício adicional, nunca dois sockets simultâneos.
   *
   * @param forceCleanAuth Quando `true`, apaga credenciais incondicionalmente.
   */
  public async restart(forceCleanAuth = false): Promise<void> {
    if (this.operation) {
      if (forceCleanAuth) this.forceCleanPending = true;
      if (!this.restartQueued) {
        const current = this.operation;
        this.restartQueued = current
          .catch(() => {})
          .then(() => this.restart(this.forceCleanPending))
          .finally(() => { this.restartQueued = null; });
      }
      return this.restartQueued;
    }
    this.forceCleanPending = false;
    const operation = this.restartInternal(forceCleanAuth);
    this.operation = operation;
    try { await operation; } finally { if (this.operation === operation) this.operation = null; }
  }

  private async restartInternal(forceCleanAuth: boolean): Promise<void> {
    const refreshAuth = !forceCleanAuth && this.refreshOnRestart;
    this.refreshOnRestart = false;
    this.generation += 1;
    this.clearReconnectTimer();
    this.cleanupSocket();

    this.isStarting = false;
    this.reconnectAttempts = 0;
    this.consecutive515Count = 0;
    this.state.status = 'disconnected';
    this.state.qrCodeRaw = null;
    this.state.qrCodeDataUrl = null;
    this.state.pairingCode = null;
    this.pairingCodeExpiresAt = null;
    this.pairingCodeRequested = false;

    if (forceCleanAuth) {
      this.cleanAuthDir();
      this.recentSentMessages.clear();
      this.state.userJid = null;
      this.state.userName = null;
    } else if (refreshAuth) {
      // Reconexão comum preserva credenciais; "gerar novo QR" só descarta a sessão
      // ainda não registrada, nunca uma sessão pareada.
      await this.clearAuthIfUnregistered();
      this.state.userJid = null;
      this.state.userName = null;
    }

    await this.start();
  }

  /**
   * Apaga o diretório de credenciais somente quando é possível PROVAR que a sessão
   * salva não está registrada.
   *
   * `useAtomicMultiFileAuthState` devolve credenciais novas quando o arquivo está
   * corrompido, o que faria a sessão parecer "nunca pareada" e seria destrutivo.
   * Por isso a leitura aqui é direta e qualquer incerteza preserva a sessão.
   */
  private async clearAuthIfUnregistered(): Promise<void> {
    const credsPath = path.join(config.authDir, 'creds.json');
    let raw: string;
    try {
      raw = await fs.promises.readFile(credsPath, 'utf8');
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        // Sem credenciais não há sessão a proteger.
        this.cleanAuthDir();
        return;
      }
      console.warn('[WhatsApp] Não foi possível ler credenciais; mantendo sessão existente:', err);
      return;
    }

    let registered: unknown;
    try {
      registered = JSON.parse(raw, BufferJSON.reviver)?.registered;
    } catch {
      console.warn('[WhatsApp] Credenciais ilegíveis; mantendo sessão existente por segurança.');
      return;
    }

    if (registered === true) {
      console.log('[WhatsApp] Credenciais registradas preservadas durante a renovação de QR.');
      return;
    }

    this.cleanAuthDir();
  }

  public async start(): Promise<void> {
    if (this.operation) return this.operation;
    const operation = this.startInternal();
    this.operation = operation;
    try { await operation; } finally { if (this.operation === operation) this.operation = null; }
  }

  private async startInternal(): Promise<void> {
    if (this.isStarting || this.state.status === 'connected' || this.sock !== null) {
      return;
    }
    this.clearReconnectTimer();
    this.isStarting = true;

    try {
      const { state, saveCreds } = await useAtomicMultiFileAuthState(config.authDir);
      this.isUnregistered = !state.creds.registered;
      const { version, isLatest } = await fetchLatestBaileysVersion();
      console.log(`[WhatsApp] Usando Baileys v${version.join('.')} (última versão: ${isLatest})`);

      const logger = pino({ level: config.logLevel === 'debug' ? 'debug' : 'silent' });

      this.sock = makeWASocket({
        version,
        logger,
        browser: Browsers.ubuntu('Desktop'),
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        getMessage: async (key) => resolveBaileysMessage(key, this.recentSentMessages),
        generateHighQualityLinkPreview: false,
        syncFullHistory: true,
        shouldSyncHistoryMessage: () => true
      });
      const socketGeneration = ++this.generation;
      const eventSocket = this.sock;

      this.sock.ev.on('creds.update', saveCreds);

      this.sock.ev.on('connection.update', async (update: Partial<ConnectionState>) => {
        if (socketGeneration !== this.generation || this.sock !== eventSocket) return;
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          this.state.qrCodeRaw = qr;
          try {
            this.state.qrCodeDataUrl = await QRCode.toDataURL(qr, { width: 360, margin: 2 });
          } catch (e) {
            console.error('Erro ao gerar DataURL do QR Code:', e);
          }

          console.log('\n================ ESCANEIE O QR CODE DO WHATSAPP ================');
          qrcodeTerminal.generate(qr, { small: true });
          console.log(`Ou acesse pelo navegador em: http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}/auth\n`);
        }

        if (connection === 'close') {
          const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
          const isLoggedOut = statusCode === DisconnectReason.loggedOut; // 401
          const isRestartRequired = statusCode === DisconnectReason.restartRequired; // 515

          console.log(`[WhatsApp] Conexão encerrada (código: ${statusCode}, loggedOut: ${isLoggedOut}, restartRequired: ${isRestartRequired})`);

          this.isStarting = false;
          this.cleanupSocket();

          if (isLoggedOut) {
            this.reconnectAttempts = 0;
            this.consecutive515Count = 0;
            this.state.status = 'disconnected';
            this.state.qrCodeRaw = null;
            this.state.qrCodeDataUrl = null;
            this.state.userJid = null;
            this.state.userName = null;
            console.log('[WhatsApp] Sessão encerrada permanentemente (401 / loggedOut). Limpando credenciais para permitir novo pareamento via QR Code...');
            this.cleanAuthDir();
            this.recentSentMessages.clear();
            this.scheduleReconnect(1000, 'loggedOut');
          } else if (isRestartRequired && this.consecutive515Count < MAX_CONSECUTIVE_515_ATTEMPTS) {
            this.consecutive515Count += 1;
            this.state.status = 'connecting';
            console.log(
              `[WhatsApp] Reinício necessário para concluir conexão (código 515, tentativa ${this.consecutive515Count}/${MAX_CONSECUTIVE_515_ATTEMPTS}). Reconectando com as credenciais salvas...`
            );
            this.scheduleReconnect(300, 'restartRequired');
          } else {
            this.consecutive515Count = 0;
            this.state.status = 'disconnected';
            this.state.qrCodeRaw = null;
            this.state.qrCodeDataUrl = null;

            const maxAttempts = getMaxReconnectAttempts();
            this.reconnectAttempts += 1;

            if (this.reconnectAttempts > maxAttempts) {
              console.error(
                `[WhatsApp] Limite máximo de reconexões consecutivas (${maxAttempts}) atingido (último código: ${statusCode ?? 'desconhecido'}). Reconexão automática pausada; use /api/auth/reconnect ou reinicie o serviço.`
              );
              return;
            }

            const delayMs = computeReconnectDelay(this.reconnectAttempts);
            console.log(
              `[WhatsApp] Reconectando em ${(delayMs / 1000).toFixed(1)}s (tentativa ${this.reconnectAttempts}/${maxAttempts})...`
            );
            this.scheduleReconnect(delayMs, `code_${statusCode ?? 'unknown'}`);
          }
        } else if (connection === 'open') {
          this.state.status = 'connected';
          this.state.pairingCode = null;
          this.state.qrCodeRaw = null;
          this.state.qrCodeDataUrl = null;
          this.state.userJid = this.sock?.user?.id || null;
          this.state.userName = this.sock?.user?.name || null;
          this.consecutive515Count = 0;

          // Só zera o contador de backoff se a conexão permanecer estável
          this.clearStabilityTimer();
          this.stabilityTimer = setTimeout(() => {
            if (this.state.status === 'connected') {
              this.reconnectAttempts = 0;
            }
          }, RECONNECT_STABILITY_MS);
          this.stabilityTimer.unref();

          console.log(`✅ [WhatsApp] Conectado com sucesso como: ${this.state.userName || this.state.userJid}`);
          this.syncAllGroupsAndCommunities().catch(() => {});
          this.syncAllNewsletters().catch(() => {});
        } else if (connection === 'connecting') {
          this.state.status = 'connecting';
        }
      });

      // Contatos sincronizados
      this.sock.ev.on('contacts.upsert', (contacts) => {
        if (socketGeneration !== this.generation || this.sock !== eventSocket) return;
        for (const contact of contacts) {
          const name = contact.name || (contact as any).verifiedName || contact.notify || null;
          upsertContact({
            jid: contact.id,
            name,
            notify_name: contact.notify || null,
            is_group: contact.id.endsWith('@g.us') ? 1 : 0
          });
          // Se tiver lid e jid associados, garante sincronização para ambos
          if (contact.lid && contact.lid !== contact.id) {
            linkJids(contact.id, contact.lid);
            upsertContact({
              jid: contact.lid,
              name,
              notify_name: contact.notify || null,
              is_group: 0
            });
          }
          if (contact.phoneNumber && contact.phoneNumber !== contact.id) {
            linkJids(contact.id, contact.phoneNumber);
            upsertContact({
              jid: contact.phoneNumber,
              name,
              notify_name: contact.notify || null,
              is_group: 0
            });
          }
        }
      });

      this.sock.ev.on('contacts.update', (updates) => {
        if (socketGeneration !== this.generation || this.sock !== eventSocket) return;
        for (const update of updates) {
          if (update.id) {
            const name = update.name || (update as any).verifiedName || update.notify || null;
            upsertContact({
              jid: update.id,
              name,
              notify_name: update.notify || null
            });
            if (update.lid && update.lid !== update.id) {
              linkJids(update.id, update.lid);
              upsertContact({
                jid: update.lid,
                name,
                notify_name: update.notify || null
              });
            }
          }
        }
      });

      // Histórico inicial enviado pelo WhatsApp
      this.sock.ev.on('messaging-history.set', async ({ messages: histMessages, chats, contacts }) => {
        if (socketGeneration !== this.generation || this.sock !== eventSocket) return;
        console.log(`[WhatsApp] Recebidos ${histMessages?.length || 0} mensagens e ${chats?.length || 0} conversas no sync de histórico.`);

        if (contacts) {
          for (const c of contacts) {
            const name = c.name || (c as any).verifiedName || c.notify || null;
            upsertContact({
              jid: c.id,
              name,
              notify_name: c.notify || null,
              is_group: c.id.endsWith('@g.us') ? 1 : 0
            });
            if (c.lid && c.lid !== c.id) {
              linkJids(c.id, c.lid);
              upsertContact({
                jid: c.lid,
                name,
                notify_name: c.notify || null,
                is_group: 0
              });
            }
            if (c.phoneNumber && c.phoneNumber !== c.id) {
              linkJids(c.id, c.phoneNumber);
              upsertContact({
                jid: c.phoneNumber,
                name,
                notify_name: c.notify || null,
                is_group: 0
              });
            }
          }
        }

        if (chats) {
          for (const c of chats) {
            const chatJid: string | null | undefined = c.id;
            if (!chatJid) continue;
            upsertContact({
              jid: chatJid,
              name: c.name || null,
              unread_count: c.unreadCount || 0,
              is_group: chatJid.endsWith('@g.us') ? 1 : 0,
              last_message_timestamp: typeof c.conversationTimestamp === 'number'
                ? c.conversationTimestamp
                : (c.conversationTimestamp as any)?.low || 0
            });
            if (chatJid.endsWith('@newsletter') && !c.name) {
              this.syncNewsletterMetadata(chatJid).catch(() => {});
            }
          }
        }

        const yamlConfig = loadYamlConfig();
        const historyDays = yamlConfig.sync?.media_sync_days || 7;
        const cutoffTimestamp = Math.floor(Date.now() / 1000) - historyDays * 86400;

        let importedCount = 0;
        if (histMessages) {
          for (const msg of histMessages) {
            const timestamp = typeof msg.messageTimestamp === 'number'
              ? msg.messageTimestamp
              : (msg.messageTimestamp as any)?.low || 0;

            // Filtro de 7 dias: importa somente mensagens da última semana
            if (timestamp >= cutoffTimestamp) {
              await this.processIncomingMessage(msg, cutoffTimestamp);
              importedCount++;
            }
          }
        }
        console.log(`[WhatsApp] Importadas ${importedCount} mensagens recentes da última semana.`);
      });

      this.sock.ev.on('chats.upsert', (newChats) => {
        if (socketGeneration !== this.generation || this.sock !== eventSocket) return;
        for (const c of newChats) {
          const chatJid: string | null | undefined = c.id;
          if (!chatJid) continue;
          upsertContact({
            jid: chatJid,
            name: c.name || null,
            unread_count: c.unreadCount || 0,
            is_group: chatJid.endsWith('@g.us') ? 1 : 0
          });
          if (chatJid.endsWith('@newsletter') && !c.name) {
            this.syncNewsletterMetadata(chatJid).catch(() => {});
          }
        }
      });

      // Associação explícita enviada pelo WhatsApp entre LID e JID telefônico
      this.sock.ev.on('lid-mapping.update', ({ lid, pn }) => {
        if (socketGeneration !== this.generation || this.sock !== eventSocket) return;
        const jid = pn;
        if (lid && jid) {
          linkJids(jid, lid);
          const contact = getContact(jid);
          if (contact?.name) {
            upsertContact({
              jid: lid,
              name: contact.name,
              notify_name: contact.notify_name
            });
          }
        }
      });

      // Novas mensagens em tempo real
      this.sock.ev.on('messages.upsert', async ({ messages: newMessages, type }) => {
        if (socketGeneration !== this.generation || this.sock !== eventSocket) return;
        for (const msg of newMessages) {
          await this.processIncomingMessage(msg);
        }
      });

      // Mensagens atualizadas (ex: descriptografadas após retry, editadas, etc.)
      this.sock.ev.on('messages.update', async (updates) => {
        if (socketGeneration !== this.generation || this.sock !== eventSocket) return;
        for (const { key, update } of updates) {
          if (update.message) {
            await this.processIncomingMessage({
              key,
              ...update
            } as WAMessage);
          }
        }
      });
    } catch (err) {
      console.error('[WhatsApp] Erro fatal ao iniciar serviço Baileys:', err);
      this.cleanupSocket();
      this.state.status = 'disconnected';
      const maxAttempts = getMaxReconnectAttempts();
      this.reconnectAttempts += 1;
      if (this.reconnectAttempts <= maxAttempts) {
        const delayMs = computeReconnectDelay(this.reconnectAttempts);
        console.log(
          `[WhatsApp] Reagendando inicialização em ${(delayMs / 1000).toFixed(1)}s (tentativa ${this.reconnectAttempts}/${maxAttempts})...`
        );
        this.scheduleReconnect(delayMs, 'start_error');
      } else {
        console.error(
          `[WhatsApp] Limite máximo de reconexões consecutivas (${maxAttempts}) atingido após erro de inicialização.`
        );
      }
    } finally {
      this.isStarting = false;
    }
  }

  public async syncGroupMetadata(groupJid: string): Promise<void> {
    if (!this.sock || !groupJid.endsWith('@g.us')) return;
    try {
      const metadata = await this.sock.groupMetadata(groupJid);
      if (metadata?.subject) {
        upsertContact({
          jid: groupJid,
          name: metadata.subject,
          is_group: 1
        });
      }
      if (metadata?.participants) {
        for (const p of metadata.participants) {
          const pn = p.phoneNumber ?? (p.id && p.id.endsWith('@s.whatsapp.net') ? p.id : undefined);
          const participantJid = pn ? jidNormalizedUser(pn) : null;
          const lid = p.lid ? jidNormalizedUser(p.lid) : null;

          if (participantJid) {
            upsertContact({
              jid: participantJid,
              is_group: 0
            });
          }

          if (lid) {
            upsertContact({
              jid: lid,
              is_group: 0
            });
          }

          if (participantJid && lid && participantJid !== lid) {
            linkJids(participantJid, lid);
            const phoneContact = getContact(participantJid);
            if (phoneContact?.name) {
              upsertContact({
                jid: lid,
                name: phoneContact.name,
                notify_name: phoneContact.notify_name
              });
            }
          }
        }
      }
    } catch (e) {
      console.warn(`[WhatsApp] Não foi possível carregar metadados do grupo ${groupJid}:`, e);
    }
  }

  public async syncNewsletterMetadata(newsletterJid: string): Promise<void> {
    if (!this.sock || !newsletterJid.endsWith('@newsletter')) return;
    try {
      const metadata: any = await (this.sock as any).newsletterMetadata('jid', newsletterJid);
      const name = metadata?.thread_metadata?.name?.text || metadata?.name || null;
      if (name) {
        upsertContact({
          jid: newsletterJid,
          name: name,
          is_group: 0
        });
        return;
      }
    } catch (e) {
      console.warn(`[WhatsApp] Não foi possível carregar metadados do canal ${newsletterJid} via Baileys:`, e);
    }

    // Fallback: tenta recuperar o título a partir das mensagens já gravadas no banco
    const existing = getContact(newsletterJid);
    if (!existing?.name) {
      try {
        const db = getDatabase();
        const msgRow = db.prepare(`SELECT raw_json FROM messages WHERE chat_jid = ? AND raw_json LIKE '%"title":%' LIMIT 1`).get(newsletterJid) as { raw_json?: string } | undefined;
        if (msgRow?.raw_json) {
          const parsed = JSON.parse(msgRow.raw_json);
          const title = parsed?.extendedTextMessage?.title || parsed?.title;
          if (title && typeof title === 'string') {
            upsertContact({ jid: newsletterJid, name: title, is_group: 0 });
          }
        }
      } catch {}
    }
  }

  public async syncAllNewsletters(): Promise<void> {
    if (!this.sock) return;
    const db = getDatabase();
    const rows = db.prepare(`SELECT jid FROM contacts WHERE jid LIKE '%@newsletter'`).all() as { jid: string }[];
    for (const r of rows) {
      await this.syncNewsletterMetadata(r.jid);
    }
  }

  public async syncAllGroupsAndCommunities(): Promise<void> {
    if (!this.sock) return;
    try {
      const participating = await (this.sock as any).groupFetchAllParticipating();
      if (participating) {
        for (const [id, metadata] of Object.entries(participating as Record<string, any>)) {
          if (metadata?.subject) {
            upsertContact({
              jid: id,
              name: metadata.subject,
              is_group: 1
            });
          }
        }
      }
    } catch (e) {
      console.warn('[WhatsApp] Erro ao sincronizar grupos participantes:', e);
    }

    try {
      if (typeof (this.sock as any).communityFetchAllParticipating === 'function') {
        const communities = await (this.sock as any).communityFetchAllParticipating();
        if (communities) {
          for (const [id, metadata] of Object.entries(communities as Record<string, any>)) {
            if (metadata?.subject) {
              upsertContact({
                jid: id,
                name: metadata.subject,
                is_group: 1
              });
            }
          }
        }
      }
    } catch {
      // Ignora se não houver comunidades ou método indisponível
    }
  }

  private async processIncomingMessage(msg: WAMessage, mediaCutoffTimestamp?: number): Promise<void> {
    const key = msg.key;
    if (!key || !key.remoteJid) return;

    const chatJid = key.remoteJid;
    const isGroup = chatJid.endsWith('@g.us');
    const fromMe = key.fromMe ? 1 : 0;

    const rawSender = msg.participant || key.participant || (key as any).participantPn || (key as any).senderPn;
    const senderJid = (isGroup && !fromMe && rawSender)
      ? jidNormalizedUser(rawSender)
      : (fromMe ? (this.sock?.user?.id ? jidNormalizedUser(this.sock.user.id) : chatJid) : chatJid);

    const timestamp = typeof msg.messageTimestamp === 'number'
      ? msg.messageTimestamp
      : (msg.messageTimestamp as any)?.low || Math.floor(Date.now() / 1000);

    // 1. Filtro na borda: ignora antes de persistir ou processar mídia
    if (!messageFilter.shouldCollectMessage(chatJid, senderJid)) {
      return;
    }

    // Se a mensagem contiver o telefone associado no key (senderPn / participantPn), vincula ao chatJid
    const phoneJid = (key as any).senderPn || (key as any).participantPn;
    if (phoneJid && chatJid.endsWith('@lid')) {
      linkJids(chatJid, phoneJid);
      const phoneContact = getContact(phoneJid);
      if (phoneContact?.name) {
        upsertContact({
          jid: chatJid,
          name: phoneContact.name,
          notify_name: phoneContact.notify_name
        });
      }
    }

    const m = msg.message;
    if (!m) {
      // Se a mensagem chegou como ciphertext / falha de chave, solicita reenvio automático ao remetente
      if ((msg as any).messageStubType === 2 && this.sock?.requestPlaceholderResend) {
        this.sock.requestPlaceholderResend(key).catch((e) => {
          console.error(`[WhatsApp] Falha ao solicitar reenvio para ${key.id}:`, e);
        });
      }
      return;
    }

    // 2. Extrai tipo, conteúdo e mídia
    const details = extractMessageDetails(m);
    if (details.isProtocol) {
      return;
    }

    // 3. Garante que o contato/grupo existe no banco
    // IMPORTANTE: Só atualiza notify_name do chat se a mensagem foi recebida do contato (!fromMe) e não for grupo
    // Se fromMe=true, msg.pushName é o nome do próprio usuário e não do contato remoto
    const remoteNotifyName = (!fromMe && !isGroup) ? (msg.pushName || null) : null;

    upsertContact({
      jid: chatJid,
      notify_name: remoteNotifyName,
      last_message_timestamp: timestamp,
      is_group: isGroup ? 1 : 0
    });

    if (chatJid.endsWith('@newsletter') && !getContact(chatJid)?.name) {
      this.syncNewsletterMetadata(chatJid).catch(() => {});
    }

    // Se for mensagem de grupo e não for enviada por mim, registra/atualiza o participante
    if (isGroup && !fromMe && senderJid && senderJid !== chatJid) {
      upsertContact({
        jid: senderJid,
        notify_name: msg.pushName || null,
        is_group: 0
      });

      const participantPn = (key as any).participantPn || (key as any).senderPn;
      if (participantPn && senderJid.endsWith('@lid')) {
        linkJids(senderJid, participantPn);
        const phoneContact = getContact(participantPn);
        if (phoneContact?.name) {
          upsertContact({
            jid: senderJid,
            name: phoneContact.name,
            notify_name: phoneContact.notify_name
          });
        }
      }
    }

    const messageId = key.id || `msg_${Date.now()}_${Math.random().toString(36).substring(7)}`;

    // Salva a mensagem no banco SQLite
    insertMessage({
      id: messageId,
      chat_jid: chatJid,
      sender_jid: senderJid,
      from_me: fromMe,
      timestamp,
      message_type: details.messageType,
      content: details.content,
      raw_json: JSON.stringify(m)
    });

    // 4. Se houver mídia e respeitar a janela de tempo de retenção, agenda download
    if (details.mediaObject) {
      const shouldDownloadMedia = mediaCutoffTimestamp ? timestamp >= mediaCutoffTimestamp : true;
      if (shouldDownloadMedia) {
        handleMediaDownload(
          msg,
          messageId,
          chatJid,
          details.mimetype,
          details.fileName,
          details.messageType
        ).catch((e) => {
          console.error(`Falha no download da mídia ${messageId}:`, e);
        });
      }
    }
  }

  private recentSends = new Map<string, number[]>();

  public async fetchHistory(chatJid: string, count = 200): Promise<{ requested: boolean; anchor: string; anchorTs: number }> {
    if (!this.sock || this.state.status !== 'connected') {
      throw new Error('WhatsApp nao esta conectado no momento.');
    }
    const db = getDatabase();
    const row = db.prepare('SELECT id, timestamp FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC LIMIT 1')
      .get(chatJid) as { id: string; timestamp: number } | undefined;
    if (!row) {
      throw new Error('Sem mensagem ancora para esse chat.');
    }
    const key = { remoteJid: chatJid, fromMe: false, id: row.id };
    await this.sock.fetchMessageHistory(count, key as any, row.timestamp as any);
    return { requested: true, anchor: row.id, anchorTs: row.timestamp };
  }

  public async sendMessage(
    recipient: string,
    text: string,
    source = 'mcp_hermes'
  ): Promise<{ success: boolean; messageId: string; targetJid: string; timestamp: number }> {
    if (!this.sock || this.state.status !== 'connected') {
      throw new Error('WhatsApp não está conectado no momento. Não é possível enviar a mensagem.');
    }

    if (!text || text.trim().length === 0) {
      throw new Error('O texto da mensagem não pode ser vazio.');
    }

    // 1. Normalização do destinatário
    let targetJid = recipient.trim();

    // Se for canal/newsletter ou transmissão, bloqueia
    if (targetJid.endsWith('@newsletter') || targetJid.endsWith('@broadcast')) {
      throw new Error('Envio para canais ou transmissões não é permitido.');
    }

    // Se for apenas número com ou sem '+', formata para @s.whatsapp.net
    if (!targetJid.includes('@')) {
      const cleanNumber = targetJid.replace(/\D/g, '');
      if (cleanNumber.length < 8) {
        throw new Error(`Número de telefone inválido: ${recipient}`);
      }
      targetJid = `${cleanNumber}@s.whatsapp.net`;
    }

    if (!targetJid.endsWith('@s.whatsapp.net') && !targetJid.endsWith('@g.us')) {
      throw new Error(`Formato de destinatário não suportado: ${recipient}`);
    }

    // 2. Verifica se o contato ou grupo tem autorização de envio habilitada pelo usuário
    const allowed = isSendAllowedForContact(targetJid);
    if (!allowed) {
      const entity = targetJid.endsWith('@g.us') ? 'O grupo' : 'O contato';
      throw new Error(
        `Envio bloqueado: ${entity} ${targetJid} não possui autorização de envio habilitada pelo usuário no painel.`
      );
    }

    // 3. Circuit Breaker / Rate Limiting (máx 5 msgs a cada 10 min, mínimo 3s entre envios)
    const now = Date.now();
    const tenMinutesAgo = now - 10 * 60 * 1000;
    const history = (this.recentSends.get(targetJid) || []).filter((t) => t > tenMinutesAgo);

    if (history.length > 0) {
      const lastSend = history[history.length - 1];
      if (now - lastSend < 3000) {
        throw new Error(
          `Cooldown ativo: Aguarde pelo menos 3 segundos entre mensagens para ${targetJid}.`
        );
      }
    }

    if (history.length >= 5) {
      throw new Error(
        `Circuit Breaker: Limite de envio excedido para ${targetJid} (máximo de 5 mensagens a cada 10 minutos).`
      );
    }

    // 4. Envia a mensagem via Baileys
    const sent = await this.sock.sendMessage(targetJid, { text });
    const messageId = sent?.key?.id || `msg_out_${now}_${Math.random().toString(36).substring(7)}`;
    const timestamp = Math.floor(now / 1000);
    const protoMsg = sent?.message || { conversation: text };
    this.recentSentMessages.set(messageId, protoMsg);

    // Registra o timestamp para rate limiting
    history.push(now);
    this.recentSends.set(targetJid, history);

    // 5. Registra no banco SQLite com auditoria de origem (source: 'mcp_hermes')
    const myJid = this.sock.user?.id ? jidNormalizedUser(this.sock.user.id) : targetJid;
    insertMessage({
      id: messageId,
      chat_jid: targetJid,
      sender_jid: myJid,
      from_me: 1,
      timestamp,
      message_type: 'text',
      content: text,
      raw_json: JSON.stringify({
        source,
        key: sent?.key,
        message: protoMsg
      })
    });

    upsertContact({
      jid: targetJid,
      last_message_timestamp: timestamp,
      is_group: 0
    });

    return {
      success: true,
      messageId,
      targetJid,
      timestamp
    };
  }
}

export function extractMessageDetails(m: any): {
  messageType: 'text' | 'audio' | 'image' | 'video' | 'document' | 'sticker' | 'other';
  content: string | null;
  mediaObject: any;
  mimetype: string;
  fileName?: string;
  isProtocol: boolean;
} {
  if (!m) {
    return { messageType: 'other', content: null, mediaObject: null, mimetype: '', isProtocol: false };
  }

  // 1. Mensagens internas de protocolo (sincronização, revocação, etc.) não devem ser salvas como chat
  if (m.protocolMessage) {
    return { messageType: 'other', content: null, mediaObject: null, mimetype: '', isProtocol: true };
  }

  const normalized = normalizeMessageContent(m) || m;
  const extracted = extractMessageContent(normalized) || normalized;

  let messageType: 'text' | 'audio' | 'image' | 'video' | 'document' | 'sticker' | 'other' = 'text';
  let content: string | null = null;
  let mediaObject: any = null;
  let mimetype = '';
  let fileName: string | undefined = undefined;

  if (extracted.conversation) {
    messageType = 'text';
    content = extracted.conversation;
  } else if (extracted.extendedTextMessage?.text) {
    messageType = 'text';
    content = extracted.extendedTextMessage.text;
  } else if (extracted.audioMessage) {
    messageType = 'audio';
    mediaObject = extracted.audioMessage;
    mimetype = extracted.audioMessage.mimetype || 'audio/ogg; codecs=opus';
  } else if (extracted.imageMessage) {
    messageType = 'image';
    content = extracted.imageMessage.caption || null;
    mediaObject = extracted.imageMessage;
    mimetype = extracted.imageMessage.mimetype || 'image/jpeg';
  } else if (extracted.videoMessage) {
    messageType = 'video';
    content = extracted.videoMessage.caption || null;
    mediaObject = extracted.videoMessage;
    mimetype = extracted.videoMessage.mimetype || 'video/mp4';
  } else if (extracted.documentMessage) {
    messageType = 'document';
    content = extracted.documentMessage.caption || extracted.documentMessage.title || null;
    fileName = extracted.documentMessage.fileName || undefined;
    mediaObject = extracted.documentMessage;
    mimetype = extracted.documentMessage.mimetype || 'application/octet-stream';
  } else if (extracted.stickerMessage) {
    messageType = 'sticker';
    mediaObject = extracted.stickerMessage;
    mimetype = 'image/webp';
  }

  // 2. Extração para templates de empresas, botões interativos, respostas de botões, listas e contatos
  if (!content) {
    const tm = m.templateMessage || normalized.templateMessage;
    if (tm?.hydratedFourRowTemplate?.hydratedContentText) {
      content = tm.hydratedFourRowTemplate.hydratedContentText;
    } else if (tm?.hydratedTemplate?.hydratedContentText) {
      content = tm.hydratedTemplate.hydratedContentText;
    } else if (tm?.fourRowTemplate?.contentText) {
      content = tm.fourRowTemplate.contentText;
    } else if (tm?.interactiveMessageTemplate?.body?.text) {
      content = tm.interactiveMessageTemplate.body.text;
    }

    const bm = m.buttonsMessage || normalized.buttonsMessage;
    if (!content && bm?.contentText) {
      content = bm.contentText;
    }

    const brm = m.buttonsResponseMessage || normalized.buttonsResponseMessage;
    if (!content && brm?.selectedDisplayText) {
      content = brm.selectedDisplayText;
    }

    const im = m.interactiveMessage || normalized.interactiveMessage;
    if (!content && im?.body?.text) {
      content = im.body.text;
    }

    const irm = m.interactiveResponseMessage || normalized.interactiveResponseMessage;
    if (!content && irm?.body?.text) {
      content = irm.body.text;
    }

    const lm = m.listMessage || normalized.listMessage;
    if (!content && (lm?.description || lm?.title)) {
      content = [lm.title, lm.description].filter(Boolean).join('\n');
    }

    const lrm = m.listResponseMessage || normalized.listResponseMessage;
    if (!content && (lrm?.title || lrm?.singleSelectReply?.selectedRowId)) {
      content = lrm.title || lrm.singleSelectReply?.selectedRowId || null;
    }

    if (!content && m.contactMessage?.displayName) {
      content = `[Contato: ${m.contactMessage.displayName}]`;
    }

    if (!content && m.contactsArrayMessage?.displayName) {
      content = `[Contatos: ${m.contactsArrayMessage.displayName}]`;
    }

    if (!content && (m.locationMessage?.name || m.locationMessage?.address)) {
      content = `[Localização: ${[m.locationMessage.name, m.locationMessage.address].filter(Boolean).join(' - ')}]`;
    }

    if (!content && m.liveLocationMessage) {
      content = `[Localização em tempo real: ${m.liveLocationMessage.caption || ''}]`.trim();
    }
  }

  return { messageType, content, mediaObject, mimetype, fileName, isProtocol: false };
}

export const whatsappService = new WhatsAppService();
