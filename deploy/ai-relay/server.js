'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

function loadAiHelper() {
  try {
    return require('./ai-helper');
  } catch {
    return require('../../src/ai-helper');
  }
}

const { createDeepSeekRelayHandler, DEFAULT_DEEPSEEK_MODEL, CLOUD_AI_TIERS } = loadAiHelper();

function createJsonLineLogger(logFile = '') {
  const target = String(logFile || '').trim();
  let dirReady = false;
  return function writeAuditLog(entry) {
    const safe = {
      ts: String(entry.ts || new Date().toISOString()),
      accountId: String(entry.accountId || 'anonymous').slice(0, 64),
      plan: String(entry.plan || '').slice(0, 24),
      status: Number(entry.status || 0),
      durationMs: Math.max(0, Math.round(Number(entry.durationMs || 0))),
      calledDeepSeek: Boolean(entry.calledDeepSeek),
      code: String(entry.code || '').slice(0, 48),
    };
    const line = JSON.stringify(safe);
    console.log(line);
    if (target) {
      try {
        if (!dirReady) {
          const dir = path.dirname(target);
          if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
          dirReady = true;
        }
        fs.appendFileSync(target, line + '\n', 'utf8');
      } catch {}
    }
    return safe;
  };
}

function createRelayServer(opts = {}) {
  const model = String(opts.model || process.env.XERP_AI_DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_MODEL).trim();
  const cloudApiUrl = String(opts.cloudApiUrl || process.env.XERP_CLOUD_URL || 'https://www.zhaoyoucai.xyz/xerp-cloud/api').trim();
  const usageFile = opts.usageFile !== undefined ? opts.usageFile : String(process.env.XERP_AI_USAGE_FILE || '').trim();
  const logFile = opts.logFile !== undefined ? opts.logFile : String(process.env.XERP_AI_LOG_FILE || '').trim();
  const writeLog = typeof opts.onLog === 'function' ? opts.onLog : createJsonLineLogger(logFile);

  const handleRelay = createDeepSeekRelayHandler({
    model,
    requireCloudAuth: opts.requireCloudAuth !== undefined ? opts.requireCloudAuth : true,
    cloudApiUrl,
    tiers: opts.tiers || CLOUD_AI_TIERS,
    usageFile,
    verifyCloudToken: opts.verifyCloudToken,
    callModel: opts.callModel,
    todayFn: opts.todayFn,
    nowFn: opts.nowFn,
    apiKey: opts.apiKey,
    onLog: writeLog,
  });

  return http.createServer((req, res) => {
    const reqStart = Date.now();
    const url = (req.url || '/').split('?')[0];
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET' && url === '/health') {
      res.writeHead(200);
      return res.end(JSON.stringify({
        ok: true,
        service: 'xerp-ai-relay',
        model,
        requireCloudAuth: opts.requireCloudAuth !== undefined ? opts.requireCloudAuth : true,
        tiers: opts.tiers || CLOUD_AI_TIERS,
        usagePersisted: Boolean(usageFile),
        logPersisted: Boolean(logFile),
        configured: Boolean(opts.apiKey || process.env.XERP_AI_DEEPSEEK_KEY || process.env.DEEPSEEK_API_KEY),
      }));
    }
    if (req.method !== 'POST' || url !== '/api/xerp-ai-help') {
      res.writeHead(404);
      return res.end(JSON.stringify({ error: 'Not Found' }));
    }
    const chunks = [];
    let bytes = 0;
    let aborted = false;
    req.on('data', (c) => {
      bytes += c.length;
      if (bytes > 32768) {
        aborted = true;
        writeLog({
          ts: new Date().toISOString(),
          accountId: 'anonymous',
          plan: '',
          status: 413,
          durationMs: Date.now() - reqStart,
          calledDeepSeek: false,
          code: 'payload_too_large',
        });
        res.writeHead(413);
        res.end(JSON.stringify({ error: '请求体过大' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (aborted) return;
      let body = {};
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      } catch {
        writeLog({
          ts: new Date().toISOString(),
          accountId: 'anonymous',
          plan: '',
          status: 400,
          durationMs: Date.now() - reqStart,
          calledDeepSeek: false,
          code: 'invalid_json',
        });
        res.writeHead(400);
        return res.end(JSON.stringify({ error: 'JSON 格式不正确' }));
      }
      try {
        const out = await handleRelay(body, req.headers || {});
        res.writeHead(out.status || 200);
        res.end(JSON.stringify(out.body || {}));
      } catch {
        writeLog({
          ts: new Date().toISOString(),
          accountId: 'anonymous',
          plan: '',
          status: 500,
          durationMs: Date.now() - reqStart,
          calledDeepSeek: false,
          code: 'internal_error',
        });
        res.writeHead(500);
        res.end(JSON.stringify({ error: '中转服务内部错误' }));
      }
    });
  });
}

if (require.main === module) {
  const PORT = Number(process.env.PORT || 8096);
  const HOST = process.env.HOST || '127.0.0.1';
  const MODEL = String(process.env.XERP_AI_DEEPSEEK_MODEL || DEFAULT_DEEPSEEK_MODEL).trim();
  const server = createRelayServer();
  server.listen(PORT, HOST, () => {
    console.log(`[xerp-ai-relay] listening on http://${HOST}:${PORT} (model=${MODEL}, requireCloudAuth=true, usageFile=${process.env.XERP_AI_USAGE_FILE || 'memory'}, logFile=${process.env.XERP_AI_LOG_FILE || 'stdout'})`);
  });
}

module.exports = { createRelayServer, createJsonLineLogger };
