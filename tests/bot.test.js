import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { runAdjust2026PaymentsOnce } from '../adjust-2026-payments.js';
import { createDatabase } from '../database.js';
import { runFix2026Once } from '../fix-2026.js';
import { handleGroupMessage, loadConfig, startHealthServer } from '../index.js';
import { runPurgeCleitonOnce } from '../purge-cleiton.js';
import { sendDueDayReminders } from '../scheduler.js';
import { MONTHS_2026, runSeed2026Once } from '../seed-2026.js';
import { useTursoAuthState } from '../turso-auth.js';

function httpGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        resolve({ statusCode: res.statusCode, body });
      });
    });
    req.on('error', reject);
  });
}

test('database (@libsql/client): membros, pagamentos, unicidade e resumo mensal', async () => {
  const db = await createDatabase({ url: ':memory:' });
  try {
    const alice = await db.upsertMember({
      jid: '5511999990001@s.whatsapp.net',
      lid: '111111@lid',
      mentionJid: '5511999990001@s.whatsapp.net',
      name: 'Alice',
    });
    assert.equal(alice.jid, '5511999990001@s.whatsapp.net');
    assert.equal(alice.name, 'Alice');

    await db.syncMembers([
      { jid: '5511999990001@s.whatsapp.net', lid: '111111@lid', name: 'Alice' },
      { jid: '5511999990002@s.whatsapp.net', lid: '222222@lid', name: 'Bob' },
    ]);

    const payment = await db.recordPayment({
      memberJid: '5511999990001@s.whatsapp.net',
      monthYear: '2026-12',
      amount: 10.5,
      paymentDate: '2026-12-07',
      recipient: 'Joao da Silva',
      transactionId: 'E123456789',
    });
    assert.equal(payment.transaction_id, 'E123456789');
    assert.equal(await db.hasTransactionId('e123456789'), true);

    await assert.rejects(
      () =>
        db.recordPayment({
          memberJid: '5511999990002@s.whatsapp.net',
          monthYear: '2026-12',
          amount: 10.5,
          recipient: 'Joao da Silva',
          transactionId: 'E123456789',
        }),
      (err) => err.code === 'DUPLICATE_TRANSACTION',
    );

    await assert.rejects(
      () =>
        db.recordPayment({
          memberJid: '5511999990001@s.whatsapp.net',
          monthYear: '2026-12',
          amount: 10.5,
          recipient: 'Joao da Silva',
          transactionId: 'E999999999',
        }),
      (err) => err.code === 'ALREADY_PAID',
    );

    const summary = await db.getMonthlySummary('2026-12');
    assert.equal(summary.length, 2);
    assert.equal(summary.find((m) => m.name === 'Alice')?.paid, true);
    assert.equal(summary.find((m) => m.name === 'Bob')?.paid, false);

    const pending = await db.getPendingMembers('2026-12');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].name, 'Bob');
  } finally {
    db.close();
  }
});

test('useTursoAuthState: salva/restaura creds e chaves com BufferJSON', async () => {
  const db = await createDatabase({ url: ':memory:' });
  try {
    const auth1 = await useTursoAuthState(db.client);
    const originalPubKey = Buffer.from(auth1.state.creds.noiseKey.public);
    await auth1.saveCreds();

    const sampleBytes = Buffer.from([1, 2, 3, 4, 250, 255]);
    await auth1.state.keys.set({
      'pre-key': {
        '1': { public: sampleBytes, private: Buffer.from([9, 8, 7]) },
      },
      'app-state-sync-key': {
        'sync-1': {
          keyData: Buffer.from('abcdef123456'),
        },
      },
    });

    // Recarrega do banco como em um reinício na nuvem
    const auth2 = await useTursoAuthState(db.client);
    assert.deepEqual(Buffer.from(auth2.state.creds.noiseKey.public), originalPubKey);

    const preKeys = await auth2.state.keys.get('pre-key', ['1', 'missing']);
    assert.ok(Buffer.isBuffer(preKeys['1'].public));
    assert.deepEqual(preKeys['1'].public, sampleBytes);
    assert.equal(preKeys.missing, undefined);

    const syncKeys = await auth2.state.keys.get('app-state-sync-key', ['sync-1']);
    assert.ok(syncKeys['sync-1']);
    assert.deepEqual(Buffer.from(syncKeys['sync-1'].keyData), Buffer.from('abcdef123456'));

    // Remoção de chave via null
    await auth2.state.keys.set({ 'pre-key': { '1': null } });
    const afterDelete = await auth2.state.keys.get('pre-key', ['1']);
    assert.equal(afterDelete['1'], undefined);

    // keys.clear mantém creds intacto
    await auth2.state.keys.clear();
    const afterClear = await auth2.state.keys.get('app-state-sync-key', ['sync-1']);
    assert.equal(afterClear['sync-1'], undefined);
    const auth3 = await useTursoAuthState(db.client);
    assert.deepEqual(Buffer.from(auth3.state.creds.noiseKey.public), originalPubKey);
  } finally {
    db.close();
  }
});

