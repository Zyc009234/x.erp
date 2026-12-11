import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('#243 维修优化 4 前端静态检查：模板/附件列/打印单位列/分享礼貌文案/去初始领料与按钮上移/来源单带入', () => {
  // 2. 从销售/工程单带入售后商品
  assert.ok(html.includes('id="rpFromSrc"'));
  assert.ok(html.includes('从销售 / 工程单带入售后商品'));
  // 1. 新建工单同步新增客户勾选框
  assert.ok(html.includes('id="rpSaveCust"'));
  // 4. 打印模板增加维修工单
  assert.match(html, /repair:\{name:'维修工单'/);
  assert.ok(html.includes("if (kind === 'repair')"));
  assert.ok(html.includes("if(kind==='repair')return"));
  // 5. 列表页尾部单据附件列
  assert.ok(html.includes("repairList:'repairOrders'"));
  // 7. 打印维修工单表格增加单位列
  assert.ok(html.includes('<th>收费项目</th><th>单位</th><th>数量</th>'));
  // 8. 分享客户进度带基本信息与礼貌用语
  assert.ok(html.includes('您的维修工单进度已更新，基本信息如下：'));
  assert.ok(html.includes('感谢您的信任与支持，如有疑问欢迎随时联系我们！'));
  // 9. 新建工单去掉初始领用配件，详情页追加领料移到配件领料清单标题右侧
  assert.ok(!html.includes('初始领用配件（选填，保存直接扣库）'));
  const lineHead = html.slice(html.indexOf('<b>配件领料清单</b>'), html.indexOf('<b>配件领料清单</b>') + 420);
  assert.ok(lineHead.includes('id="rpAddPart"'), '+ 追加领料配件应在配件领料清单右侧');
});

test('#243 维修优化 4 后端端到端：新建同步新增客户、作废联动取消缺料采购单、公开进度页本地时间格式', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rep4-'));
  const port = 19650 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1', TZ: 'Asia/Shanghai' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  const req = async (m, p, body, tok) => {
    const r = await fetch(base + p, {
      method: m,
      headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  try {
    for (let i = 0; i < 40; i++) {
      try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    const tok = (await req('POST', '/api/login', { username: 'admin', password: 'admin123' })).json.token;
    await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'repairs'] }, tok);
    const sup = (await req('POST', '/api/suppliers', { name: '配件供应商', contact: '王', phone: '13900001111' }, tok)).json;
    assert.ok(sup.id);
    const part = (await req('POST', '/api/products', { sku: 'PT-1', name: '主板电容', unit: '颗', cost: 5, price: 20, stock: 0 }, tok)).json;

    // 1. 新建维修工单勾选 saveToCustomers，自动新增客户并关联 customerId
    const cr = await req('POST', '/api/repairs', {
      deviceName: '监控主机', deviceModel: 'DS-7808', customerName: '深耀科技', phone: '13631561638',
      faultDesc: '不开机', saveToCustomers: true, sourceRef: '销售单 SO-TEST-1'
    }, tok);
    assert.equal(cr.status, 200);
    assert.ok(cr.json.customerId, 'should auto-create and link customer');
    assert.equal(cr.json.sourceRef, '销售单 SO-TEST-1');
    const data1 = (await req('GET', '/api/data', undefined, tok)).json.data;
    assert.ok(data1.customers.some(c => c.id === cr.json.customerId && c.name === '深耀科技'));

    // 3. 追加缺料配件自动生成采购单，然后作废维修单 → 采购单自动联动取消
    const upd = await req('PUT', `/api/repairs/${cr.json.id}`, {
      autoPurchaseOnLack: true,
      addParts: [{ productId: part.id, qty: 2, price: 20, warranty: '一年' }]
    }, tok);
    assert.equal(upd.status, 200);
    assert.ok(upd.json.autoPurchaseId, 'should create auto PO on shortage');
    const poId = upd.json.autoPurchaseId;

    // 6. 公开分享进度页包含本地时间格式与客户端时区脚本
    const pub = await req('GET', `/api/public/repair/${cr.json.shareToken}`, undefined, '');
    assert.equal(pub.status, 200);
    assert.ok(pub.text.includes('data-iso="'), 'public progress page should include data-iso for local timezone formatting');
    assert.ok(pub.text.includes('new Date(v)'));

    // 作废工单联动取消缺料采购单
    const vd = await req('POST', `/api/repairs/${cr.json.id}/void`, { reason: '客户取消维修' }, tok);
    assert.equal(vd.status, 200);
    assert.equal(vd.json.status, '已作废');
    const data2 = (await req('GET', '/api/data', undefined, tok)).json.data;
    const po = data2.purchases.find(p => p.id === poId);
    assert.equal(po.status, '已作废', 'auto-generated shortage PO must be voided when repair order is voided');
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
