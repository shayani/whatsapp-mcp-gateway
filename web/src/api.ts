export interface Contact {
  jid: string;
  name: string | null;
  notify_name: string | null;
  is_group: number;
  is_ignored: number;
  allow_send?: number;
  unread_count: number;
  last_message_timestamp: number;
  linked_phone?: string | null;
}

export interface Attachment {
  id: string;
  message_id: string;
  file_path: string;
  file_name: string | null;
  mimetype: string;
  file_size: number | null;
  transcription_text: string | null;
  transcription_status: 'none' | 'pending' | 'completed' | 'failed' | 'skipped';
}

export interface Message {
  id: string;
  chat_jid: string;
  sender_jid: string;
  sender_name?: string | null;
  from_me: number;
  timestamp: number;
  message_type: string;
  content: string | null;
  raw_json?: string | null;
  source?: string | null;
  attachments: Attachment[];
}

export interface SearchResult {
  message_id: string;
  chat_jid: string;
  content: string | null;
  transcription_text: string | null;
  timestamp: number;
  sender_jid: string;
  sender_name?: string | null;
  from_me: number;
  message_type: string;
}

export interface AuthStatus {
  status: 'disconnected' | 'connecting' | 'connected';
  qrCodeDataUrl: string | null;
  pairingCode: string | null;
  pairingAvailable?: boolean;
  userJid: string | null;
  userName: string | null;
}

export interface Settings {
  hasGroqKey: boolean;
  hasOpenAiKey?: boolean;
  groqKeyMasked: string | null;
  imageTranscriptionEnabled?: boolean;
  pdfTranscriptionEnabled?: boolean;
  readOnly: boolean;
}

export async function fetchChats(search?: string): Promise<Contact[]> {
  const url = search ? `/api/ui/chats?search=${encodeURIComponent(search)}` : '/api/ui/chats';
  const res = await fetch(url);
  const data = await res.json();
  return data.chats || [];
}

export async function fetchMessages(chatJid: string): Promise<Message[]> {
  const res = await fetch(`/api/ui/chats/${encodeURIComponent(chatJid)}/messages?limit=100`);
  const data = await res.json();
  return data.messages || [];
}

export async function toggleIgnoreContact(jid: string, isIgnored: boolean): Promise<boolean> {
  const res = await fetch('/api/ui/chats/toggle-ignore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jid, is_ignored: isIgnored })
  });
  const data = await res.json();
  return data.success;
}

export async function toggleAllowSendContact(jid: string, allowSend: boolean): Promise<boolean> {
  const res = await fetch('/api/ui/chats/toggle-send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jid, allow_send: allowSend })
  });
  const data = await res.json();
  return data.success;
}

export async function searchMessages(query: string, chatJid?: string): Promise<SearchResult[]> {
  let url = `/api/ui/search?q=${encodeURIComponent(query)}`;
  if (chatJid) url += `&chat_jid=${encodeURIComponent(chatJid)}`;
  const res = await fetch(url);
  const data = await res.json();
  return data.results || [];
}

let dashboardPassword: string | undefined;

/**
 * Registra a senha do dashboard usada em todas as chamadas autenticadas.
 *
 * @param password Senha atual, ou `undefined` para desativar o envio.
 */
export function setDashboardPassword(password: string | undefined): void {
  dashboardPassword = password || undefined;
}

/**
 * Monta os headers de autenticação do dashboard.
 *
 * @param password Senha explícita; se omitida, usa a senha registrada globalmente.
 * @returns Headers com `x-dashboard-password` apenas quando houver senha.
 */
function authHeaders(password: string | undefined = dashboardPassword, extra: Record<string, string> = {}): Record<string, string> {
  const effective = password || dashboardPassword;
  return effective ? { ...extra, 'x-dashboard-password': effective } : { ...extra };
}

/**
 * Limpa a senha registrada globalmente. Uso exclusivo de testes.
 */
export function resetDashboardPasswordForTests(): void {
  dashboardPassword = undefined;
}