test('startHealthServer: responde 200 OK em qualquer rota', async () => {
  const server = startHealthServer(0, { info: () => {} });
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  try {
    const root = await httpGet(port, '/');
    assert.equal(root.statusCode, 200);
    assert.equal(root.body, 'OK');

    const health = await httpGet(port, '/health');
    assert.equal(health.statusCode, 200);
    assert.equal(health.body, 'OK');

    const custom = await httpGet(port, '/qualquer/rota');
    assert.equal(custom.statusCode, 200);
    assert.equal(custom.body, 'OK');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('handleGroupMessage e sendDueDayReminders: fluxo completo async com Turso', async () => {
  const db = await createDatabase({ url: ':memory:' });
  try {
    const groupJid = '120363012345678901@g.us';
    const adminJid = '5511999990000@s.whatsapp.net';
    const memberJid = '5511999990001@s.whatsapp.net';
    const config = loadConfig({
      PIX_KEY: 'pix@teste.com',
      EXPECTED_AMOUNT: '10.50',
      RECIPIENT_NAME: 'Joao da Silva',
      GROUP_JID: groupJid,
      ADMIN_JID: adminJid,
      TURSO_URL: ':memory:',
      PORT: '4000',
    });
    assert.equal(config.port, 4000);
    assert.equal(config.tursoUrl, ':memory:');

    const sent = [];
    const sendMessage = async (jid, payload, options) => {
      sent.push({ jid, payload, options });
      return { key: { id: `sent-${sent.length}` } };
    };
    const now = new Date('2026-12-07T15:00:00Z');

    // !ajuda
    const helpRes = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: memberJid, id: 'm1' },
        pushName: 'Maria',
        message: { conversation: '!ajuda' },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage,
      downloadImage: async () => Buffer.alloc(0),
      now,
    });
    assert.equal(helpRes.status, 'OK');
    assert.match(sent.at(-1).payload.text, /^🧽 \*Bob Esponja Agiota\*\n\n/);
    assert.match(sent.at(-1).payload.text, /!ajuda/);
    assert.match(sent.at(-1).payload.text, /!pix/);
    assert.match(sent.at(-1).payload.text, /!status/);
    assert.match(sent.at(-1).payload.text, /!mes/);
    assert.match(sent.at(-1).payload.text, /!pagar/);
    assert.match(sent.at(-1).payload.text, /!resumo/);

    // !pix liberado para qualquer membro, retorna apenas a chave Pix limpa
    const pixRes = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: memberJid, id: 'm1b' },
        pushName: 'Maria',
        message: { conversation: '!pix' },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage,
      downloadImage: async () => Buffer.alloc(0),
      now,
    });
    assert.equal(pixRes.status, 'OK');
    assert.equal(sent.at(-1).payload.text, 'pix@teste.com');

    // !status pendente
    const statusPending = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: memberJid, id: 'm2' },
        pushName: 'Maria',
        message: { conversation: '!status' },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage,
      downloadImage: async () => Buffer.alloc(0),
      now,
    });
    assert.equal(statusPending.status, 'PENDING');
    assert.match(sent.at(-2).payload.text, /Chave Pix na mensagem abaixo — segure para copiar:/);
    assert.doesNotMatch(sent.at(-2).payload.text, /pix@teste\.com/);
    assert.equal(sent.at(-1).payload.text, 'pix@teste.com');

    // !mes pendente também dispara em 2 mensagens (aviso + chave Pix limpa)
    const mesPending = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: memberJid, id: 'm2b' },
        pushName: 'Maria',
        message: { conversation: '!mes agosto' },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage,
      downloadImage: async () => Buffer.alloc(0),
      now,
    });
    assert.equal(mesPending.status, 'PENDING');
    assert.match(sent.at(-2).payload.text, /Chave Pix na mensagem abaixo — segure para copiar:/);
    assert.doesNotMatch(sent.at(-2).payload.text, /pix@teste\.com/);
    assert.equal(sent.at(-1).payload.text, 'pix@teste.com');

    // !pagar válido
    const payRes = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: memberJid, id: 'm3' },
        pushName: 'Maria',
        message: { imageMessage: { caption: '!pagar', mimetype: 'image/jpeg' } },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage,
      downloadImage: async () => Buffer.from('fake-img'),
      validateReceipt: async () => ({
        valid: true,
        code: 'OK',
        reason: null,
        receipt: {
          valor: 10.5,
          data: '2026-12-07',
          destinatario: 'Joao da Silva',
          id_transacao: 'E777888999',
        },
      }),
      now,
    });
    assert.equal(payRes.status, 'RECORDED');

    // !resumo bloqueado para não-admin
    const resumoForbidden = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: memberJid, id: 'm4' },
        pushName: 'Maria',
        message: { conversation: '!resumo' },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage,
      downloadImage: async () => Buffer.alloc(0),
      now,
    });
    assert.equal(resumoForbidden.status, 'FORBIDDEN');

    // !resumo liberado para admin
    const resumoOk = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: adminJid, id: 'm5' },
        pushName: 'Admin',
        message: { conversation: '!resumo' },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage,
      downloadImage: async () => Buffer.alloc(0),
      now,
    });
    assert.equal(resumoOk.status, 'OK');

    // Cobrança automática menciona apenas quem não pagou (Admin, já que Maria pagou)
    const reminderMessages = [];
    const reminderRes = await sendDueDayReminders({
      sock: {
        sendMessage: async (jid, payload) => reminderMessages.push({ jid, payload }),
      },
      db,
      groupJid,
      pixKey: config.pixKey,
      recipientName: config.recipientName,
      expectedAmount: config.expectedAmount,
      month: '2026-12',
    });
    assert.equal(reminderRes.sent, true);
    assert.deepEqual(reminderRes.mentions, [adminJid]);
    assert.equal(reminderMessages.length, 2);
    assert.match(reminderMessages[0].payload.text, /^🧽 \*Bob Esponja Agiota\*\n\n/);
    assert.match(reminderMessages[0].payload.text, /Chave Pix na mensagem abaixo — segure para copiar:/);
    assert.doesNotMatch(reminderMessages[0].payload.text, /pix@teste\.com/);
    assert.equal(reminderMessages[1].payload.text, 'pix@teste.com');
  } finally {
    db.close();
  }
});

