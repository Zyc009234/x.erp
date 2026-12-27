'use strict';

// Business amounts remain in their original currency. Inventory costs are always CNY.
const money = require('./tax-money');
const currencies = Object.freeze({
  CNY: ['人民币', '¥', 'zh-CN'], USD: ['美元', 'US$', 'en-US'],
  EUR: ['欧元', '€', 'de-DE'], HKD: ['港币', 'HK$', 'zh-HK'],
  JPY: ['日元', 'JP¥', 'ja-JP'], GBP: ['英镑', '£', 'en-GB'],
  KRW: ['韩元', '₩', 'ko-KR'], SGD: ['新加坡元', 'S$', 'en-SG'],
  AUD: ['澳元', 'A$', 'en-AU'], PHP: ['菲律宾比索', '₱', 'en-PH'],
});
function clean(raw) {
  if (raw === null || raw === false || (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.disabled === true)) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('币种配置格式不正确');
  const purchase = String(raw.purchase || 'CNY').toUpperCase();
  const salesCur = String(raw.sales || '').toUpperCase();
  if (purchase !== 'CNY' || !salesCur || salesCur === 'CNY' || !currencies[salesCur]) throw new Error('采购/入库币种须为 CNY，销售币种须为有效外币（如 PHP / USD / EUR 等）');
  const rawRate = raw.rate ?? raw.cnyToPhp;
  const value = String(rawRate ?? '').trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(value) || !(Number(value) > 0 && Number(value) <= 1000000)) throw new Error(`汇率须为大于 0、不超过 1000000 且最多六位小数的数值（1 CNY = ? ${salesCur}）`);
  const num = Number(value);
  return { purchase: 'CNY', sales: salesCur, rate: num, cnyToPhp: num };
}
const sales = settings => settings.currency?.sales || 'CNY';
function kind(settings, name, o = {}) {
  if (o.currency) return o.currency;
  if (/^sales/.test(name) || name === 'quotation') return sales(settings);
  if (name === 'out' && (o.srcOrderKind === 'sales' || o.items?.some(i => i.sale != null))) return sales(settings);
  return 'CNY';
}
function finance(settings, f) {
  return f.currency || (f.partyType === 'customer' || ['销售收款','销售退款','销售定金','客户预收款'].includes(f.category) ? sales(settings) : 'CNY');
}
function resolveRate(from, to, settings, fallbackRate = 0) {
  const foreign = from === 'CNY' ? to : to === 'CNY' ? from : '';
  if (!foreign || !currencies[foreign]) return 0;
  const active = settings?.currency?.sales;
  const activeRate = Number(settings?.currency?.rate ?? settings?.currency?.cnyToPhp);
  if (active === foreign && activeRate > 0) return activeRate;
  const fb = Number(fallbackRate);
  if (Number.isFinite(fb) && fb > 0 && fb <= 1000000) return fb;
  const hist = Number(settings?.historicalRates?.[foreign]);
  if (Number.isFinite(hist) && hist > 0 && hist <= 1000000) return hist;
  return 0;
}
function convertCents(cents, from, to, settings, fallbackRate = 0) {
  if (!Number.isSafeInteger(cents)) throw new Error('换算金额须为安全整数分');
  if (from === to) return cents;
  if (from !== 'CNY' && to !== 'CNY') {
    const rFrom = resolveRate(from, 'CNY', settings, fallbackRate);
    const rTo = resolveRate('CNY', to, settings, 0);
    if (!(rFrom > 0) || !(rTo > 0)) throw new Error('未配置 ' + from + ' → ' + to + ' 汇率');
    const rateFrom = BigInt(Math.round(rFrom * 1000000));
    const rateTo = BigInt(Math.round(rTo * 1000000));
    const num = BigInt(Math.abs(cents)) * rateTo;
    const result = (cents < 0 ? -1 : 1) * Number((num + rateFrom / 2n) / rateFrom);
    if (!Number.isSafeInteger(result)) throw new Error('换算金额超出精确范围');
    return result;
  }
  const r = resolveRate(from, to, settings, fallbackRate);
  if (!(r > 0)) throw new Error('未配置 '+from+' → '+to+' 汇率');
  const rate = BigInt(Math.round(r * 1000000));
  const num = BigInt(Math.abs(cents)) * (from === 'CNY' ? rate : 1000000n), den = from === 'CNY' ? 1000000n : rate;
  const result = (cents < 0 ? -1 : 1) * Number((num + den / 2n) / den);
  if (!Number.isSafeInteger(result)) throw new Error('换算金额超出精确范围');
  return result;
}
const convert = (amount, from, to, settings, fallbackRate = 0) => convertCents(money.cents(Number(amount).toFixed(6)), from, to, settings, fallbackRate) / 100;
const unit = (amount, from, to, settings, fallbackRate = 0) => convertCents(Math.round(Number(amount)*10000),from,to,settings,fallbackRate)/10000;
function format(amount, code = 'CNY') {
  const c = currencies[code]; if (!c) throw new Error('不支持的币种');
  const n = Number(amount) || 0;
  return (n < 0 ? '-' : '') + c[1] + Math.abs(n).toLocaleString(c[2], {minimumFractionDigits:2,maximumFractionDigits:2});
}
module.exports = { currencies, clean, sales, kind, finance, resolveRate, convertCents, convert, unit, format };