export async function fetchAuthStatus(password = dashboardPassword): Promise<AuthStatus> {
  const res = await fetch('/api/auth/status', { headers: authHeaders(password) });
  if (res.status === 401) throw new Error('Acesso não autorizado. Informe a senha do dashboard.');
  if (!res.ok) throw new Error('Falha ao consultar status de conexão.');
  return res.json();
}

export async function fetchSettings(password?: string): Promise<Settings> {
  const res = await fetch('/api/ui/settings', { headers: authHeaders(password) });
  if (!res.ok) throw new Error('Falha ao carregar configurações.');
  return res.json();
}

export async function saveSettings(payload: {
  groq_api_key?: string;
  image_transcription_enabled?: boolean;
  pdf_transcription_enabled?: boolean;
}): Promise<boolean> {
  const res = await fetch('/api/ui/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  return Boolean(data.success);
}

export async function saveGroqKey(groqApiKey: string): Promise<boolean> {
  return saveSettings({ groq_api_key: groqApiKey });
}

export async function transcribeAttachment(attachmentId: string): Promise<Attachment> {
  const res = await fetch(`/api/ui/attachments/${encodeURIComponent(attachmentId)}/transcribe`, {
    method: 'POST'
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(data.error || 'Falha ao transcrever anexo');
  }
  return data.attachment;
}

export function getAttachmentUrl(attachmentId: string): string {
  return `/api/ui/attachments/${encodeURIComponent(attachmentId)}`;
}

export interface StorageSummary {
  totalMediaBytes: number;
  totalMediaFiles: number;
  databaseBytes: number;
  walBytes: number;
  totalMessages: number;
  totalContactsWithData: number;
  cachedAt: number;
}

export interface ChatStorageInfo {
  jid: string;
  displayName: string;
  isGroup: boolean;
  messageCount: number;
  mediaCount: number;
  mediaBytes: number;
  lastMessageTimestamp: number;
}

export interface ChatStorageDetails {
  messageCount: number;
  mediaCount: number;
  mediaBytes: number;
}

export interface CleanStorageOptions {
  target: 'all' | 'groups_only' | string;
  mode: 'media_only' | 'all';
  olderThanDays?: number;
}

export interface CleanStorageResult {
  deletedFilesCount: number;
  freedMediaBytes: number;
  deletedMessagesCount: number;
  vacuumExecuted: boolean;
  newDbSizeBytes: number;
}

export async function fetchStorageSummary(refresh = false): Promise<StorageSummary> {
  const url = refresh ? '/api/ui/storage/summary?refresh=true' : '/api/ui/storage/summary';
  const res = await fetch(url);
  const data = await res.json();
  return data.summary;
}

export async function fetchStorageChats(
  search?: string,
  refresh = false,
  limit = 100
): Promise<ChatStorageInfo[]> {
  const params = new URLSearchParams();
  if (search) params.set('search', search);
  if (refresh) params.set('refresh', 'true');
  params.set('limit', String(limit));

  const res = await fetch(`/api/ui/storage/chats?${params.toString()}`);
  const data = await res.json();
  return data.chats || [];
}

export async function fetchChatStorageDetails(jid: string): Promise<ChatStorageDetails> {
  const res = await fetch(`/api/ui/storage/chats/${encodeURIComponent(jid)}`);
  const data = await res.json();
  return data.details || { messageCount: 0, mediaCount: 0, mediaBytes: 0 };
}

export async function cleanStorage(options: CleanStorageOptions): Promise<CleanStorageResult> {
  const res = await fetch('/api/ui/storage/clean', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options)
  });
  const data = await res.json();
  if (!data.success) {
    throw new Error(data.error || 'Falha ao executar limpeza de armazenamento');
  }
  return data.result;
}

export async function requestPairingCode(phoneNumber: string, password?: string): Promise<boolean> {
  const res = await fetch('/api/auth/pairing-code', {
    method: 'POST',
    headers: authHeaders(password, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ phoneNumber })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Falha ao solicitar código de pareamento');
  return Boolean(data.success);
}

export async function requestReconnect(forceClean = false, password?: string, refresh = false): Promise<boolean> {
    const res = await fetch('/api/auth/reconnect', {
      method: 'POST',
      headers: authHeaders(password, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ forceClean, refresh })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Falha ao solicitar reconexão');
    return Boolean(data.success);
}



