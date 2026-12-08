import { GoogleGenAI, Type } from '@google/genai';
import { formatBRL, normalizeTransactionId } from './database.js';

const PORTUGUESE_STOPWORDS = new Set(['de', 'da', 'do', 'dos', 'das', 'e']);

const PIX_EXTRACTION_PROMPT = [
  'Analise a imagem enviada e verifique se ela é um comprovante de transferência Pix.',
  'Extraia os seguintes dados do comprovante e responda estritamente no JSON solicitado:',
  '- valor: valor transferido em reais como número decimal (ex: 10.50). Se não for comprovante Pix ou não houver valor legível, retorne null.',
  '- data: data/hora da transação no formato YYYY-MM-DD ou como consta no comprovante. Se ausente, retorne null.',
  '- destinatario: nome completo de quem RECEBEU o Pix (destinatário / favorecido / para). NÃO use o nome do pagador. Se ausente, retorne null.',
  '- id_transacao: código identificador único da transação Pix (EndToEndId, ID da transação, autenticação ou código E...). Se ausente, retorne null.',
].join('\n');

const PIX_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    valor: {
      type: Type.NUMBER,
      nullable: true,
      description: 'Valor transferido em reais (ex: 10.50).',
    },
    data: {
      type: Type.STRING,
      nullable: true,
      description: 'Data da transação no formato YYYY-MM-DD ou texto do comprovante.',
    },
    destinatario: {
      type: Type.STRING,
      nullable: true,
      description: 'Nome do destinatário (quem recebeu o Pix).',
    },
    id_transacao: {
      type: Type.STRING,
      nullable: true,
      description: 'Identificador único da transação Pix (EndToEndId / ID da transação).',
    },
  },
  required: ['valor', 'data', 'destinatario', 'id_transacao'],
};

/**
 * Normaliza texto removendo acentos, pontuação e espaços extras para comparação.
 * @param {string} value
 * @returns {string}
 */
export function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Converte valores numéricos ou strings BRL ("R$ 10,50") para Number.
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parseAmount(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw !== 'string') {
    return null;
  }

  let cleaned = raw.trim().replace(/[^\d.,-]/g, '');
  if (!cleaned) return null;

  // Se houver ponto e vírgula, assume padrão brasileiro (1.234,56)
  if (cleaned.includes(',') && cleaned.includes('.')) {
    if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (cleaned.includes(',')) {
    cleaned = cleaned.replace(',', '.');
  }

  const parsed = Number.parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Compara o destinatário extraído do comprovante com o RECIPIENT_NAME do .env.
 * Tolera acentos, maiúsculas/minúsculas, conectivos ("da", "de") e abreviação de nomes do meio.
 * @param {string | null} extractedRecipient
 * @param {string} expectedRecipient
 * @returns {boolean}
 */
export function recipientMatches(extractedRecipient, expectedRecipient) {
  const normExtracted = normalizeText(extractedRecipient);
  const normExpected = normalizeText(expectedRecipient);

  if (!normExtracted || !normExpected) {
    return false;
  }

  // Match direto por inclusão completa
  if (normExtracted.includes(normExpected)) {
    return true;
  }

  const expectedTokens = normExpected
    .split(' ')
    .filter((token) => token.length > 1 && !PORTUGUESE_STOPWORDS.has(token));

  const extractedTokens = normExtracted
    .split(' ')
    .filter((token) => token.length > 0 && !PORTUGUESE_STOPWORDS.has(token));

  if (expectedTokens.length === 0 || extractedTokens.length === 0) {
    return normExtracted === normExpected;
  }

  if (expectedTokens.length === 1) {
    return extractedTokens.includes(expectedTokens[0]);
  }

  // Primeiro e último nome esperados precisam bater integralmente
  const firstExpected = expectedTokens[0];
  const lastExpected = expectedTokens[expectedTokens.length - 1];

  const hasFirst = extractedTokens.includes(firstExpected);
  const hasLast = extractedTokens.includes(lastExpected);
  if (!hasFirst || !hasLast) {
    return false;
  }

  // Nomes do meio: aceita correspondência exata ou inicial abreviada (ex: "S" para "Santos")
  const middleExpected = expectedTokens.slice(1, -1);
  return middleExpected.every((token) =>
    extractedTokens.some((ext) => ext === token || (ext.length === 1 && ext === token[0])),
  );
}

/**
 * Envia a imagem do comprovante Pix para a API do Gemini e extrai os campos estruturados.
 * @param {Buffer} imageBuffer
 * @param {string} [mimeType='image/jpeg']
 * @param {object} options
 * @param {string} [options.apiKey]
 * @param {string} [options.model='gemini-3.5-flash-lite']
 * @param {GoogleGenAI} [options.aiClient]
 * @returns {Promise<{ valor: number | null, data: string | null, destinatario: string | null, id_transacao: string | null }>}
 */
export async function extractPixReceipt(
  imageBuffer,
  mimeType = 'image/jpeg',
  { apiKey = process.env.GEMINI_API_KEY, model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite', aiClient } = {},
) {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new Error('Imagem do comprovante vazia ou inválida.');
  }

  const ai = aiClient ?? new GoogleGenAI({ apiKey });

  const response = await ai.models.generateContent({
    model,
    contents: [
      {
        role: 'user',
        parts: [
          { text: PIX_EXTRACTION_PROMPT },
          {
            inlineData: {
              mimeType,
              data: imageBuffer.toString('base64'),
            },
          },
        ],
      },
    ],
    config: {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: PIX_RESPONSE_SCHEMA,
    },
  });

  const rawText = (response.text ?? '').trim();
  if (!rawText) {
    throw new Error('A API do Gemini retornou uma resposta vazia.');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`Não foi possível interpretar o JSON retornado pelo Gemini: ${rawText}`);
  }

  return {
    valor: parseAmount(parsed.valor),
    data: parsed.data ? String(parsed.data).trim() : null,
    destinatario: parsed.destinatario ? String(parsed.destinatario).trim() : null,
    id_transacao: parsed.id_transacao ? normalizeTransactionId(parsed.id_transacao) : null,
  };
}

