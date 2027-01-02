/* x.erp Universal Contract Variable Catalog & Formatter (UMD: Node + Browser)
 * Single source of truth shared by backend contract preview/generation and frontend editor/preview/Word export.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.XerpContractVars = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TAX_UNCLEAR_TEXT = '未明确税务口径';

  function toCanonicalCents(value) {
    if (value == null || value === '') return null;
    const num = Number(value);
    if (!Number.isFinite(num)) return null;
    if (num === 0) return 0;
    const neg = num < 0;
    // Normalize IEEE-754 float noise to 15 significant digits, then round half away from zero to integer cents.
    const absStr = Math.abs(num).toPrecision(15);
    const m = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(absStr);
    if (!m) return null;
    const digitsRaw = m[1] + (m[2] || '');
    const exp = m[3] ? parseInt(m[3], 10) : 0;
    const decLen = (m[2] || '').length;
    const shift = exp - decLen + 2;
    let absCents;
    if (shift >= 0) {
      absCents = Number(digitsRaw + '0'.repeat(shift));
    } else {
      const cut = digitsRaw.length + shift;
      if (cut < 0) {
        absCents = 0;
      } else if (cut === 0) {
        absCents = Number(digitsRaw[0] || '0') >= 5 ? 1 : 0;
      } else {
        absCents = Number(digitsRaw.slice(0, cut)) + (Number(digitsRaw[cut] || '0') >= 5 ? 1 : 0);
      }
    }
    if (!Number.isFinite(absCents)) return null;
    if (absCents === 0) return 0;
    return neg ? -absCents : absCents;
  }

  function formatFixed2FromCents(cents) {
    if (cents == null || !Number.isFinite(cents)) return '';
    const c = Math.trunc(cents);
    const neg = c < 0;
    const abs = Math.abs(c);
    const intPart = Math.floor(abs / 100);
    const fracPart = String(abs % 100).padStart(2, '0');
    return (neg ? '-' : '') + intPart + '.' + fracPart;
  }

  function formatCommasFromCents(cents) {
    if (cents == null || !Number.isFinite(cents)) return '';
    const c = Math.trunc(cents);
    const neg = c < 0;
    const abs = Math.abs(c);
    const intPart = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const fracPart = String(abs % 100).padStart(2, '0');
    return (neg ? '-' : '') + intPart + '.' + fracPart;
  }

  function formatNumberWithCommas(value) {
    const cents = toCanonicalCents(value);
    return cents == null ? '' : formatCommasFromCents(cents);
  }

  function normalizeCurrencyCode(currency) {
    const c = String(currency || 'CNY').trim().toUpperCase();
    return c || 'CNY';
  }

  function isRmbCurrency(currency) {
    const c = normalizeCurrencyCode(currency);
    return c === 'CNY' || c === 'RMB';
  }

  function formatCurrencyFromCents(cents, currency) {
    if (cents == null || !Number.isFinite(cents)) return '';
    const c = Math.trunc(cents);
    const neg = c < 0;
    const absCommas = formatCommasFromCents(Math.abs(c));
    const cur = normalizeCurrencyCode(currency);
    if (isRmbCurrency(cur)) return (neg ? '-¥' : '¥') + absCommas;
    return (neg ? '-' : '') + cur + ' ' + absCommas;
  }

  function formatCurrencyAmount(value, currency) {
    const cents = toCanonicalCents(value);
    return cents == null ? '' : formatCurrencyFromCents(cents, currency);
  }

  function formatRmbUpperFromCents(rawCents) {
    if (rawCents == null || !Number.isFinite(rawCents)) return '';
    const signedCents = Math.trunc(rawCents);
    const D = '零壹贰叁肆伍陆柒捌玖';
    const small = ['', '拾', '佰', '仟'];
    const sectionUnits = ['', '万', '亿', '万亿'];
    const cents = Math.abs(signedCents);
    if (cents === 0) return '零元整';
    const sign = signedCents < 0 ? '负' : '';
    const jiao = Math.floor(cents / 10) % 10;
    const fen = cents % 10;
    let integer = Math.floor(cents / 100);

    // Split integer into 4-digit sections from least significant to most significant
    const sections = [];
    while (integer > 0) {
      sections.push(integer % 10000);
      integer = Math.floor(integer / 10000);
    }

    let intStr = '';
    let needZeroBeforeNext = false;
    for (let sIdx = sections.length - 1; sIdx >= 0; sIdx--) {
      const sec = sections[sIdx];
      if (sec === 0) {
        if (intStr.length > 0) needZeroBeforeNext = true;
        continue;
      }
      if (needZeroBeforeNext || (intStr.length > 0 && sec < 1000)) {
        intStr += '零';
      }
      let secStr = '';
      let zeroFlag = false;
      const digits = [
        Math.floor(sec / 1000) % 10,
        Math.floor(sec / 100) % 10,
        Math.floor(sec / 10) % 10,
        sec % 10,
      ];
      for (let dIdx = 0; dIdx < 4; dIdx++) {
        const d = digits[dIdx];
        if (d === 0) {
          if (secStr.length > 0) zeroFlag = true;
        } else {
          if (zeroFlag) {
            secStr += '零';
            zeroFlag = false;
          }
          secStr += D[d] + small[3 - dIdx];
        }
      }
      intStr += secStr + (sectionUnits[sIdx] || '');
      needZeroBeforeNext = false;
    }

    let out = sign;
    if (intStr) {
      out += intStr + '元';
      if (jiao === 0 && fen === 0) {
        out += '整';
      } else {
        if (jiao > 0) out += D[jiao] + '角';
        else if (fen > 0) out += '零';
        if (fen > 0) out += D[fen] + '分';
      }
    } else {
      if (jiao > 0) out += D[jiao] + '角';
      if (fen > 0) out += D[fen] + '分';
    }
    return out;
  }

  function formatRmbUpper(value) {
    const cents = toCanonicalCents(value);
    return cents == null ? '' : formatRmbUpperFromCents(cents);
  }

  function formatContractAmountUpperFromCents(cents, currency) {
    if (cents == null || !Number.isFinite(cents)) return '';
    const cur = normalizeCurrencyCode(currency);
    if (isRmbCurrency(cur)) return formatRmbUpperFromCents(cents);
    return `${formatCurrencyFromCents(cents, cur)}（非人民币，不适用人民币大写）`;
  }

  function formatContractAmountUpper(value, currency) {
    const cents = toCanonicalCents(value);
    return cents == null ? '' : formatContractAmountUpperFromCents(cents, currency);
  }

  function resolveContractTaxNo(obj) {
    const o = obj && typeof obj === 'object' ? obj : {};
    return String(o.taxId || '').trim();
  }

  function formatOrderPaymentTerm(o) {
    if (!o || typeof o !== 'object') return '';
    const explicit = String(o.paymentTerms || o.paymentTerm || '').trim();
    if (explicit) return explicit;
    const days = Number(o.paymentDays);
    const hasDue = o.dueDate && o.date && String(o.dueDate) > String(o.date);
    if (Number.isFinite(days) && days > 0) {
      const d = Math.round(days);
      return hasDue ? `账期 ${d} 天（到期日 ${String(o.dueDate).trim()}）` : `账期 ${d} 天`;
    }
    if (hasDue) {
      return `到期日 ${String(o.dueDate).trim()}`;
    }
    return '';
  }

  function resolveContractPaymentTerms(orders, party) {
    const list = Array.isArray(orders) ? orders.filter(x => x && typeof x === 'object') : [];
    if (list.length === 1) {
      return formatOrderPaymentTerm(list[0]);
    }
    if (list.length > 1) {
      const rows = list.map(o => ({
        no: String(o.no || '').trim() || '订单',
        val: formatOrderPaymentTerm(o),
      }));
      if (rows.every(r => !r.val)) return '';
      const nonEmpty = rows.filter(r => r.val);
      if (nonEmpty.length === rows.length && nonEmpty.every(r => r.val === nonEmpty[0].val)) {
        return nonEmpty[0].val;
      }
      return rows.map(r => `${r.no}：${r.val || '未填写'}`).join('；') + '（多单付款条款不一致，请手工确认）';
    }
    if (party && typeof party === 'object') {
      const pDays = Number(party.paymentDays);
      if (Number.isFinite(pDays) && pDays > 0) return `账期 ${Math.round(pDays)} 天`;
    }
    return '';
  }

  function resolveContractPartyProfiles({ kind = '', partyType = '', company = null, party = null, partyName = '', orderAddress = '' } = {}) {
    const isWeBuyer = kind === '采购合同' || (kind !== '销售合同' && partyType === 'supplier');
    const c = company && typeof company === 'object' ? company : {};
    const p = party && typeof party === 'object' ? party : {};
    const self = {
      unitName: String(c.invoiceTitle || c.company || '').trim(),
      legacyName: String(c.company || '').trim(),
      taxNo: resolveContractTaxNo(c),
      address: String(c.regAddress || c.address || '').trim(),
      bankName: String(c.bankName || '').trim(),
      bankAccount: String(c.bankAccount || '').trim(),
      contact: String(c.contact || c.legalRep || '').trim(),
      phone: String(c.regPhone || c.phone || '').trim(),
      legalRep: String(c.legalRep || '').trim(),
      email: String(c.email || '').trim(),
    };
    const counter = {
      unitName: String(p.invoiceTitle || p.name || partyName || '').trim(),
      legacyName: String(partyName || p.name || '').trim(),
      taxNo: resolveContractTaxNo(p),
      address: String(p.regAddress || p.address || orderAddress || '').trim(),
      legacyAddress: String(orderAddress || p.address || '').trim(),
      bankName: String(p.bankName || '').trim(),
      bankAccount: String(p.bankAccount || '').trim(),
      contact: String(p.contact || '').trim(),
      phone: String(p.phone || p.regPhone || '').trim(),
      legacyPhone: String(p.phone || '').trim(),
    };
    return {
      isWeBuyer,
      self,
      counter,
      buyer: isWeBuyer ? self : counter,
      seller: isWeBuyer ? counter : self,
    };
  }

  const CONTRACT_VARIABLE_CATEGORIES = [
    { id: 'basic', label: '合同基础' },
    { id: 'buyer', label: '需方资料' },
    { id: 'seller', label: '供方资料' },
    { id: 'amounts', label: '金额与大写' },
    { id: 'items', label: '明细与列表' },
    { id: 'party_quick', label: '本方/对方兼容' },
  ];

  const CONTRACT_VARIABLE_CATALOG = [
    // 基础信息
    {
      key: 'no', token: '{{no}}', category: 'basic', label: '合同编号',
      desc: '正式生成合同后由系统编号规则自动填充；模板预览显示示例编号。',
      source: '合同单号生成规则', example: 'HT-2026-0001',
      emptyHint: '保存/生成正式合同前保留占位符 {{合同编号}}。',
      keywords: '编号 单号 合同号 no contract number', legacy: true,
    },
    {
      key: 'date', token: '{{date}}', category: 'basic', label: '合同日期',
      desc: '新建或生成合同时指定的业务日期（不自动填入签章栏的签署日期）。',
      source: '合同日期字段', example: '2026-12-30',
      emptyHint: '未指定时使用当天日期，请在签署前自行核对。',
      keywords: '日期 签订日期 date', legacy: true,
    },
    {
      key: 'orderNo', token: '{{orderNo}}', category: 'basic', label: '关联订单号',
      desc: '关联的销售、采购或粮食单据编号，多单合并时以顿号分隔。',
      source: '关联来源单据', example: 'SO-2026-0001',
      emptyHint: '未关联订单时留空。',
      keywords: '订单 单号 销售单 采购单 orderNo', legacy: true,
    },
    {
      key: 'deliveryTerm', token: '{{deliveryTerm}}', category: 'basic', label: '货期/交货时间',
      desc: '销售订单填写的自由文本交货期；多单不一致时逐单列出提示人工确认。',
      source: '销售订单「交货时间」', example: '收到全款后3个工作日',
      emptyHint: '未填写时显示待确认提示，不编造日期。',
      keywords: '货期 交货 交期 发货时间 delivery', legacy: true,
    },
    {
      key: 'paymentTerms', token: '{{paymentTerms}}', category: 'basic', label: '付款条款/账期',
      desc: '仅当订单或往来档案存在明确账期（>0天）或条款时输出，不会凭空编造。',
      source: '订单账期/到期日或往来档案默认账期', example: '账期 30 天（到期日 2027-01-29）',
      emptyHint: '未设置账期或账期为 0 时留空，请手工填写。',
      keywords: '付款 账期 结算 到期日 payment terms', legacy: false,
    },
    {
      key: 'currency', token: '{{currency}}', category: 'basic', label: '币种',
      desc: '合同及关联订单对应的币种代码（如 CNY、USD、EUR）。',
      source: '来源订单币种（缺省 CNY）', example: 'CNY',
      emptyHint: '缺省为 CNY。',
      keywords: '币种 货币 currency CNY USD', legacy: false,
    },
    {
      key: 'remark', token: '{{remark}}', category: 'basic', label: '订单备注',
      desc: '关联来源订单填写的备注信息。',
      source: '关联来源单据备注', example: '含标准包装，送货前电话联系',
      emptyHint: '未填写时留空。',
      keywords: '备注 说明 remark note', legacy: true,
    },

    // 需方（买方）资料 —— 销售合同为客户，采购合同为本方公司
    {
      key: 'buyerName', token: '{{buyerName}}', category: 'buyer', label: '需方单位名称',
      desc: '按合同方向自动对应：销售合同取客户（开票抬头优先），采购合同取本方公司。',
      source: '销售取客户档案 / 采购取公司资料', example: '示例需方科技有限公司',
      emptyHint: '档案未填写时留空。',
      keywords: '需方 买方 甲方 单位 公司 名称 buyer name', legacy: false,
    },
    {
      key: 'buyerTaxNo', token: '{{buyerTaxNo}}', category: 'buyer', label: '需方税号',
      desc: '仅读取档案中明确维护的税号（taxId），绝不把营业执照注册号当税号推断。',
      source: '销售取客户税号 / 采购取公司税号', example: '91000000000000002B',
      emptyHint: '未维护税号时留空，请勿手工猜测。',
      keywords: '需方 买方 税号 纳税人识别号 信用代码 buyer taxId', legacy: false,
    },
    {
      key: 'buyerAddress', token: '{{buyerAddress}}', category: 'buyer', label: '需方地址',
      desc: '优先使用注册地址，其次使用档案地址（客户同时兼容订单地址）。',
      source: '销售取客户地址 / 采购取公司注册地址', example: '示例市示例路 2 号',
      emptyHint: '未填写地址时留空。',
      keywords: '需方 买方 地址 注册地址 buyer address', legacy: false,
    },
    {
      key: 'buyerBankName', token: '{{buyerBankName}}', category: 'buyer', label: '需方开户银行',
      desc: '按需方身份读取档案维护的开户银行名称。',
      source: '销售取客户开户行 / 采购取公司开户行', example: '示例商业银行',
      emptyHint: '未维护开户行时留空。',
      keywords: '需方 买方 开户行 开户银行 银行 buyer bank', legacy: false,
    },
    {
      key: 'buyerBankAccount', token: '{{buyerBankAccount}}', category: 'buyer', label: '需方银行账号',
      desc: '按需方身份读取档案维护的银行账号（仅限当前授权可见范围）。',
      source: '销售取客户账号 / 采购取公司账号', example: '6222 0000 0000 0002',
      emptyHint: '未维护银行账号时留空。',
      keywords: '需方 买方 账号 银行账号 对公账户 buyer account', legacy: false,
    },
    {
      key: 'buyerContact', token: '{{buyerContact}}', category: 'buyer', label: '需方联系人',
      desc: '读取需方档案联系人（本方公司兼容法定代表人字段）。',
      source: '销售取客户联系人 / 采购取公司联系人', example: '张三',
      emptyHint: '未填写联系人时留空。',
      keywords: '需方 买方 联系人 buyer contact', legacy: false,
    },
    {
      key: 'buyerPhone', token: '{{buyerPhone}}', category: 'buyer', label: '需方电话',
      desc: '读取需方档案联系电话/注册电话。',
      source: '销售取客户电话 / 采购取公司注册电话', example: '010-00000002',
      emptyHint: '未填写电话时留空。',
      keywords: '需方 买方 电话 联系电话 buyer phone', legacy: false,
    },

    // 供方（卖方）资料 —— 销售合同为本方公司，采购合同为供应商
    {
      key: 'sellerName', token: '{{sellerName}}', category: 'seller', label: '供方单位名称',
      desc: '按合同方向自动对应：销售合同取本方公司（开票抬头优先），采购合同取供应商。',
      source: '销售取公司资料 / 采购取供应商档案', example: '示例供方商贸有限公司',
      emptyHint: '档案未填写时留空。',
      keywords: '供方 卖方 乙方 单位 公司 名称 seller name', legacy: false,
    },
    {
      key: 'sellerTaxNo', token: '{{sellerTaxNo}}', category: 'seller', label: '供方税号',
      desc: '仅读取档案中明确维护的税号（taxId），绝不把营业执照注册号当税号推断。',
      source: '销售取公司税号 / 采购取供应商税号', example: '91000000000000001A',
      emptyHint: '未维护税号时留空，请勿手工猜测。',
      keywords: '供方 卖方 税号 纳税人识别号 信用代码 seller taxId', legacy: false,
    },
    {
      key: 'sellerAddress', token: '{{sellerAddress}}', category: 'seller', label: '供方地址',
      desc: '优先使用注册地址，其次使用档案地址。',
      source: '销售取公司注册地址 / 采购取供应商地址', example: '示例市示例大道 1 号',
      emptyHint: '未填写地址时留空。',
      keywords: '供方 卖方 地址 注册地址 seller address', legacy: false,
    },
    {
      key: 'sellerBankName', token: '{{sellerBankName}}', category: 'seller', label: '供方开户银行',
      desc: '按供方身份读取档案维护的开户银行名称。',
      source: '销售取公司开户行 / 采购取供应商开户行', example: '示例银行示例支行',
      emptyHint: '未维护开户行时留空。',
      keywords: '供方 卖方 开户行 开户银行 银行 seller bank', legacy: false,
    },
    {
      key: 'sellerBankAccount', token: '{{sellerBankAccount}}', category: 'seller', label: '供方银行账号',
      desc: '按供方身份读取档案维护的银行账号（仅限当前授权可见范围）。',
      source: '销售取公司账号 / 采购取供应商账号', example: '6222 0000 0000 0001',
      emptyHint: '未维护银行账号时留空。',
      keywords: '供方 卖方 账号 银行账号 对公账户 seller account', legacy: false,
    },
    {
      key: 'sellerContact', token: '{{sellerContact}}', category: 'seller', label: '供方联系人',
      desc: '读取供方档案联系人（本方公司兼容法定代表人字段）。',
      source: '销售取公司联系人 / 采购取供应商联系人', example: '李四',
      emptyHint: '未填写联系人时留空。',
      keywords: '供方 卖方 联系人 seller contact', legacy: false,
    },
    {
      key: 'sellerPhone', token: '{{sellerPhone}}', category: 'seller', label: '供方电话',
      desc: '读取供方档案联系电话/注册电话。',
      source: '销售取公司注册电话 / 采购取供应商电话', example: '010-00000001',
      emptyHint: '未填写电话时留空。',
      keywords: '供方 卖方 电话 联系电话 seller phone', legacy: false,
    },

    // 金额与大写
    {
      key: 'amount', token: '{{amount}}', category: 'amounts', label: '合同总额（数字）',
      desc: '权威合同总金额（两位小数，不含千分位，兼容旧模板）。',
      source: '订单/合同权威总额', example: '4500.00',
      emptyHint: '无金额时显示 0.00。',
      keywords: '含税 总额 总金额 合同金额 金额 amount total', legacy: true,
    },
    {
      key: 'amountFormatted', token: '{{amountFormatted}}', category: 'amounts', label: '合同总额（千分位）',
      desc: '权威合同总金额，带千分位与币种符号（如 ¥4,500.00 或 USD 4,500.00）。',
      source: '订单/合同权威总额及币种', example: '¥4,500.00',
      emptyHint: '无金额时显示 ¥0.00（外币按币种代码显示）。',
      keywords: '含税 总额 千分位 金额 formatted amount', legacy: false,
    },
    {
      key: 'amountUpper', token: '{{amountUpper}}', category: 'amounts', label: '合同总额（大写）',
      desc: '人民币（CNY）精确转换为中文财务大写到角分；外币显示币种与数字并明确注明不适用人民币大写。',
      source: '订单/合同权威总额及币种', example: '肆仟伍佰元整',
      emptyHint: '0 元显示「零元整」；非人民币不会误显示为人民币。',
      keywords: '含税 总额 大写 人民币 金额大写 upper rmb', legacy: false,
    },
    {
      key: 'netAmount', token: '{{netAmount}}', category: 'amounts', label: '未税金额（数字）',
      desc: '订单或合并来源的未税金额；税务口径未明确时不估算、明确提示。',
      source: '订单税务汇总 taxSummary.netCents', example: '3982.30',
      emptyHint: '税务口径未明确时显示「未明确税务口径」。',
      keywords: '未税 不含税 净额 金额 net tax', legacy: true,
    },
    {
      key: 'netAmountUpper', token: '{{netAmountUpper}}', category: 'amounts', label: '未税金额（大写）',
      desc: '未税金额大写；非人民币不误转人民币大写，税务口径未明确时透传提示。',
      source: '订单税务汇总 taxSummary.netCents', example: '叁仟玖佰捌拾贰元叁角',
      emptyHint: '税务口径未明确时显示「未明确税务口径」。',
      keywords: '未税 不含税 大写 net upper', legacy: false,
    },
    {
      key: 'taxAmount', token: '{{taxAmount}}', category: 'amounts', label: '税额（数字）',
      desc: '订单或合并来源的税额；税务口径未明确时不估算、明确提示。',
      source: '订单税务汇总 taxSummary.taxCents', example: '517.70',
      emptyHint: '税务口径未明确时显示「未明确税务口径」。',
      keywords: '税额 增值税 税金 tax', legacy: true,
    },
    {
      key: 'taxAmountUpper', token: '{{taxAmountUpper}}', category: 'amounts', label: '税额（大写）',
      desc: '税额大写；非人民币不误转人民币大写，税务口径未明确时透传提示。',
      source: '订单税务汇总 taxSummary.taxCents', example: '伍佰壹拾柒元柒角',
      emptyHint: '税务口径未明确时显示「未明确税务口径」。',
      keywords: '税额 大写 tax upper', legacy: false,
    },
    {
      key: 'shippingFee', token: '{{shippingFee}}', category: 'amounts', label: '运费（数字）',
      desc: '关联来源订单运费合计（两位小数）。',
      source: '来源订单运费字段', example: '0.00',
      emptyHint: '无运费时显示 0.00。',
      keywords: '运费 物流 shipping freight', legacy: true,
    },
    {
      key: 'shippingFeeUpper', token: '{{shippingFeeUpper}}', category: 'amounts', label: '运费（大写）',
      desc: '运费金额大写（按币种判断是否适用人民币大写）。',
      source: '来源订单运费及币种', example: '零元整',
      emptyHint: '0 元显示「零元整」。',
      keywords: '运费 大写 shipping upper', legacy: false,
    },
    {
      key: 'discount', token: '{{discount}}', category: 'amounts', label: '整单优惠（数字）',
      desc: '关联来源订单整单优惠合计（两位小数）。',
      source: '来源订单整单优惠字段', example: '0.00',
      emptyHint: '无优惠时显示 0.00。',
      keywords: '优惠 折扣 discount', legacy: true,
    },
    {
      key: 'discountUpper', token: '{{discountUpper}}', category: 'amounts', label: '整单优惠（大写）',
      desc: '整单优惠金额大写（按币种判断是否适用人民币大写）。',
      source: '来源订单优惠及币种', example: '零元整',
      emptyHint: '0 元显示「零元整」。',
      keywords: '优惠 折扣 大写 discount upper', legacy: false,
    },
    {
      key: 'deposit', token: '{{deposit}}', category: 'amounts', label: '已收/已付定金（数字）',
      desc: '关联来源订单登记的定金合计（两位小数）。',
      source: '来源订单定金字段', example: '0.00',
      emptyHint: '无定金时显示 0.00。',
      keywords: '定金 预付款 deposit', legacy: true,
    },
    {
      key: 'depositUpper', token: '{{depositUpper}}', category: 'amounts', label: '已收/已付定金（大写）',
      desc: '定金金额大写（按币种判断是否适用人民币大写）。',
      source: '来源订单定金及币种', example: '零元整',
      emptyHint: '0 元显示「零元整」。',
      keywords: '定金 大写 deposit upper', legacy: false,
    },

    // 明细与列表
    {
      key: 'itemsTable', token: '{{itemsTable}}', category: 'items', label: '商品明细表格',
      desc: '按「明细表格设置」展开为结构化商品表格（支持自定义列、排序与长表自动分页）。',
      source: '来源订单商品明细及明细表配置', example: '[商品明细表格]',
      emptyHint: '无明细时显示空表头；重复插入均按同一配置渲染。',
      keywords: '明细 表格 商品清单 itemsTable table', legacy: true,
    },
    {
      key: 'items', token: '{{items}}', category: 'items', label: '商品明细列表',
      desc: '以纯文本多行方式输出商品名称、规格、数量、单位与单价。',
      source: '来源订单商品明细', example: '示例商品 | 标准型 | 10 件 | 100 元',
      emptyHint: '无明细时留空。',
      keywords: '明细 列表 文本 items list', legacy: true,
    },

    // 本方 / 对方快捷（兼容旧模板）
    {
      key: 'company', token: '{{company}}', category: 'party_quick', label: '本方公司（旧变量）',
      desc: '兼容旧模板，直接取系统设置中的公司名称。新模板推荐使用需方/供方变量。',
      source: '系统设置 → 公司名称', example: '示例本方有限公司',
      emptyHint: '未设置时留空。',
      keywords: '甲方 本方 公司 company', legacy: true,
    },
    {
      key: 'companyTaxNo', token: '{{companyTaxNo}}', category: 'party_quick', label: '本方税号',
      desc: '系统设置中明确维护的本方税号（taxId），不推断。',
      source: '系统设置 → 公司开票资料税号', example: '91000000000000001A',
      emptyHint: '未维护税号时留空。',
      keywords: '本方 公司 税号 company taxId', legacy: false,
    },
    {
      key: 'companyAddress', token: '{{companyAddress}}', category: 'party_quick', label: '本方地址',
      desc: '系统设置中的本方注册地址/地址。',
      source: '系统设置 → 注册地址/地址', example: '示例市示例大道 1 号',
      emptyHint: '未填写时留空。',
      keywords: '本方 公司 地址 company address', legacy: false,
    },
    {
      key: 'companyBankName', token: '{{companyBankName}}', category: 'party_quick', label: '本方开户银行',
      desc: '系统设置中的本方开户银行。',
      source: '系统设置 → 开户银行', example: '示例银行示例支行',
      emptyHint: '未填写时留空。',
      keywords: '本方 公司 开户行 开户银行 company bank', legacy: false,
    },
    {
      key: 'companyBankAccount', token: '{{companyBankAccount}}', category: 'party_quick', label: '本方银行账号',
      desc: '系统设置中的本方银行账号。',
      source: '系统设置 → 银行账号', example: '6222 0000 0000 0001',
      emptyHint: '未填写时留空。',
      keywords: '本方 公司 账号 银行账号 company account', legacy: false,
    },
    {
      key: 'companyContact', token: '{{companyContact}}', category: 'party_quick', label: '本方联系人',
      desc: '系统设置中的本方联系人（兼容法定代表人）。',
      source: '系统设置 → 联系人/法定代表人', example: '李四',
      emptyHint: '未填写时留空。',
      keywords: '本方 公司 联系人 company contact', legacy: false,
    },
    {
      key: 'companyPhone', token: '{{companyPhone}}', category: 'party_quick', label: '本方电话',
      desc: '系统设置中的本方注册电话/联系电话。',
      source: '系统设置 → 注册电话/电话', example: '010-00000001',
      emptyHint: '未填写时留空。',
      keywords: '本方 公司 电话 company phone', legacy: false,
    },
    {
      key: 'companyLegalRep', token: '{{companyLegalRep}}', category: 'party_quick', label: '本方法定代表人',
      desc: '系统设置中的法定代表人字段。',
      source: '系统设置 → 法定代表人', example: '李四',
      emptyHint: '未填写时留空。',
      keywords: '本方 公司 法人 法定代表人 legalRep', legacy: false,
    },
    {
      key: 'companyEmail', token: '{{companyEmail}}', category: 'party_quick', label: '本方邮箱',
      desc: '系统设置中的公司电子邮箱。',
      source: '系统设置 → 公司邮箱', example: 'demo@example.invalid',
      emptyHint: '未填写时留空。',
      keywords: '本方 公司 邮箱 email', legacy: false,
    },
    {
      key: 'party', token: '{{party}}', category: 'party_quick', label: '对方名称（旧变量）',
      desc: '兼容旧模板，直接取往来客户或供应商名称。新模板推荐使用需方/供方变量。',
      source: '客户/供应商档案名称', example: '示例往来单位',
      emptyHint: '未填写时留空。',
      keywords: '乙方 对方 客户 供应商 party', legacy: true,
    },
    {
      key: 'partyTaxNo', token: '{{partyTaxNo}}', category: 'party_quick', label: '对方税号',
      desc: '仅读取客户/供应商档案明确维护的税号（taxId），不推断。',
      source: '客户/供应商档案税号', example: '91000000000000002B',
      emptyHint: '未维护税号时留空。',
      keywords: '乙方 对方 税号 party taxId', legacy: false,
    },
    {
      key: 'partyContact', token: '{{partyContact}}', category: 'party_quick', label: '对方联系人',
      desc: '兼容旧模板，取客户/供应商档案联系人。',
      source: '客户/供应商档案联系人', example: '张三',
      emptyHint: '未填写时留空。',
      keywords: '乙方 对方 联系人 party contact', legacy: true,
    },
    {
      key: 'partyPhone', token: '{{partyPhone}}', category: 'party_quick', label: '对方电话',
      desc: '兼容旧模板，仅取客户/供应商档案普通联系电话（phone），不回退注册电话。',
      source: '客户/供应商档案联系电话（不含注册电话）', example: '13800000000',
      emptyHint: '未维护普通联系电话时留空（与旧版一致）。',
      keywords: '乙方 对方 电话 party phone', legacy: true,
    },
    {
      key: 'partyAddress', token: '{{partyAddress}}', category: 'party_quick', label: '对方地址',
      desc: '兼容旧模板，仅优先取订单地址，其次取往来档案普通地址（address），不回退注册地址。',
      source: '订单地址 / 往来档案普通地址（不含注册地址）', example: '示例市示例路 2 号',
      emptyHint: '未维护订单地址或普通地址时留空（与旧版一致）。',
      keywords: '乙方 对方 地址 party address', legacy: true,
    },
    {
      key: 'partyBankName', token: '{{partyBankName}}', category: 'party_quick', label: '对方开户银行',
      desc: '取客户/供应商档案开户银行。',
      source: '客户/供应商档案开户银行', example: '示例商业银行',
      emptyHint: '未维护开户行时留空。',
      keywords: '乙方 对方 开户行 开户银行 party bank', legacy: false,
    },
    {
      key: 'partyBankAccount', token: '{{partyBankAccount}}', category: 'party_quick', label: '对方银行账号',
      desc: '取客户/供应商档案银行账号。',
      source: '客户/供应商档案银行账号', example: '6222 0000 0000 0002',
      emptyHint: '未维护银行账号时留空。',
      keywords: '乙方 对方 账号 银行账号 party account', legacy: false,
    },
  ];

  function toNum(v) {
    if (v == null || v === '') return 0;
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  function buildContractVariables({
    kind = '',
    partyType = '',
    company = null,
    party = null,
    partyName = '',
    orders = null,
    orderAddress = '',
    currency = 'CNY',
    amount = 0,
    shippingFee = 0,
    discount = 0,
    deposit = 0,
    netAmount = null,
    taxAmount = null,
    deliveryTerm = '',
    paymentTerms = undefined,
    date = '',
    no = '{{合同编号}}',
    orderNo = '',
    remark = '',
    itemsText = '',
    itemsTable = '',
  } = {}) {
    const cur = normalizeCurrencyCode(currency);
    const profiles = resolveContractPartyProfiles({
      kind, partyType, company, party, partyName, orderAddress,
    });
    const resolvedPayTerms = paymentTerms !== undefined
      ? String(paymentTerms || '').trim()
      : resolveContractPaymentTerms(orders, party);

    const amtCents = toCanonicalCents(toNum(amount)) || 0;
    const shipCents = toCanonicalCents(toNum(shippingFee)) || 0;
    const discCents = toCanonicalCents(toNum(discount)) || 0;
    const depCents = toCanonicalCents(toNum(deposit)) || 0;

    const netCents = (netAmount !== null && netAmount !== undefined && netAmount !== '' && Number.isFinite(Number(netAmount)))
      ? toCanonicalCents(Number(netAmount))
      : null;
    const taxCents = (taxAmount !== null && taxAmount !== undefined && taxAmount !== '' && Number.isFinite(Number(taxAmount)))
      ? toCanonicalCents(Number(taxAmount))
      : null;

    return {
      currency: cur,
      no: no || '{{合同编号}}',
      date: String(date || '').trim(),
      orderNo: String(orderNo || '').trim(),
      deliveryTerm: String(deliveryTerm || '').trim(),
      paymentTerms: resolvedPayTerms,
      remark: String(remark || '').trim(),

      // Legacy & quick company / counterparty
      company: profiles.self.legacyName,
      companyTaxNo: profiles.self.taxNo,
      companyAddress: profiles.self.address,
      companyBankName: profiles.self.bankName,
      companyBankAccount: profiles.self.bankAccount,
      companyContact: profiles.self.contact,
      companyPhone: profiles.self.phone,
      companyLegalRep: profiles.self.legalRep,
      companyEmail: profiles.self.email,

      party: profiles.counter.legacyName,
      partyTaxNo: profiles.counter.taxNo,
      partyContact: profiles.counter.contact,
      partyPhone: profiles.counter.legacyPhone,
      partyAddress: profiles.counter.legacyAddress,
      partyBankName: profiles.counter.bankName,
      partyBankAccount: profiles.counter.bankAccount,

      // Direction-aware Buyer (需方) & Seller (供方)
      buyerName: profiles.buyer.unitName,
      buyerTaxNo: profiles.buyer.taxNo,
      buyerAddress: profiles.buyer.address,
      buyerBankName: profiles.buyer.bankName,
      buyerBankAccount: profiles.buyer.bankAccount,
      buyerContact: profiles.buyer.contact,
      buyerPhone: profiles.buyer.phone,

      sellerName: profiles.seller.unitName,
      sellerTaxNo: profiles.seller.taxNo,
      sellerAddress: profiles.seller.address,
      sellerBankName: profiles.seller.bankName,
      sellerBankAccount: profiles.seller.bankAccount,
      sellerContact: profiles.seller.contact,
      sellerPhone: profiles.seller.phone,

      // Authoritative amounts & currency-safe uppercase (all derived from single canonical integer cents)
      amount: formatFixed2FromCents(amtCents),
      amountFormatted: formatCurrencyFromCents(amtCents, cur),
      amountUpper: formatContractAmountUpperFromCents(amtCents, cur),
      netAmount: netCents != null ? formatFixed2FromCents(netCents) : TAX_UNCLEAR_TEXT,
      netAmountUpper: netCents != null ? formatContractAmountUpperFromCents(netCents, cur) : TAX_UNCLEAR_TEXT,
      taxAmount: taxCents != null ? formatFixed2FromCents(taxCents) : TAX_UNCLEAR_TEXT,
      taxAmountUpper: taxCents != null ? formatContractAmountUpperFromCents(taxCents, cur) : TAX_UNCLEAR_TEXT,
      shippingFee: formatFixed2FromCents(shipCents),
      shippingFeeUpper: formatContractAmountUpperFromCents(shipCents, cur),
      discount: formatFixed2FromCents(discCents),
      discountUpper: formatContractAmountUpperFromCents(discCents, cur),
      deposit: formatFixed2FromCents(depCents),
      depositUpper: formatContractAmountUpperFromCents(depCents, cur),

      items: String(itemsText || ''),
      itemsTable: String(itemsTable || ''),
    };
  }

  function buildContractSampleVariables({ kind = '销售合同', companyName = '', currency = 'CNY', date = '2026-12-30' } = {}) {
    const isPurchase = kind === '采购合同';
    return buildContractVariables({
      kind,
      partyType: isPurchase ? 'supplier' : 'customer',
      company: {
        company: companyName || '示例本方有限公司',
        invoiceTitle: companyName || '示例本方有限公司',
        taxId: '91000000000000001A',
        regAddress: '示例市示例大道 1 号',
        bankName: '示例银行示例支行',
        bankAccount: '6222 0000 0000 0001',
        contact: '李四',
        regPhone: '010-00000001',
        legalRep: '李四',
        email: 'demo@example.invalid',
      },
      party: {
        name: isPurchase ? '示例供应商有限公司' : '示例客户有限公司',
        invoiceTitle: isPurchase ? '示例供应商有限公司' : '示例客户有限公司',
        taxId: '91000000000000002B',
        regAddress: '示例市示例路 2 号',
        bankName: '示例商业银行',
        bankAccount: '6222 0000 0000 0002',
        contact: '张三',
        phone: '13800000000',
      },
      currency,
      date,
      no: 'HT-2026-0001',
      orderNo: isPurchase ? 'PO-2026-0001' : 'SO-2026-0001',
      deliveryTerm: '收到全款后3个工作日',
      paymentTerms: '账期 30 天（到期日 2027-01-29）',
      remark: '示例备注',
      amount: 4500,
      netAmount: 3982.30,
      taxAmount: 517.70,
      shippingFee: 0,
      discount: 0,
      deposit: 0,
      itemsText: '示例商品 | 标准型 | 10 件 | 400 ' + (isRmbCurrency(currency) ? '元' : normalizeCurrencyCode(currency)) + '\n无选填字段示例品 | 2 个 | 250 ' + (isRmbCurrency(currency) ? '元' : normalizeCurrencyCode(currency)),
      itemsTable: '',
    });
  }

  // Order prices are gross unit prices. Line totals include allocated discounts.
  function itemTaxValue(item, key) {
    const t = item?.tax;
    if (!t || ![t.rateBps, t.netCents, t.taxCents, t.grossCents].every(Number.isSafeInteger)
        || t.netCents + t.taxCents !== t.grossCents) return TAX_UNCLEAR_TEXT;
    if (key === 'grossPrice') {
      const price = Object.hasOwn(item,'grossUnit') ? item.grossUnit : item.price;
      if (!['inclusive','exclusive'].includes(t.inputMode) || price == null || !Number.isFinite(+price)) return TAX_UNCLEAR_TEXT;
      return (+price).toFixed(6).replace(/(\.\d{2}\d*?)0+$/, '$1');
    }
    return (t[key] / 100).toFixed(2);
  }

  // Validate the normalized, sanitized template, before substituting business values.
  function validateDetailRows(html, keys) {
    if (!html.includes('data-ct-repeat="items"')) return;
    const invalid = () => { throw Error('每表仅支持一个不跨行的商品行'); };
    const outside = html.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, table => {
      if (!table.includes('data-ct-repeat="items"')) return table;
      if (table.indexOf('<table', 1) >= 0) invalid();
      let spanning = 0, marked = 0;
      return table.replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi, (row, offset) => {
        const span = Math.max(1, ...Array.from(row.matchAll(/ rowspan="(\d+)"/g), m => Number(m[1])));
        if (!row.includes(' data-ct-repeat="items"')) {
          spanning = Math.max(spanning, span) - 1;
          return row;
        }
        const prefix = table.slice(0, offset);
        if (++marked > 1 || spanning || span > 1 || /<(thead|tfoot)\b[^>]*>(?:(?!<\/\1>)[\s\S])*$/.test(prefix)) invalid();
        const tokens = [...row.matchAll(/\{\{item_(\w+)\}\}/g)];
        if (!tokens.length || tokens.some(m => !keys.has(m[1]))) throw Error('请插入商品变量');
        return '';
      });
    });
    if (outside.includes('data-ct-repeat="items"')) invalid();
    if (outside.includes('{{item_')) throw Error('请先标记商品行');
  }

  // Only expand explicitly marked rows. Callers supply sanitized markup and escaped cells.
  function expandDetailRows(html, items, cell, empty = '暂无商品明细') {
    if (!html.includes('data-ct-repeat="items"')) return html;
    let budget = 1500 * 1024;
    return html.replace(/<table\b[^>]*>(?:(?!<table\b)[\s\S])*?<\/table>/gi, table => {
      const rows = [...table.matchAll(/<tr\b[^>]* data-ct-repeat="items"[^>]*>[\s\S]*?<\/tr>/gi)];
      if (!rows.length) return table;
      if (rows.length > 1 || / rowspan=/.test(rows[0][0])) throw Error('每表仅支持一个不跨行的商品行');
      const [marked] = rows[0];
      // Word often puts the headings in tbody. Promote them for print pagination.
      const before = table.slice(0, rows[0].index).replace(/(<tbody\b[^>]*>)(\s*<tr\b[\s\S]*<\/tr>\s*)$/i,
        (all, body, headings) => /<thead|<\/tbody/.test(table.slice(0, rows[0].index)) ? all : '<thead>' + headings + '</thead>' + body);
      const after = table.slice(rows[0].index + marked.length);
      const row = marked.replace(' data-ct-repeat="items"', '');
      if (!items.length) {
        const span = [...row.matchAll(/<t[dh]\b[^>]*>/g)].reduce((n,m) => n + Number(m[0].match(/colspan="(\d+)"/)?.[1] || 1), 0);
        return before + '<tr><td colspan="' + span + '">' + empty + '</td></tr>' + after;
      }
      const parts = [];
      for (let i = 0; i < items.length; i++) {
        if (i % 100 === 0) parts.push(before);
        const filled = row.replace(/\{\{item_(\w+)\}\}/g, (_, key) => cell(items[i], key, i));
        budget -= filled.length + (i % 100 === 0 ? before.length : 0);
        if (budget < 0 || i >= 2000) throw Error('商品明细超出上限');
        parts.push(filled);
        if (i % 100 === 99 && i + 1 < items.length) {
          parts.push((before.lastIndexOf('<tbody') > before.lastIndexOf('</tbody>') ? '</tbody>' : '') + '</table>');
        }
      }
      return parts.join('') + after;
    });
  }

  return {
    itemTaxValue, validateDetailRows, expandDetailRows,
    TAX_UNCLEAR_TEXT,
    CONTRACT_VARIABLE_CATEGORIES,
    CONTRACT_VARIABLE_CATALOG,
    toCanonicalCents,
    formatNumberWithCommas,
    formatCurrencyAmount,
    formatRmbUpper,
    formatContractAmountUpper,
    resolveContractTaxNo,
    resolveContractPaymentTerms,
    resolveContractPartyProfiles,
    buildContractVariables,
    buildContractSampleVariables,
  };
});
