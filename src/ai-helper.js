'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KB_PATH = path.join(__dirname, 'help-kb.json');
let _kbCache = null;
function loadKb() {
  if (!_kbCache) {
    _kbCache = JSON.parse(fs.readFileSync(KB_PATH, 'utf8'));
  }
  return _kbCache;
}

const SYNONYMS = [
  ['销售单', '订单', '开单', '卖货'],
  ['出入库', '入库单', '出库单', '库存单', '库单'],
  ['打印', '针式', '二等分', '模糊', '看不清', '签收', '签名', '截断'],
  ['运费', '到岸成本', '分摊', '导入'],
  ['菲币', 'PHP', '菲律宾', '比索', '周薪', '日薪', '7天', '证件号', '身份证', '国籍'],
  ['维修', '工单', '工时费', '上门费', '应收', '对账'],
  ['1688', '阿里巴巴', '价格监控', '行情', '比价'],
  ['粮食', '农业', '过磅', '司机', '抹零', '运输单'],
  ['备份', '网盘', 'WebDAV', '恢复'],
  ['快递', '电子面单', '快递鸟', '打单'],
  ['插件', '扩展', '淘宝', '拼多多'],
  ['多门店', '门店', '分店', '权限', '隔离'],
  ['生产', '生产订单', '领料', '完工', '撤销', '删除'],
  ['待办', '日历', '日程', '提醒'],
  ['库位', '货架', '货位', '多级仓库'],
  ['自定义列', '列设置', '隐藏列', '列宽', '拖宽', '折扣列'],
  ['采购申请', '本人申请', '审批', '审核'],
  ['语言', '繁体', '英文', '西班牙语'],
];

const DEFAULT_DEEPSEEK_URL = 'https://api.deepseek.com/v1';
const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';

const WRITE_OR_DATA_RE = /(?:帮我|替我|给我|直接|自动)(?:删除|删掉|删了|作废|修改|改一下|改掉|调整|新建|开一张|录入|记账|入库|出库|发货|收款|付款|抹零|改价|下单|导出)|(?:帮我|替我|给我|请把|直接把).{0,10}(?:改成|改为|删掉|删除|作废|改掉|清零)|(?:删掉|作废)(?:这张|这笔|这条|所有|全部)|(?:查一下|查询|看看|统计一下|告诉我).{0,14}(?:欠款|欠多少钱|库存还剩|余额|利润是多少|销售额是多少|谁欠|哪个客户|多少钱)/;

const ERP_DOMAIN_HINT_RE = /(?:erp|x\.erp|销售|采购|入库|出库|库存|仓库|库位|门店|商品|单价|成本|运费|毛利|财务|应收|应付|对账|发票|收款|付款|报销|人事|员工|工资|考勤|日薪|周薪|身份证|证件|国籍|菲律宾|php|打印|针式|模板|签收|生产|bom|维修|工单|工时|上门费|粮食|过磅|运输单|抹零|1688|阿里巴巴|行情|比价|备份|webdav|网盘|快递|面单|插件|淘宝|拼多多|导入|excel|待办|日历|语言|繁体|西班牙语|权限|账号|登录|审批|审核|退货|批次|货柜|列设置|自定义列|列宽)/i;

function tokenize(text) {
  const s = String(text || '').toLowerCase().trim();
  const tokens = new Set();
  for (const w of s.match(/[a-z0-9_.+-]{2,}/g) || []) tokens.add(w);
  const cjk = s.replace(/[^\u4e00-\u9fa5]/g, '');
  for (let i = 0; i < cjk.length; i++) {
    if (i + 1 < cjk.length) tokens.add(cjk.slice(i, i + 2));
    if (i + 2 < cjk.length) tokens.add(cjk.slice(i, i + 3));
  }
  // Expand synonyms
  for (const group of SYNONYMS) {
    if (group.some(term => s.includes(term.toLowerCase()))) {
      for (const term of group) tokens.add(term.toLowerCase());
    }
  }
  return [...tokens];
}

