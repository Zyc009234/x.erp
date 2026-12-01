'use strict';
// Decimal input is converted through integer ratios; never add tax with binary floats.
function decimal(v, places = 6) {
  const s = String(v ?? 0);
  if (!/^-?\d+(?:\.\d{1,6})?$/.test(s)) throw new Error('金额或数量格式错误（最多六位小数）');
  const negative = s.startsWith('-'), [a, b = ''] = s.replace(/^-/, '').split('.');
  return BigInt(negative ? -1 : 1) * (BigInt(a) * 10n ** BigInt(places) + BigInt(b.padEnd(places, '0')));
}
const div = (n, d) => n < 0n ? -div(-n, d) : (n + d / 2n) / d;
function safe(n) { const v = Number(n); if (!Number.isSafeInteger(v)) throw new Error('金额超出安全范围'); return v; }
const cents = v => safe(div(decimal(v), 10000n));
function split(total, weights) {
  if (!Number.isSafeInteger(total) || total < 0 || weights.some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('分摊金额错误');
  const sum = weights.reduce((a,b) => a+BigInt(b),0n); if (!sum) { if(total) throw new Error('无分摊基数'); return weights.map(()=>0); }
  const rows = weights.map((w,i)=>({i,n:BigInt(total)*BigInt(w)/sum,r:BigInt(total)*BigInt(w)%sum}));
  let left = BigInt(total)-rows.reduce((a,r)=>a+r.n,0n);
  for(const r of [...rows].sort((a,b)=>a.r===b.r?a.i-b.i:a.r>b.r?-1:1)) {if(left--<=0n)break;r.n++;}
  return rows.map(r=>safe(r.n));
}
function rate(v) { if(v == null || v === '') return null; const b=decimal(v,6); if(b<0n||b>100000000n||b%10000n)throw new Error('税率须为 0～100，最多两位小数');return safe(b/10000n); }
const grossUnit = (v, mode, r) => safe(mode === 'exclusive' && r != null ? div(decimal(v)*BigInt(10000+r),10000n) : decimal(v)) / 1e6;
const amount = (qty, price) => safe(div(decimal(qty)*decimal(price),10000000000n));
function parts(gross, r, deductible = false, category = 'normal') {
  const net = r == null ? null : safe(div(BigInt(gross)*10000n,BigInt(10000+r)));
  const tax = net == null ? null : gross-net;
  return {version:1,category,rateBps:r,grossCents:gross,netCents:net,taxCents:tax,deductible:!!deductible,deductibleCents:deductible && tax != null ? tax : 0,inventoryCents:gross-(deductible && tax != null ? tax : 0)};
}
const portion = (amountCents, qty, total) => safe(div(BigInt(amountCents)*decimal(qty),decimal(total)));
module.exports = { decimal, div, safe, cents, split, rate, grossUnit, amount, parts, portion };
