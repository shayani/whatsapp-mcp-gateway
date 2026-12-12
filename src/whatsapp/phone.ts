/**
 * Normalização e validação de números de telefone para pareamento por código.
 *
 * O Baileys monta o JID diretamente com o valor recebido (`jidEncode(user)` em
 * `socket.js`), sem sanitizar. Qualquer caractere, zero à esquerda ou prefixo
 * internacional (`00`/`+`) produz um JID inválido e o pedido falha do lado do
 * WhatsApp, com erro genérico. Portanto a validação forte precisa ocorrer aqui.
 */

export const PAIRING_PHONE_MIN_DIGITS = 8;
export const PAIRING_PHONE_MAX_DIGITS = 15;

/**
 * Converte a entrada do usuário no número E.164 sem o `+`, pronto para o Baileys.
 *
 * Aceita separadores (`espaço`, `-`, `.`, `(`, `)`), prefixo `+` e o prefixo
 * internacional `00`. Rejeita tudo o mais.
 *
 * @param input Valor digitado pelo usuário.
 * @returns Dígitos normalizados (somente números, sem zero de tronco internacional).
 * @throws Error quando o valor é inválido para pareamento.
 */
export function normalizePairingPhone(input: string): string {
  if (typeof input !== 'string') {
    throw new Error('Número de telefone inválido.');
  }

  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Número de telefone inválido.');
  }

  // Somente dígitos e caracteres de formatação telefônica são aceitos.
  if (!/^\+?[\d\s().-]+$/.test(trimmed)) {
    throw new Error('Número de telefone inválido.');
  }

  let digits = trimmed.replace(/\D/g, '');

  // `+55...` já vem correto ao remover o `+`; `0055...` precisa perder o par de zeros.
  const hadPlus = trimmed.startsWith('+');
  if (!hadPlus && /^00/.test(digits)) {
    digits = digits.replace(/^00/, '');
  }

  if (!/^\d+$/.test(digits)) {
    throw new Error('Número de telefone inválido.');
  }

  if (digits.length < PAIRING_PHONE_MIN_DIGITS || digits.length > PAIRING_PHONE_MAX_DIGITS) {
    throw new Error('Número de telefone inválido.');
  }

  // Zero à esquerda nunca faz parte de um número E.164 válido.
  if (digits.startsWith('0')) {
    throw new Error('Número de telefone inválido. Informe o código do país (ex.: 55 para Brasil).');
  }

  return digits;
}