function searchKb(question, topK = 3) {
  const kb = loadKb();
  const q = String(question || '').trim().toLowerCase();
  const qTokens = tokenize(q);
  if (!qTokens.length) return [];

  const scored = kb.map(item => {
    const titleL = item.title.toLowerCase();
    const catL = (item.category || '').toLowerCase();
    const kwL = (item.keywords || []).map(k => k.toLowerCase());
    const bodyL = item.answer.toLowerCase();
    let score = 0;
    for (const k of kwL) {
      if (q.includes(k)) score += 6;
    }
    for (const t of qTokens) {
      if (titleL.includes(t)) score += 3.2;
      if (kwL.some(k => k.includes(t) || t.includes(k))) score += 2.5;
      if (catL.includes(t)) score += 1.5;
      if (bodyL.includes(t)) score += 0.8;
    }
    return { item, score: Math.round(score * 100) / 100 };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score);

  return scored.slice(0, topK);
}

const SYSTEM_PROMPT = [
  '你是 x.erp 内置的专属使用助手（第一期）。',
  '严格规则：',
  '1. 你只能回答与 x.erp 软件功能、操作步骤、设置路径和常见问题排查相关的问题。',
  '2. 只能依据下面提供的【x.erp 官方知识库切片】作答，禁止编造不存在的菜单或功能。',
  '3. 绝不执行改账、删单、修改库存或查询用户私有业务数据；若用户要求代操作或查账，请礼貌拒绝并指引其自行在对应页面操作。',
  '4. 回答要简洁清晰，分点列出具体操作步骤。',
].join('\n');

function buildLocalAnswer(question, hits) {
  if (!hits.length || hits[0].score < 3.5) {
    if (!ERP_DOMAIN_HINT_RE.test(question)) {
      return {
        ok: true,
        refused: true,
        reason: 'off_topic',
        mode: 'local',
        answer: '我是 x.erp 专属使用助手，第一期仅解答 x.erp 软件功能与操作使用问题，不参与无关闲聊。\n\n您可以问我例如：\n• 针式打印模糊或客户签收没地方签字怎么办？\n• Excel 导入入库单如何按行填运费算到岸成本？\n• 海外员工（如菲律宾）怎么录证件号、发周薪和菲币？\n• 维修工单的应收和工时费在哪里对账？',
        sources: [],
        actions: [],
      };
    }
    return {
      ok: true,
      mode: 'local',
      answer: '本地知识库暂未匹配到完全一致的条目。建议您换个关键词再试（例如「销售单编辑」「出入库复制重开」「导入运费」「针式打印」「维修应收」「海外周薪」「1688监控」「WebDAV备份」），或在系统设置中开启云端 RAG / 配置自带 API Key 获得更灵活的问答。',
      sources: [],
      actions: [],
    };
  }
  const best = hits[0].item;
  const extra = hits.slice(1).filter(h => h.score >= Math.max(4, hits[0].score * 0.55));
  let answer = `【${best.title}】\n${best.answer}`;
  if (extra.length) {
    answer += '\n\n相关参考：\n' + extra.map(h => `• ${h.item.title}：${h.item.answer.split('\n')[0]}`).join('\n');
  }
  const actions = [];
  const seenPages = new Set();
  for (const h of hits) {
    if (h.item.action && !seenPages.has(h.item.action.page)) {
      seenPages.add(h.item.action.page);
      actions.push(h.item.action);
    }
  }
  return {
    ok: true,
    mode: 'local',
    answer,
    sources: hits.map(h => ({ id: h.item.id, title: h.item.title, category: h.item.category, score: h.score })),
    actions,
  };
}

async function callOpenAiCompatible({ baseUrl, apiKey, model, question, hits, timeoutMs = 15000 }) {
  const endpoint = String(baseUrl || '').replace(/\/+$/, '') + '/chat/completions';
  const contextText = hits.map((h, i) => `[${i + 1}] ${h.item.title}（${h.item.category}）\n${h.item.answer}`).join('\n\n');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}),
      },
      body: JSON.stringify({
        model: model || 'deepseek-chat',
        temperature: 0.2,
        max_tokens: 600,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT + '\n\n【x.erp 官方知识库切片】\n' + contextText },
          { role: 'user', content: question },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content || !String(content).trim()) throw new Error('empty reply');
    return String(content).trim();
  } finally {
    clearTimeout(timer);
  }
}

