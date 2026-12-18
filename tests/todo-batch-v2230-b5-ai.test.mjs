import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { start, root } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const AI = require('../src/ai-helper.js');
const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#49 unit: local KB retrieval, write/business-data guardrail, off-topic refusal, cloud rate-limit & BYOK fallback', async () => {
  // 1) Local KB matches core topics accurately
  const r1 = await AI.askAiHelper({ question: '针式打印模糊而且客户签收没地方签字怎么办？', config: { mode: 'local' }, today: '2026-12-17' });
  assert.equal(r1.ok, true);
  assert.equal(r1.mode, 'local');
  assert.match(r1.answer, /黑体|签字栏|198mm/);
  assert.ok(r1.actions.length >= 1);

  const r2 = await AI.askAiHelper({ question: '菲律宾员工怎么发7天周薪和菲币？', config: { mode: 'local' }, today: '2026-12-17' });
  assert.equal(r2.ok, true);
  assert.match(r2.answer, /菲律宾|PHP|周结/);

  const r3 = await AI.askAiHelper({ question: '维修工单的工时费和上门费在哪里对账？', config: { mode: 'local' }, today: '2026-12-17' });
  assert.equal(r3.ok, true);
  assert.match(r3.answer, /应收账款|往来对账/);

  // 2) Write & private-business-data guardrail blocks mutation/account queries
  for (const badQ of ['帮我删除销售单 SO001', '帮我修改商品库存为 500', '查一下张三客户欠多少钱']) {
    const g = await AI.askAiHelper({ question: badQ, config: { mode: 'cloud' }, today: '2026-12-17' });
    assert.equal(g.ok, true);
    assert.equal(g.refused, true);
    assert.equal(g.reason, 'guardrail_no_write');
  }

  // 3) Off-topic refusal (zero cloud calls)
  let cloudCalled = false;
  const off = await AI.askAiHelper({
    question: '帮我写一首关于春天的五言绝句',
    config: { mode: 'cloud' },
    today: '2026-12-17',
    fetchImpl: async () => { cloudCalled = true; return 'x'; },
  });
  assert.equal(off.refused, true);
  assert.equal(off.reason, 'off_topic');
  assert.equal(cloudCalled, false);

  // 4) Cloud RAG rate-limit falls back cleanly to local KB
  const limited = await AI.askAiHelper({
    question: 'Excel 导入入库单怎么填运费？',
    config: { mode: 'cloud', dailyLimit: 5 },
    usage: { date: '2026-12-17', count: 5 },
    today: '2026-12-17',
  });
  assert.equal(limited.ok, true);
  assert.equal(limited.mode, 'local');
  assert.equal(limited.fallback, 'rate_limited');
  assert.match(limited.answer, /到岸成本/);

  // 5) Cloud RAG success consumes quota and returns cloud answer
  const cloudOk = await AI.askAiHelper({
    question: 'Excel 导入入库单怎么填运费？',
    config: { mode: 'cloud', dailyLimit: 5 },
    usage: { date: '2026-12-17', count: 2 },
    today: '2026-12-17',
    fetchImpl: async () => '云端整理：请在导入模板填写运费列，预览核对到岸成本后确认导入。',
  });
  assert.equal(cloudOk.mode, 'cloud');
  assert.equal(cloudOk.consumedCloudQuota, true);
  assert.equal(cloudOk.remainingToday, 2);

  // 6) BYOK error automatically falls back to local KB
  const byokFallback = await AI.askAiHelper({
    question: '1688 价格监控怎么用？',
    config: { mode: 'byok', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test-123' },
    today: '2026-12-17',
    fetchImpl: async () => { throw new Error('network down'); },
  });
  assert.equal(byokFallback.ok, true);
  assert.equal(byokFallback.mode, 'local');
  assert.equal(byokFallback.fallback, 'byok_error');
  assert.match(byokFallback.answer, /1688/);
});

test('#49 API & security: /api/ai-helper/ask & /config never leak API key to /api/data or non-admin', async t => {
  const h = await start();
  t.after(() => h.close());

  // Admin configures BYOK key
  const saved = await h.ok('PUT', '/api/ai-helper/config', {
    mode: 'byok',
    dailyLimit: 25,
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    apiKey: 'sk-super-secret-do-not-leak',
  });
  assert.equal(saved.hasApiKey, true);
  assert.equal(saved.apiKey, undefined);

  // GET /api/ai-helper/config never returns plaintext apiKey
  const cfg = await h.ok('GET', '/api/ai-helper/config');
  assert.equal(cfg.hasApiKey, true);
  assert.equal(cfg.apiKey, undefined);

  // /api/data NEVER contains apiKey or aiHelperConfig
  const d = await h.ok('GET', '/api/data');
  assert.ok(!JSON.stringify(d).includes('sk-super-secret-do-not-leak'));

  // Non-admin cannot PUT /api/ai-helper/config (403)
  const roles = await h.ok('GET', '/api/roles');
  const nonAdminRole = roles.find(r => r.name !== '管理员') || roles[0];
  await h.ok('POST', '/api/users', { username: 'staff_ai', name: '普通员工', password: 'Password1!', roleId: nonAdminRole.id });
  const staffTok = (await h.ok('POST', '/api/login', { username: 'staff_ai', password: 'Password1!' })).token;
  const forbid = await fetch(h.base + '/api/ai-helper/config', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + staffTok },
    body: JSON.stringify({ mode: 'local' }),
  });
  assert.equal(forbid.status, 403);

  // Switch back to local mode and test /api/ai-helper/ask end-to-end
  await h.ok('PUT', '/api/ai-helper/config', { mode: 'local' });
  const ans = await h.ok('POST', '/api/ai-helper/ask', { question: '出入库单作废后怎么复制重开？' });
  assert.equal(ans.ok, true);
  assert.equal(ans.mode, 'local');
  assert.match(ans.answer, /复制重开/);

  // Frontend wiring verified
  assert.match(HTML, /data-act="openAiHelper"/);
  assert.match(HTML, /x\.erp AI 使用助手/);
  assert.match(HTML, /\/api\/ai-helper\/ask/);
});
