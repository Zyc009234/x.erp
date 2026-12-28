'use strict';
// Shared security configuration parser for standalone server.js and multi-company portal.js (C-01).

function parseMinPwdLen(env = process.env) {
  const raw = Number.parseInt(String(env.XERP_MIN_PWD_LEN || '').trim(), 10);
  return Number.isFinite(raw) ? Math.min(64, Math.max(6, raw)) : 6;
}

function parseSessionDays(env = process.env, configDays = 7) {
  const rawEnv = String(env.XERP_SESSION_DAYS || '').trim();
  if (rawEnv !== '') {
    const parsedEnv = Number.parseInt(rawEnv, 10);
    if (Number.isFinite(parsedEnv)) return Math.min(30, Math.max(1, parsedEnv));
  }
  const parsedCfg = Number.parseInt(String(configDays ?? 7), 10);
  return Number.isFinite(parsedCfg) ? Math.min(30, Math.max(1, parsedCfg)) : 7;
}

function parseCorsConfig(env = process.env) {
  const items = String(env.XERP_CORS_ORIGINS || '')
    .split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (!items.length || items.includes('*')) {
    return { allowAll: true, origins: [] };
  }
  return { allowAll: false, origins: items };
}

function applySecurityHeaders(req, res, corsCfg) {
  const cfg = corsCfg || parseCorsConfig();
  const reqOrigin = String(req?.headers?.origin || '').trim().replace(/\/+$/, '');
  if (cfg.allowAll) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (reqOrigin && cfg.origins.includes(reqOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', reqOrigin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
}

module.exports = { parseMinPwdLen, parseSessionDays, parseCorsConfig, applySecurityHeaders };
