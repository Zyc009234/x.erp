import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { askAiHelper, createDeepSeekRelayHandler } = require('../src/ai-helper.js');
const { createRelayServer } = require('../deploy/ai-relay/server.js');

async function postJson(baseUrl, body, headers = {}) {
  const res = await fetch(`${baseUrl}/api/xerp-ai-help`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

test('AI relay: 401/403/429/200/400, restart persistence, cross-day reset & sanitized JSONL logs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-ai-relay-test-'));
  const usageFile = path.join(tmpDir, 'state', 'usage.json');
  const logFile = path.join(tmpDir, 'logs', 'access.jsonl');

  const SECRET_KEY = 'sk-test-secret-do-not-log-99999';
  const SECRET_TOKEN_OK = 'tok-basic-secret-aaa111';
  const SECRET_TOKEN_EXP = 'tok-expired-secret-bbb222';
  const SECRET_Q = '共享仓怎么开启？SECRET_QUESTION_MARKER';
  const SECRET_A = '进入仓库管理开启共享仓开关 SECRET_ANSWER_MARKER';

  let curDay = '2026-12-21';
  let curNow = Date.parse('2026-12-21T10:00:00Z');
  let deepSeekCalls = 0;

  const verifyCloudToken = async (tok) => {
    if (tok === SECRET_TOKEN_OK) {
      return { valid: true, account: { id: 'acct_basic_01', plan: 'basic', expires: Date.parse('2027-01-01T00:00:00Z') } };
    }
    if (tok === SECRET_TOKEN_EXP) {
      return { valid: true, account: { id: 'acct_exp_02', plan: 'plus', expires: Date.parse('2026-01-01T00:00:00Z') } };
    }
    return { valid: false, status: 401 };
  };

  const makeServer = () => createRelayServer({
    apiKey: SECRET_KEY,
    usageFile,
    logFile,
    tiers: { basic: 2, plus: 5, pro: 10 },
    todayFn: () => curDay,
    nowFn: () => curNow,
    verifyCloudToken,
    callModel: async () => {
      deepSeekCalls++;
      curNow += 15;
      return SECRET_A;
    },
  });

  // Instance 1
  const srv1 = makeServer();
  await new Promise((r) => srv1.listen(0, '127.0.0.1', r));
  const base1 = `http://127.0.0.1:${srv1.address().port}`;
  try {
    // /health reports persistence enabled
    const health = await (await fetch(`${base1}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.usagePersisted, true);
    assert.equal(health.logPersisted, true);

    // 1) Invalid JSON -> 400
    const rBad = await postJson(base1, '{bad-json');
    assert.equal(rBad.status, 400);

    // 2) Unauthenticated -> 401
    const r401 = await postJson(base1, { question: SECRET_Q });
    assert.equal(r401.status, 401);
    assert.equal(r401.data.code, 'cloud_required');

    // 3) Expired cloud account -> 403
    const r403 = await postJson(base1, { question: SECRET_Q }, { Authorization: `Bearer ${SECRET_TOKEN_EXP}` });
    assert.equal(r403.status, 403);
    assert.equal(r403.data.code, 'cloud_expired');

    // 4) Normal 200 (1st call of 2 daily limit)
    const r200a = await postJson(base1, { question: SECRET_Q }, { Authorization: `Bearer ${SECRET_TOKEN_OK}` });
    assert.equal(r200a.status, 200);
    assert.equal(r200a.data.remainingToday, 1);
    assert.equal(deepSeekCalls, 1);
    assert.equal(fs.existsSync(usageFile), true);
  } finally {
    await new Promise((r) => srv1.close(r));
  }

  // Instance 2 (simulating service restart): count MUST survive!
  const srv2 = makeServer();
  await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
  const base2 = `http://127.0.0.1:${srv2.address().port}`;
  try {
    // 5) 2nd call succeeds -> remainingToday 0
    const r200b = await postJson(base2, { question: SECRET_Q }, { Authorization: `Bearer ${SECRET_TOKEN_OK}` });
    assert.equal(r200b.status, 200);
    assert.equal(r200b.data.remainingToday, 0);
    assert.equal(deepSeekCalls, 2);

    // 6) 3rd call hits 429 rate limit (cannot bypass via restart!)
    const r429 = await postJson(base2, { question: SECRET_Q }, { Authorization: `Bearer ${SECRET_TOKEN_OK}` });
    assert.equal(r429.status, 429);
    assert.equal(r429.data.remainingToday, 0);
    assert.equal(deepSeekCalls, 2);

    // 7) Cross-day reset: advance date to 2026-12-22
    curDay = '2026-12-22';
    curNow = Date.parse('2026-12-22T01:00:00Z');
    const rNextDay = await postJson(base2, { question: SECRET_Q }, { Authorization: `Bearer ${SECRET_TOKEN_OK}` });
    assert.equal(rNextDay.status, 200);
    assert.equal(rNextDay.data.remainingToday, 1);
    assert.equal(deepSeekCalls, 3);
    const persisted = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
    assert.equal(persisted['acct:acct_basic_01'].date, '2026-12-22');
    assert.equal(persisted['acct:acct_basic_01'].count, 1);
  } finally {
    await new Promise((r) => srv2.close(r));
  }

  // 8) Verify sanitized JSONL logs: exact fields, zero secrets/question/answer
  const rawLog = fs.readFileSync(logFile, 'utf8');
  assert.ok(!rawLog.includes(SECRET_KEY), 'log must NEVER contain API key');
  assert.ok(!rawLog.includes(SECRET_TOKEN_OK), 'log must NEVER contain bearer token');
  assert.ok(!rawLog.includes(SECRET_TOKEN_EXP), 'log must NEVER contain expired token');
  assert.ok(!rawLog.includes('SECRET_QUESTION_MARKER'), 'log must NEVER contain question text');
  assert.ok(!rawLog.includes('SECRET_ANSWER_MARKER'), 'log must NEVER contain answer text');

  const lines = rawLog.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 7);
  const statuses = lines.map((x) => x.status);
  assert.deepEqual(statuses, [400, 401, 403, 200, 200, 429, 200]);
  assert.equal(lines[2].accountId, 'acct_exp_02');
  assert.equal(lines[2].plan, 'plus');
  assert.equal(lines[2].calledDeepSeek, false);
  assert.equal(lines[3].accountId, 'acct_basic_01');
  assert.equal(lines[3].plan, 'basic');
  assert.equal(lines[3].calledDeepSeek, true);
  assert.equal(lines[5].calledDeepSeek, false);
  for (const row of lines) {
    assert.deepEqual(Object.keys(row).sort(), ['accountId', 'calledDeepSeek', 'code', 'durationMs', 'plan', 'status', 'ts']);
  }

  // Check usage.json also has no secrets
  const rawUsage = fs.readFileSync(usageFile, 'utf8');
  assert.ok(!rawUsage.includes(SECRET_KEY));
  assert.ok(!rawUsage.includes(SECRET_TOKEN_OK));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('AI relay: concurrent atomic writes do not corrupt usage.json or leave .tmp files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-ai-concurrent-'));
  const usageFile = path.join(tmpDir, 'usage.json');
  const handler = createDeepSeekRelayHandler({
    apiKey: 'sk-test-concurrent',
    usageFile,
    tiers: { pro: 50 },
    todayFn: () => '2026-12-21',
    verifyCloudToken: async (tok) => ({
      valid: true,
      account: { id: tok.replace('tok_', 'user_'), plan: 'pro', expires: Date.now() + 86400000 },
    }),
    callModel: async () => {
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 15)));
      return 'ok';
    },
  });

  const jobs = [];
  for (let i = 0; i < 10; i++) {
    const tok = `tok_${i % 3}`;
    jobs.push(handler({ question: '多门店共享仓怎么开启' }, { authorization: `Bearer ${tok}` }));
  }
  const results = await Promise.all(jobs);
  assert.equal(results.filter((r) => r.status === 200).length, 10);

  const saved = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
  const total = Object.values(saved).reduce((s, v) => s + v.count, 0);
  assert.equal(total, 10);
  const leftoverTmps = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'));
  assert.equal(leftoverTmps.length, 0);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Local KB and BYOK paths remain unaffected', async () => {
  // Local mode: completely free, no cloud call
  const localRes = await askAiHelper({
    question: '共享仓怎么开启',
    config: { mode: 'local' },
    today: '2026-12-21',
  });
  assert.equal(localRes.ok, true);
  assert.equal(localRes.mode, 'local');
  assert.ok(localRes.answer.includes('共享仓'));

  // BYOK mode: uses user's own HTTPS baseUrl + key
  let byokCalled = false;
  const byokRes = await askAiHelper({
    question: '共享仓怎么开启',
    config: { mode: 'byok', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-user-own-key', model: 'gpt-4o-mini' },
    today: '2026-12-21',
    fetchImpl: async () => {
      byokCalled = true;
      return 'BYOK 回复：进入仓库管理开启共享仓。';
    },
  });
  assert.equal(byokCalled, true);
  assert.equal(byokRes.ok, true);
  assert.equal(byokRes.mode, 'byok');
  assert.ok(byokRes.answer.includes('BYOK 回复'));
});