test('pagamento em cascata FIFO + credit_balance (cenário R$ 15/mês, paga R$ 50 e depois R$ 10)', async () => {
  const db = await createDatabase({ url: ':memory:' });
  try {
    const groupJid = '120363012345678901@g.us';
    const adminJid = '5511999990000@s.whatsapp.net';
    const memberJid = '5511999990001@s.whatsapp.net';
    const otherJid = '5511999990002@s.whatsapp.net';

    await db.upsertMember({ jid: memberJid, name: 'Carlos' });
    await db.upsertMember({ jid: otherJid, name: 'Ana' });
    // Simula membro cadastrado no mês passado (2026-11), devendo 2026-11 e 2026-12
    await db.client.execute({
      sql: "UPDATE members SET created_at = '2026-11-05 10:00:00' WHERE jid = ?",
      args: [memberJid],
    });

    const config = loadConfig({
      PIX_KEY: 'pix@teste.com',
      EXPECTED_AMOUNT: '15.00',
      RECIPIENT_NAME: 'Joao da Silva',
      GROUP_JID: groupJid,
      ADMIN_JID: adminJid,
      TURSO_URL: ':memory:',
    });

    const sent = [];
    const sendMessage = async (jid, payload, options) => {
      sent.push({ jid, payload, options });
      return { key: { id: `sent-${sent.length}` } };
    };
    const now = new Date('2026-12-08T15:00:00Z');

    // 1) Carlos deve 2026-11 + 2026-12 e paga R$ 50,00
    const pay50 = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: memberJid, id: 'p50' },
        pushName: 'Carlos',
        message: { imageMessage: { caption: '!pagar', mimetype: 'image/jpeg' } },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage,
      downloadImage: async () => Buffer.from('img-50'),
      validateReceipt: async () => ({
        valid: true,
        code: 'OK',
        reason: null,
        receipt: {
          valor: 50,
          data: '2026-12-08',
          destinatario: 'Joao da Silva',
          id_transacao: 'E500000001',
        },
      }),
      now,
    });

    assert.equal(pay50.status, 'RECORDED');
    assert.deepEqual(
      pay50.settlement.settled_months.map((m) => m.month_year),
      ['2026-11', '2026-12', '2027-01'],
    );
    assert.equal(pay50.settlement.credit_balance, 5);
    assert.equal(await db.getMemberCreditBalance(memberJid), 5);
    assert.equal(await db.hasTransactionId('E500000001'), true);

    const pay50Reply = sent.at(-1).payload.text;
    assert.match(pay50Reply, /novembro\/2026/i);
    assert.match(pay50Reply, /dezembro\/2026/i);
    assert.match(pay50Reply, /janeiro\/2027/i);
    assert.match(pay50Reply, /5,00/);

    // 2) !resumo exibe crédito acumulado apenas para quem tem saldo > 0
    await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: adminJid, id: 'r1' },
        pushName: 'Admin',
        message: { conversation: '!resumo' },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage,
      downloadImage: async () => Buffer.alloc(0),
      now,
    });
    const resumoText = sent.at(-1).payload.text;
    assert.match(resumoText, /Carlos.*Crédito: R\$\s?5,00/);
    assert.doesNotMatch(resumoText, /Ana.*Crédito/);

    // 3) Reenvio do mesmo comprovante é bloqueado
    const dupRes = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: memberJid, id: 'p50-dup' },
        pushName: 'Carlos',
        message: { imageMessage: { caption: '!pagar', mimetype: 'image/jpeg' } },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage,
      downloadImage: async () => Buffer.from('img-50'),
      validateReceipt: async () => ({
        valid: true,
        code: 'OK',
        reason: null,
        receipt: {
          valor: 50,
          data: '2026-12-08',
          destinatario: 'Joao da Silva',
          id_transacao: 'E500000001',
        },
      }),
      now,
    });
    assert.equal(dupRes.status, 'DUPLICATE_TRANSACTION');

    // 4) Próximo pagamento: Carlos paga apenas R$ 10,00 (usa os R$ 5,00 de crédito e quita 2027-02)
    const pay10 = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: memberJid, id: 'p10' },
        pushName: 'Carlos',
        message: { imageMessage: { caption: '!pagar', mimetype: 'image/jpeg' } },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage,
      downloadImage: async () => Buffer.from('img-10'),
      validateReceipt: async () => ({
        valid: true,
        code: 'OK',
        reason: null,
        receipt: {
          valor: 10,
          data: '2027-02-05',
          destinatario: 'Joao da Silva',
          id_transacao: 'E100000002',
        },
      }),
      now: new Date('2027-02-05T15:00:00Z'),
    });

    assert.equal(pay10.status, 'RECORDED');
    assert.deepEqual(
      pay10.settlement.settled_months.map((m) => m.month_year),
      ['2027-02'],
    );
    assert.equal(pay10.settlement.credit_before, 5);
    assert.equal(pay10.settlement.credit_balance, 0);
    assert.equal(await db.getMemberCreditBalance(memberJid), 0);

    const pay10Reply = sent.at(-1).payload.text;
    assert.match(pay10Reply, /fevereiro\/2027/i);
    assert.match(pay10Reply, /Crédito anterior utilizado: R\$\s?5,00/);
    assert.doesNotMatch(pay10Reply, /Saldo de crédito restante/);
  } finally {
    db.close();
  }
});

