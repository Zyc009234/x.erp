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
const grossMicros = (v, mode, r) => mode === 'exclusive' && r != null ? div(decimal(v)*BigInt(10000+r),10000n) : decimal(v);
const grossUnit = (v, mode, r) => safe(grossMicros(v,mode,r)) / 1e6;
const amount = (qty, price) => safe(div(decimal(qty)*decimal(price),10000000000n));
function parts(gross, r, deductible = false, category = 'normal') {
  const net = r == null ? null : safe(div(BigInt(gross)*10000n,BigInt(10000+r)));
  const tax = net == null ? null : gross-net;
  return {version:1,category,rateBps:r,grossCents:gross,netCents:net,taxCents:tax,deductible:!!deductible,deductibleCents:deductible && tax != null ? tax : 0,inventoryCents:gross-(deductible && tax != null ? tax : 0)};
}
const portion = (amountCents, qty, total) => safe(div(BigInt(amountCents)*decimal(qty),decimal(total)));
// unitQty stores base-unit lines without unit/rate/uqty. A partial packaging
// snapshot must not silently become a base-unit quote.
function snapshotRate(line) {
  if (!line) return null;
  if (line.rate == null) return !line.unit && line.uqty == null ? 1 : null;
  if (line.rate !== 1 && (!line.unit || !(line.uqty > 0))) return null;
  return Number.isFinite(line.rate) && line.rate > 0 ? line.rate : null;
}

function stockContractGrossUnit(line, sourceItems) {
  const tax = line?.tax;
  const target = snapshotRate(line);
  if (!target || line.bundleProductId || !tax || tax.inputPrice == null || tax.inputPrice === '' ||
      !['inclusive','exclusive'].includes(tax.inputMode) || !Number.isInteger(tax.rateBps)) return null;
  let rate = tax.inputUnitRate;
  if (!Object.hasOwn(tax, 'inputUnitRate')) {
    const id = line.sourceLineId || line.purchaseLineId;
    const matches = id ? (sourceItems || []).filter(i => i.lineId === id) : [];
    const source = id ? (matches.length === 1 ? matches[0] : null) :
      (Number.isInteger(line.sourceLine) ? sourceItems?.[line.sourceLine] : null);
    if (!source || source.productId !== line.productId || !source.tax ||
        source.tax.inputMode !== tax.inputMode || source.tax.rateBps !== tax.rateBps ||
        String(source.tax.inputPrice) !== String(tax.inputPrice)) return null;
    rate = snapshotRate(source);
  }
  if (!Number.isFinite(rate) || rate <= 0) return null;
  try {
    const gross = grossMicros(tax.inputPrice, tax.inputMode, tax.rateBps);
    return safe(div(gross * decimal(target), decimal(rate))) / 1e6;
  } catch { return null; }
}
module.exports = { snapshotRate, stockContractGrossUnit, decimal, div, safe, cents, split, rate, grossUnit, amount, parts, portion };
