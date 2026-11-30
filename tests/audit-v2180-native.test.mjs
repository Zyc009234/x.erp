import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const javaHome = process.env.XERP_JAVA_HOME || process.env.JAVA_HOME;
const bin = name => javaHome ? path.join(javaHome, 'bin', name + (process.platform === 'win32' ? '.exe' : '')) : name;
function javaTest(t, sources, main, body) {
  if (spawnSync(bin('javac'), ['-version']).status !== 0) { t.skip('JDK 不可用；设置 JAVA_HOME 或 XERP_JAVA_HOME 可运行原生逻辑回归'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-java-audit218-'));
  try {
    const harness = path.join(dir, main + '.java'); fs.writeFileSync(harness, body);
    const compile = spawnSync(bin('javac'), ['-encoding', 'UTF-8', '-d', dir, ...sources.map(p => path.join(ROOT, p)), harness], { encoding: 'utf8' });
    assert.equal(compile.status, 0, compile.stdout + compile.stderr);
    const run = spawnSync(bin('java'), ['-cp', dir, main], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('#11 收款通知过滤实际 Java 逻辑：聊天、付款、伪装标题均不作为到账线索', t => {
  javaTest(t, ['payrelay/src/com/xerp/payrelay/ReceiptNotice.java'], 'ReceiptHarness', `
import com.xerp.payrelay.ReceiptNotice;
public class ReceiptHarness {
  static void expect(long got, long want) { if (got != want) throw new AssertionError(got + " != " + want); }
  public static void main(String[] args) {
    expect(ReceiptNotice.cents("wechat", "朋友", "到账 10.01元", true), 0);
    expect(ReceiptNotice.cents("wechat", "微信支付", "收款到账 10.01元", true), 0);
    expect(ReceiptNotice.cents("wechat", "朋友", "收款到账 10.01元", false), 0);
    expect(ReceiptNotice.cents("wechat", "微信支付", "支付成功 10.01元", false), 0);
    expect(ReceiptNotice.cents("wechat", "微信支付", "收款码 ¥10.01", false), 0);
    expect(ReceiptNotice.cents("wechat", "微信支付", "收款到账 10.01元", false), 1001);
    expect(ReceiptNotice.cents("alipay", "支付宝", "收款到账 ￥30.03", false), 3003);
  }
}`);
});