test('pagamento parcial menor que a mensalidade acumula crédito e completa no próximo Pix', async () => {
  const db = await createDatabase({ url: ':memory:' });
  try {
    const memberJid = '5511999990009@s.whatsapp.net';
    await db.upsertMember({ jid: memberJid, name: 'Lucas' });

    const partial = await db.recordCascadingPayment({
      memberJid,
      currentMonth: '2026-12',
      monthlyFee: 15,
      amount: 6,
      paymentDate: '2026-12-08',
      recipient: 'Joao da Silva',
      transactionId: 'EPARTIAL01',
    });
    assert.equal(partial.settled_months.length, 0);
    assert.equal(partial.credit_balance, 6);
    assert.equal(partial.amount_needed_for_next, 9);
    assert.equal(await db.hasTransactionId('EPARTIAL01'), true);

    const completion = await db.recordCascadingPayment({
      memberJid,
      currentMonth: '2026-12',
      monthlyFee: 15,
      amount: 9,
      paymentDate: '2026-12-09',
      recipient: 'Joao da Silva',
      transactionId: 'EPARTIAL02',
    });
    assert.deepEqual(
      completion.settled_months.map((m) => m.month_year),
      ['2026-12'],
    );
    assert.equal(completion.credit_balance, 0);
  } finally {
    db.close();
  }
});