/**
 * Valida uma imagem de comprovante Pix contra as regras do rateio e o banco SQLite.
 * @param {object} params
 * @param {Buffer} params.imageBuffer
 * @param {string} [params.mimeType='image/jpeg']
 * @param {number} params.expectedAmount
 * @param {string} params.recipientName
 * @param {ReturnType<import('./database.js').createDatabase>} params.db
 * @param {string} [params.apiKey]
 * @param {string} [params.model]
 * @param {GoogleGenAI} [params.aiClient]
 */
export async function validatePixReceipt({
  imageBuffer,
  mimeType = 'image/jpeg',
  expectedAmount,
  creditBalance = 0,
  allowPartialCredit = true,
  recipientName,
  db,
  apiKey,
  model,
  aiClient,
}) {
  const receipt = await extractPixReceipt(imageBuffer, mimeType, {
    apiKey,
    model,
    aiClient,
  });

  if (receipt.valor === null || !receipt.destinatario || !receipt.id_transacao) {
    const missing = [];
    if (receipt.valor === null) missing.push('valor');
    if (!receipt.destinatario) missing.push('destinatário');
    if (!receipt.id_transacao) missing.push('ID da transação');

    return {
      valid: false,
      code: 'INVALID_RECEIPT',
      reason: `Não foi possível ler os dados completos do comprovante Pix (faltando: ${missing.join(', ')}). Envie uma foto nítida do comprovante completo.`,
      receipt,
    };
  }

  const paidCents = Math.round(receipt.valor * 100);
  if (paidCents <= 0) {
    return {
      valid: false,
      code: 'INSUFFICIENT_AMOUNT',
      reason: `Valor do comprovante (${formatBRL(receipt.valor)}) precisa ser maior que zero.`,
      receipt,
    };
  }

  if (!allowPartialCredit) {
    const creditCents = Math.max(0, Math.round(Number(creditBalance ?? 0) * 100));
    const expectedCents = Math.round(Number(expectedAmount) * 100);

    if (paidCents + creditCents < expectedCents) {
      return {
        valid: false,
        code: 'INSUFFICIENT_AMOUNT',
        reason:
          creditCents > 0
            ? `Valor do comprovante (${formatBRL(receipt.valor)}) + crédito acumulado (${formatBRL(creditCents / 100)}) é menor que a cota esperada (${formatBRL(expectedAmount)}).`
            : `Valor do comprovante (${formatBRL(receipt.valor)}) é menor que a cota esperada (${formatBRL(expectedAmount)}).`,
        receipt,
      };
    }
  }

  if (!recipientMatches(receipt.destinatario, recipientName)) {
    return {
      valid: false,
      code: 'WRONG_RECIPIENT',
      reason: `Destinatário do comprovante ("${receipt.destinatario}") não confere com o titular esperado ("${recipientName}").`,
      receipt,
    };
  }

  if (await db.hasTransactionId(receipt.id_transacao)) {
    return {
      valid: false,
      code: 'DUPLICATE_TRANSACTION',
      reason: `Este comprovante (ID ${receipt.id_transacao}) já foi registrado anteriormente.`,
      receipt,
    };
  }

  return {
    valid: true,
    code: 'OK',
    reason: null,
    receipt,
  };
}