const CLOUD_AI_TIERS = { basic: 30, plus: 100, pro: 300 };
const MAX_AI_DAILY_LIMIT = Math.max(300, ...Object.values(CLOUD_AI_TIERS));
const OFFICIAL_AI_RELAY_HOSTS = new Set(['www.zhaoyoucai.xyz', 'zhaoyoucai.xyz']);

function isOfficialCloudRelayUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    return u.protocol === 'https:' && OFFICIAL_AI_RELAY_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

async function callCloudRelay({ relayUrl, question, hits, deviceId, cloudToken, timeoutMs = 12000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const sendToken = cloudToken && isOfficialCloudRelayUrl(relayUrl) ? cloudToken : '';
  try {
    const res = await fetch(relayUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(sendToken ? { authorization: 'Bearer ' + sendToken } : {}),
      },
      body: JSON.stringify({
        question,
        deviceId: deviceId || 'local',
        snippets: hits.map(h => ({ id: h.item.id, title: h.item.title, category: h.item.category, answer: h.item.answer })),
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = new Error('HTTP ' + res.status);
      err.status = res.status;
      try { const d = await res.json(); if (d && d.error) err.detail = d.error; } catch {}
      throw err;
    }
    const data = await res.json();
    const content = data?.answer || data?.reply || data?.choices?.[0]?.message?.content;
    if (!content || !String(content).trim()) throw new Error('empty relay reply');
    return String(content).trim();
  } finally {
    clearTimeout(timer);
  }
}

async function askAiHelper({ question, config = {}, usage = {}, today, env = process.env, fetchImpl }) {
  const q = String(question || '').trim();
  if (!q) return { ok: false, error: '请输入您想咨询的 x.erp 使用问题' };
  if (q.length > 500) return { ok: false, error: '问题长度不能超过 500 字' };

  // 1. Strict write / business-data guardrail
  if (WRITE_OR_DATA_RE.test(q)) {
    return {
      ok: true,
      refused: true,
      reason: 'guardrail_no_write',
      mode: 'guardrail',
      answer: '为保障您的账务与数据安全，第一期 AI 使用助手仅解答 x.erp 软件功能与操作步骤，**绝不读取您的业务账目，也不会代替您改账、删单或修改库存**。\n\n如果您需要了解某项功能的操作路径，可以直接问我，例如「销售单怎么编辑」「生产订单怎么撤销删除」「客户对账在哪里看」。',
      sources: [],
      actions: [],
    };
  }

  // 2. Local BM25 / synonym retrieval (always runs first; never touches business DB)
  const hits = searchKb(q, 3);
  const localRes = buildLocalAnswer(q, hits);
  if (localRes.refused) return localRes;

  const mode = ['local', 'cloud', 'byok'].includes(config.mode) ? config.mode : 'local';
  const dailyLimit = Math.max(1, Math.min(MAX_AI_DAILY_LIMIT, Number(config.dailyLimit || 30)));
  const usedToday = usage.date === today ? Number(usage.count || 0) : 0;

  // 3. Pure local offline mode
  if (mode === 'local' || !hits.length) {
    return { ...localRes, remainingToday: Math.max(0, dailyLimit - usedToday) };
  }

  // 4. BYOK mode (user-supplied OpenAI-compatible key; no official quota limit)
  if (mode === 'byok') {
    if (!config.baseUrl || !config.apiKey) {
      return { ...localRes, fallback: 'byok_unconfigured', notice: '尚未配置自带 API Key，已自动使用本地离线知识库回答。' };
    }
    try {
      const answer = fetchImpl
        ? await fetchImpl({ mode: 'byok', config, question: q, hits })
        : await callOpenAiCompatible({ baseUrl: config.baseUrl, apiKey: config.apiKey, model: config.model || DEFAULT_DEEPSEEK_MODEL, question: q, hits });
      return { ok: true, mode: 'byok', model: config.model || DEFAULT_DEEPSEEK_MODEL, answer, sources: localRes.sources, actions: localRes.actions };
    } catch (e) {
      return { ...localRes, fallback: 'byok_error', notice: `自带模型调用失败（${e.message}），已自动降级为本地离线知识库回答。` };
    }
  }

  // 5. Official Cloud RAG relay mode (DeepSeek API via server env key or external relay, with daily rate limit & automatic offline fallback)
  if (usedToday >= dailyLimit) {
    return { ...localRes, fallback: 'rate_limited', remainingToday: 0, notice: `今日官方云端 RAG 额度（${dailyLimit} 次/天）已用完，已自动切换为本地离线知识库回答；您也可在设置中填写自带 API Key 不受限流。` };
  }
  const envDeepSeekKey = String(env?.XERP_AI_DEEPSEEK_KEY || env?.DEEPSEEK_API_KEY || '').trim();
  const deepseekUrl = String(env?.XERP_AI_DEEPSEEK_URL || DEFAULT_DEEPSEEK_URL).trim();
  const deepseekModel = String(env?.XERP_AI_DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_MODEL).trim();
  const relayUrl = config.relayUrl || 'https://www.zhaoyoucai.xyz/api/xerp-ai-help';
  try {
    let answer;
    if (fetchImpl) {
      answer = await fetchImpl({ mode: 'cloud', relayUrl, deepseekUrl, deepseekModel, hasEnvKey: !!envDeepSeekKey, question: q, hits });
    } else if (envDeepSeekKey) {
      answer = await callOpenAiCompatible({ baseUrl: deepseekUrl, apiKey: envDeepSeekKey, model: deepseekModel, question: q, hits, timeoutMs: 12000 });
    } else {
      answer = await callCloudRelay({ relayUrl, question: q, hits, deviceId: config.deviceId, cloudToken: config.cloudToken });
    }
    return {
      ok: true,
      mode: 'cloud',
      provider: 'deepseek',
      model: deepseekModel,
      consumedCloudQuota: true,
      remainingToday: Math.max(0, dailyLimit - usedToday - 1),
      answer,
      sources: localRes.sources,
      actions: localRes.actions,
    };
  } catch (e) {
    if (e && (e.status === 401 || e.status === 403)) {
      return {
        ...localRes,
        fallback: e.status === 401 ? 'cloud_unentitled' : 'cloud_expired',
        remainingToday: 0,
        notice: e.detail || (e.status === 401 ? '云端 DeepSeek 智能问答需开通 x.erp 云服务（Basic / Plus / Pro），当前已使用免费本地知识库回答。' : '您的云服务已过期或套餐不支持 DeepSeek 智能问答，请续费后使用；当前已使用免费本地知识库回答。'),
      };
    }
    return { ...localRes, fallback: 'cloud_unavailable', remainingToday: Math.max(0, dailyLimit - usedToday), notice: '云端 DeepSeek RAG 服务暂不可用或当前处于离线内网环境，已自动使用本地知识库回答。' };
  }
}

// Ready-to-deploy DeepSeek Cloud RAG relay handler (Key supplied ONLY via server env/options, never hardcoded)
// Supports strict xerp-cloud authorization (basic / plus / pro, non-expired) and per-cloud-account tiered daily quotas.
function createDeepSeekRelayHandler({
  apiKey,
  baseUrl = DEFAULT_DEEPSEEK_URL,
  model = DEFAULT_DEEPSEEK_MODEL,
  dailyLimit = 30,
  todayFn,
  requireCloudAuth = true,
  cloudApiUrl = process.env.XERP_CLOUD_URL || 'https://www.zhaoyoucai.xyz/xerp-cloud/api',
  verifyCloudToken,
  tiers = CLOUD_AI_TIERS,
  nowFn = () => Date.now(),
  usageFile = process.env.XERP_AI_USAGE_FILE || '',
  onLog,
  callModel,
} = {}) {
  const usageByAccount = new Map();
  const inFlightByAccount = new Map();
  const authCache = new Map();
  const getToday = todayFn || (() => new Date(nowFn()).toISOString().slice(0, 10));
  let writeSeq = 0;
  if (usageFile) {
    try {
      const saved = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
      if (saved && typeof saved === 'object') {
        for (const [k, v] of Object.entries(saved)) {
          if (v && typeof v.date === 'string' && Number.isFinite(Number(v.count))) {
            usageByAccount.set(k, { date: v.date, count: Number(v.count) });
          }
        }
      }
    } catch {}
  }
  const persistUsage = td => {
    if (!usageFile) return;
    try {
      const dir = path.dirname(usageFile);
      if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
      const out = {};
      for (const [k, v] of usageByAccount.entries()) {
        if (v && v.date === td && v.count > 0) out[k] = v;
      }
      const tmp = `${usageFile}.${process.pid}.${++writeSeq}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(out), 'utf8');
      fs.renameSync(tmp, usageFile);
    } catch {}
  };
  const defaultVerify = async token => {
    const cached = authCache.get(token);
    if (cached && cached.exp > nowFn()) return cached.result;
    try {
      const r = await fetch(String(cloudApiUrl).replace(/\/+$/, '') + '/status', {
        headers: { authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(5000),
      });
      if (r.status === 401) return { valid: false, status: 401 };
      if (!r.ok) return { valid: false, status: 502 };
      const d = await r.json();
      const result = { valid: true, account: d.account || null };
      authCache.set(token, { result, exp: nowFn() + 60000 });
      return result;
    } catch {
      return { valid: false, status: 502 };
    }
  };
  return async function handleRelayRequest(body = {}, headers = {}) {
    const t0 = nowFn();
    let accountId = '';
    let planName = '';
    let calledDeepSeek = false;
    const finish = (status, respBody, code = '') => {
      const durationMs = Math.max(0, Math.round(nowFn() - t0));
      const meta = {
        ts: new Date(nowFn()).toISOString(),
        accountId: accountId || 'anonymous',
        plan: planName || '',
        status,
        durationMs,
        calledDeepSeek: Boolean(calledDeepSeek),
        code: code || (status === 200 ? 'ok' : ''),
      };
      if (typeof onLog === 'function') {
        try { onLog(meta); } catch {}
      }
      return { status, body: respBody, meta };
    };
    const q = String(body.question || '').trim();
    if (!q || q.length > 500) return finish(400, { error: '问题不能为空且不超过 500 字' }, 'bad_question');
    if (WRITE_OR_DATA_RE.test(q)) {
      return finish(200, { ok: true, refused: true, reason: 'guardrail_no_write', answer: '仅解答 x.erp 使用问题，不执行改账、删单或业务数据查询。' }, 'guardrail_no_write');
    }
    let quotaKey = String(body.deviceId || 'anon').slice(0, 64);
    let effectiveLimit = dailyLimit;
    if (requireCloudAuth || verifyCloudToken) {
      const authHeader = String(headers.authorization || headers.Authorization || body.cloudToken || '').trim();
      const token = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!token) {
        return finish(401, { error: '请先开通 x.erp 云服务（Basic / Plus / Pro）后使用 DeepSeek 智能问答', code: 'cloud_required' }, 'cloud_required');
      }
      const verifier = verifyCloudToken || defaultVerify;
      const authRes = await verifier(token);
      if (!authRes || !authRes.valid || !authRes.account) {
        const st = authRes?.status === 502 ? 502 : 401;
        return finish(st, { error: '云服务授权无效或已失效，请重新激活云服务', code: 'cloud_invalid' }, st === 502 ? 'cloud_verify_failed' : 'cloud_invalid');
      }
      const acc = authRes.account;
      const rawAcctId = acc.id || acc.code || acc.email || acc.account || ('tok:' + crypto.createHash('sha256').update(token).digest('hex').slice(0, 12));
      accountId = String(rawAcctId).slice(0, 64);
      const plan = String(acc.plan || '').toLowerCase();
      planName = plan;
      const tierLimit = tiers[plan];
      const expiresMs = Number(acc.expires || 0) * (Number(acc.expires || 0) > 1e12 ? 1 : 1000);
      if (!tierLimit) {
        return finish(403, { error: '当前云服务套餐不支持 DeepSeek 智能问答，请升级至 Basic / Plus / Pro', code: 'cloud_plan_ineligible' }, 'cloud_plan_ineligible');
      }
      if (!Number.isFinite(expiresMs) || expiresMs <= nowFn()) {
        return finish(403, { error: '云服务已过期，请续费后继续使用 DeepSeek 智能问答', code: 'cloud_expired' }, 'cloud_expired');
      }
      quotaKey = 'acct:' + accountId;
      effectiveLimit = tierLimit;
    } else {
      accountId = quotaKey;
    }
    const td = getToday();
    const flightKey = `${quotaKey}|${td}`;
    const rec = usageByAccount.get(quotaKey);
    const used = rec && rec.date === td ? rec.count : 0;
    const inflight = inFlightByAccount.get(flightKey) || 0;
    if (used + inflight >= effectiveLimit) {
      return finish(429, { error: `今日云端智能问答额度（${effectiveLimit} 次/天）已用完`, remainingToday: 0, dailyLimit: effectiveLimit, plan: planName }, 'rate_limited');
    }
    const key = String(apiKey || process.env.XERP_AI_DEEPSEEK_KEY || process.env.DEEPSEEK_API_KEY || '').trim();
    if (!key && !callModel) return finish(503, { error: '服务端未配置 DeepSeek API Key 环境变量' }, 'no_api_key');
    const snippets = searchKb(q, 3).filter(s => (s.score || 0) >= 3);
    if (!snippets.length || buildLocalAnswer(q, snippets).refused) return finish(200, { ok: true, refused: true, reason: 'off_topic', answer: '仅解答 x.erp 使用相关问题。' }, 'off_topic');
    inFlightByAccount.set(flightKey, inflight + 1);
    try {
      calledDeepSeek = true;
      const answer = callModel
        ? await callModel({ baseUrl, apiKey: key, model, question: q, hits: snippets })
        : await callOpenAiCompatible({ baseUrl, apiKey: key, model, question: q, hits: snippets, timeoutMs: 12000 });
      const latest = usageByAccount.get(quotaKey);
      const nextCount = (latest && latest.date === td ? latest.count : 0) + 1;
      usageByAccount.set(quotaKey, { date: td, count: nextCount });
      persistUsage(td);
      return finish(200, { ok: true, provider: 'deepseek', model, plan: planName, dailyLimit: effectiveLimit, answer, remainingToday: Math.max(0, effectiveLimit - nextCount) }, 'ok');
    } catch (e) {
      return finish(502, { error: 'DeepSeek 上游调用失败: ' + e.message }, 'upstream_error');
    } finally {
      const curFlight = (inFlightByAccount.get(flightKey) || 1) - 1;
      if (curFlight <= 0) inFlightByAccount.delete(flightKey);
      else inFlightByAccount.set(flightKey, curFlight);
    }
  };
}

module.exports = { loadKb, searchKb, askAiHelper, createDeepSeekRelayHandler, isOfficialCloudRelayUrl, CLOUD_AI_TIERS, MAX_AI_DAILY_LIMIT, SYSTEM_PROMPT, DEFAULT_DEEPSEEK_URL, DEFAULT_DEEPSEEK_MODEL };