test('!pagar retry com backoff (5s e 10s) ao falhar chamada do Gemini', async () => {
  const db = await createDatabase({ url: ':memory:' });
  try {
    const groupJid = '120363012345678901@g.us';
    const memberJid = '5511999990011@s.whatsapp.net';
    const config = loadConfig({
      PIX_KEY: 'pix@teste.com',
      EXPECTED_AMOUNT: '15.00',
      RECIPIENT_NAME: 'Joao da Silva',
      GROUP_JID: groupJid,
      TURSO_URL: ':memory:',
    });
    const now = new Date('2026-12-08T15:00:00Z');
    const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

    // Cenário 1: falha 2x e acerta na 3ª tentativa (2ª tentativa extra)
    const delaysSuccess = [];
    let calls = 0;
    const sent1 = [];
    const resSuccess = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: memberJid, id: 'retry-ok' },
        pushName: 'Julia',
        message: { imageMessage: { caption: '!pagar', mimetype: 'image/jpeg' } },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage: async (jid, payload) => {
        sent1.push({ jid, payload });
        return { key: { id: `s-${sent1.length}` } };
      },
      downloadImage: async () => Buffer.from('img'),
      validateReceipt: async () => {
        calls += 1;
        if (calls < 3) {
          const err = new Error('Resource exhausted');
          err.status = 429;
          throw err;
        }
        return {
          valid: true,
          code: 'OK',
          reason: null,
          receipt: {
            valor: 15,
            data: '2026-12-08',
            destinatario: 'Joao da Silva',
            id_transacao: 'ERETRY001',
          },
        };
      },
      sleep: async (ms) => {
        delaysSuccess.push(ms);
      },
      now,
      logger: silentLogger,
    });
    assert.equal(resSuccess.status, 'RECORDED');
    assert.equal(calls, 3);
    assert.deepEqual(delaysSuccess, [5000, 10000]);

    // Cenário 2: falha todas as 3 tentativas -> envia mensagem clara de limite temporário
    const delaysFail = [];
    let failCalls = 0;
    const sent2 = [];
    const resFail = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: memberJid, id: 'retry-fail' },
        pushName: 'Julia',
        message: { imageMessage: { caption: '!pagar', mimetype: 'image/jpeg' } },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage: async (jid, payload) => {
        sent2.push({ jid, payload });
        return { key: { id: `f-${sent2.length}` } };
      },
      downloadImage: async () => Buffer.from('img'),
      validateReceipt: async () => {
        failCalls += 1;
        const err = new Error('Too Many Requests');
        err.status = 429;
        throw err;
      },
      sleep: async (ms) => {
        delaysFail.push(ms);
      },
      now,
      logger: silentLogger,
    });
    assert.equal(resFail.status, 'GEMINI_ERROR');
    assert.equal(failCalls, 3);
    assert.deepEqual(delaysFail, [5000, 10000]);
    assert.match(sent2.at(-1).payload.text, /Limite temporário da IA atingido/i);
  } finally {
    db.close();
  }
});

test('GET /exportar-csv: protege por EXPORT_TOKEN e gera CSV com ; e UTF-8 BOM', async () => {
  const db = await createDatabase({ url: ':memory:' });
  await db.upsertMember({ jid: '5511999990001@s.whatsapp.net', name: 'José Ação' });
  await db.upsertMember({ jid: '5511999990002@s.whatsapp.net', name: 'Maria; Silva' });
  await db.recordCascadingPayment({
    memberJid: '5511999990001@s.whatsapp.net',
    currentMonth: '2026-12',
    monthlyFee: 15,
    amount: 20,
    paymentDate: '2026-12-08',
    recipient: 'Joao da Silva',
    transactionId: 'ECSV0001',
  });

  let activeToken = 'segredo-super-123';
  const server = startHealthServer(
    0,
    { info: () => {}, error: () => {} },
    { getDb: () => db, getExportToken: () => activeToken },
  );
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  try {
    // Sem token -> 401
    const noToken = await httpGet(port, '/exportar-csv');
    assert.equal(noToken.statusCode, 401);

    // Token inválido -> 401
    const wrongToken = await httpGet(port, '/exportar-csv?token=errado');
    assert.equal(wrongToken.statusCode, 401);

    // Token válido -> 200 com UTF-8 BOM, ; e dados de membros/créditos/pagamentos
    const okRes = await httpGet(port, '/exportar-csv?token=segredo-super-123');
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.charCodeAt(0), 0xfeff);
    assert.match(okRes.body, /Nome;JID;Ativo;Crédito Acumulado \(R\$\);Mês Referência;Status;/);
    assert.match(okRes.body, /José Ação;5511999990001@s\.whatsapp\.net;Sim;5,00;2026-12;Pago;15,00;2026-12-08;Joao da Silva;ECSV0001;/);
    assert.match(okRes.body, /"Maria; Silva";5511999990002@s\.whatsapp\.net;Sim;0,00;;Sem pagamento;/);

    // Sem EXPORT_TOKEN configurado -> 503
    activeToken = '';
    const unconfigured = await httpGet(port, '/exportar-csv?token=qualquer');
    assert.equal(unconfigured.statusCode, 503);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

test('runSeed2026Once: define Tiago e Gabriel (sem Cleiton), quita 12 meses de 2026, roda 1x e preserva baileys_auth', async () => {
  const db = await createDatabase({ url: ':memory:' });
  try {
    // 1) Sessão do Baileys existente (NÃO pode ser alterada)
    const auth = await useTursoAuthState(db.client);
    const originalPubKey = Buffer.from(auth.state.creds.noiseKey.public);
    await auth.saveCreds();

    // 2) Membros antigos/testes
    const oldTestJid = '5511888880000@s.whatsapp.net';
    await db.upsertMember({ jid: oldTestJid, name: 'Usuario Teste Antigo' });
    await db.recordPayment({
      memberJid: oldTestJid,
      monthYear: '2026-01',
      amount: 10,
      recipient: 'Teste',
      transactionId: 'EOLDTEST1',
    });

    const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

    // 3) Executa carga única
    const firstRun = await runSeed2026Once(
      db,
      {
        expectedAmount: 15,
        recipientName: 'Titular',
      },
      silentLogger,
    );
    assert.equal(firstRun.applied, true);
    assert.equal(firstRun.monthsCount, 12);

    // Apenas Tiago e Gabriel existem (Cleiton não é inserido)
    const summaryDec = await db.getMonthlySummary('2026-12');
    assert.equal(summaryDec.length, 2);
    assert.deepEqual(
      summaryDec.map((m) => m.name).sort(),
      ['Gabriel Anhaia Drabecki', 'Tiago José Hammes'],
    );
    assert.equal(await db.findMemberByIdentifier(oldTestJid), null);

    // Todos os 12 meses de 2026 estão pagos para os 2
    for (const member of summaryDec) {
      const paidMonths = await db.getPaidMonthsForMember(member.jid);
      assert.deepEqual(paidMonths, MONTHS_2026);
    }

    // Tabela baileys_auth intacta
    const authAfter = await useTursoAuthState(db.client);
    assert.deepEqual(Buffer.from(authAfter.state.creds.noiseKey.public), originalPubKey);

    // 4) Segunda execução é bloqueada pela trava em app_migrations
    const secondRun = await runSeed2026Once(db, {}, silentLogger);
    assert.equal(secondRun.applied, false);
    assert.equal(secondRun.reason, 'ALREADY_APPLIED');

    // 5) Quando Tiago interagir com seu JID real do WhatsApp, herda os 12 meses pagos automaticamente
    const tiagoRealJid = '5541999990002@s.whatsapp.net';
    const linkedTiago = await db.upsertMember({
      jid: tiagoRealJid,
      name: 'Tiago',
      active: 1,
    });
    assert.equal(linkedTiago.jid, tiagoRealJid);
    assert.equal(linkedTiago.name, 'Tiago José Hammes');
    assert.deepEqual(await db.getPaidMonthsForMember(tiagoRealJid), MONTHS_2026);
    assert.equal(await db.findMemberByIdentifier('seed-tiago-jose-hammes@local'), null);
  } finally {
    db.close();
  }
});

test('runFix2026Once: remove 2026-12 de todos, exclui Cleiton, roda 1x e preserva baileys_auth', async () => {
  const db = await createDatabase({ url: ':memory:' });
  try {
    // 1) Sessão do Baileys (deve ficar intacta)
    const auth = await useTursoAuthState(db.client);
    const originalPubKey = Buffer.from(auth.state.creds.noiseKey.public);
    await auth.saveCreds();

    const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
    const cleitonJid = '5541999990001@s.whatsapp.net';

    // Aplica o seed anterior (Tiago e Gabriel + 12 meses de 2026) e simula Cleiton presente
    await runSeed2026Once(db, { expectedAmount: 15 }, silentLogger);
    await db.upsertMember({ jid: cleitonJid, name: 'Cleiton Jhonatan Hammes' });
    await db.recordPayment({
      memberJid: cleitonJid,
      monthYear: '2026-12',
      amount: 15,
      recipient: 'Titular',
      transactionId: 'ECLEITON12',
    });

    // Aplica o ajuste único
    const fix1 = await runFix2026Once(db, { adminJid: cleitonJid }, silentLogger);
    assert.equal(fix1.applied, true);
    assert.deepEqual(fix1.removedMemberJids, [cleitonJid]);

    // Cleiton foi removido junto com seus pagamentos
    assert.equal(await db.findMemberByIdentifier(cleitonJid), null);
    assert.deepEqual(await db.getPaidMonthsForMember(cleitonJid), []);

    // Restam apenas Tiago e Gabriel, pendentes em 2026-12 e pagos de 2026-01 a 2026-11
    const summaryDec = await db.getMonthlySummary('2026-12');
    assert.equal(summaryDec.length, 2);
    assert.deepEqual(
      summaryDec.map((m) => m.name).sort(),
      ['Gabriel Anhaia Drabecki', 'Tiago José Hammes'],
    );
    for (const member of summaryDec) {
      assert.equal(member.paid, false);
      const paidMonths = await db.getPaidMonthsForMember(member.jid);
      assert.equal(paidMonths.length, 11);
      assert.equal(paidMonths.includes('2026-12'), false);
      assert.equal(paidMonths[0], '2026-01');
      assert.equal(paidMonths[10], '2026-11');
    }

    // baileys_auth preservada
    const authAfter = await useTursoAuthState(db.client);
    assert.deepEqual(Buffer.from(authAfter.state.creds.noiseKey.public), originalPubKey);

    // Segunda execução não roda novamente
    const fix2 = await runFix2026Once(db, { adminJid: cleitonJid }, silentLogger);
    assert.equal(fix2.applied, false);
    assert.equal(fix2.reason, 'ALREADY_APPLIED');
  } finally {
    db.close();
  }
});

test('runAdjust2026PaymentsOnce: Gabriel (jan-out pagos, nov-dez pendentes) e Tiago (jan-nov pagos, dez pendente)', async () => {
  const db = await createDatabase({ url: ':memory:' });
  try {
    const auth = await useTursoAuthState(db.client);
    const originalPubKey = Buffer.from(auth.state.creds.noiseKey.public);
    await auth.saveCreds();

    const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
    const gabrielJid = '5541999990003@s.whatsapp.net';
    const tiagoJid = '5541999990002@s.whatsapp.net';

    // Simula estado anterior onde ambos tinham nov/dez marcados como pagos
    await db.upsertMember({ jid: gabrielJid, name: 'Gabriel Anhaia Drabecki' });
    await db.upsertMember({ jid: tiagoJid, name: 'Tiago José Hammes' });
    await db.recordPayment({
      memberJid: gabrielJid,
      monthYear: '2026-11',
      amount: 15,
      recipient: 'Cleiton',
      transactionId: 'EOLDGAB11',
    });
    await db.recordPayment({
      memberJid: gabrielJid,
      monthYear: '2026-12',
      amount: 15,
      recipient: 'Cleiton',
      transactionId: 'EOLDGAB12',
    });
    await db.recordPayment({
      memberJid: tiagoJid,
      monthYear: '2026-12',
      amount: 15,
      recipient: 'Cleiton',
      transactionId: 'EOLDTIA12',
    });

    const first = await runAdjust2026PaymentsOnce(
      db,
      { expectedAmount: 15, recipientName: 'Cleiton Jhonatan Hammes' },
      silentLogger,
    );
    assert.equal(first.applied, true);

    // Gabriel: 2026-01 a 2026-10 PAGOS; 2026-11 e 2026-12 PENDENTES
    const gabrielPaid = await db.getPaidMonthsForMember(gabrielJid);
    assert.deepEqual(gabrielPaid, [
      '2026-01', '2026-02', '2026-03', '2026-04', '2026-05',
      '2026-06', '2026-07', '2026-08', '2026-09', '2026-10',
    ]);
    assert.equal((await db.getMemberStatus(gabrielJid, '2026-11')).paid, false);
    assert.equal((await db.getMemberStatus(gabrielJid, '2026-12')).paid, false);

    // Tiago: 2026-01 a 2026-11 PAGOS; 2026-12 PENDENTE
    const tiagoPaid = await db.getPaidMonthsForMember(tiagoJid);
    assert.deepEqual(tiagoPaid, [
      '2026-01', '2026-02', '2026-03', '2026-04', '2026-05',
      '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11',
    ]);
    assert.equal((await db.getMemberStatus(tiagoJid, '2026-11')).paid, true);
    assert.equal((await db.getMemberStatus(tiagoJid, '2026-12')).paid, false);

    // baileys_auth intacta
    const authAfter = await useTursoAuthState(db.client);
    assert.deepEqual(Buffer.from(authAfter.state.creds.noiseKey.public), originalPubKey);

    // Segunda execução bloqueada pela trava
    const second = await runAdjust2026PaymentsOnce(db, { expectedAmount: 15 }, silentLogger);
    assert.equal(second.applied, false);
    assert.equal(second.reason, 'ALREADY_APPLIED');
  } finally {
    db.close();
  }
});

test('runPurgeCleitonOnce: remove qualquer variação de Cleiton (LIKE %cleiton%), preserva baileys_auth e não recria admin isento', async () => {
  const db = await createDatabase({ url: ':memory:' });
  try {
    const auth = await useTursoAuthState(db.client);
    const originalPubKey = Buffer.from(auth.state.creds.noiseKey.public);
    await auth.saveCreds();

    const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
    const cleitonJid1 = '5541999990001@s.whatsapp.net';
    const cleitonJid2 = 'seed-cleiton-jhonatan-hammes@local';
    const tiagoJid = '5541999990002@s.whatsapp.net';

    await db.upsertMember({ jid: cleitonJid1, name: '  CLEITON Jhonatan Hammes  ' });
    await db.upsertMember({ jid: cleitonJid2, name: 'cleiton' });
    await db.upsertMember({ jid: tiagoJid, name: 'Tiago José Hammes' });

    await db.recordPayment({
      memberJid: cleitonJid1,
      monthYear: '2026-10',
      amount: 15,
      recipient: 'Titular',
      transactionId: 'ECLEI10',
    });
    await db.recordPayment({
      memberJid: tiagoJid,
      monthYear: '2026-10',
      amount: 15,
      recipient: 'Titular',
      transactionId: 'ETIA10',
    });

    const res1 = await runPurgeCleitonOnce(db, silentLogger);
    assert.equal(res1.applied, true);
    assert.equal(res1.deletedMembers, 2);
    assert.equal(res1.deletedPayments, 1);

    assert.equal(await db.findMemberByIdentifier(cleitonJid1), null);
    assert.equal(await db.findMemberByIdentifier(cleitonJid2), null);
    assert.deepEqual(await db.getPaidMonthsForMember(cleitonJid1), []);

    // Tiago e seus pagamentos permanecem intactos
    assert.equal((await db.findMemberByIdentifier(tiagoJid))?.name, 'Tiago José Hammes');
    assert.deepEqual(await db.getPaidMonthsForMember(tiagoJid), ['2026-10']);

    // baileys_auth intacta
    const authAfter = await useTursoAuthState(db.client);
    assert.deepEqual(Buffer.from(authAfter.state.creds.noiseKey.public), originalPubKey);

    // Trava impede segunda execução
    const res2 = await runPurgeCleitonOnce(db, silentLogger);
    assert.equal(res2.applied, false);
    assert.equal(res2.reason, 'ALREADY_APPLIED');

    // Admin isento (ADMIN_EXEMPT=true) rodando !resumo não recria o admin em members
    const groupJid = '120363012345678901@g.us';
    const config = loadConfig({
      PIX_KEY: 'pix@teste.com',
      EXPECTED_AMOUNT: '15',
      RECIPIENT_NAME: 'Titular',
      GROUP_JID: groupJid,
      ADMIN_JID: cleitonJid1,
      ADMIN_EXEMPT: 'true',
      TURSO_URL: ':memory:',
    });
    const sent = [];
    const resumoRes = await handleGroupMessage({
      msg: {
        key: { remoteJid: groupJid, participant: cleitonJid1, id: 'adm-resumo' },
        pushName: 'Cleiton Jhonatan Hammes',
        message: { conversation: '!resumo' },
      },
      sock: { user: { id: '5511000000000@s.whatsapp.net' } },
      db,
      config,
      sendMessage: async (jid, payload) => {
        sent.push({ jid, payload });
        return { key: { id: `s-${sent.length}` } };
      },
      downloadImage: async () => Buffer.alloc(0),
      getExcludeJids: () => [cleitonJid1],
      now: new Date('2026-12-08T15:00:00Z'),
    });
    assert.equal(resumoRes.status, 'OK');
    assert.equal(await db.findMemberByIdentifier(cleitonJid1), null);
  } finally {
    db.close();
  }
});

