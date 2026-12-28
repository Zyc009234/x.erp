#!/usr/bin/env node
// 发布元数据与版本一致性核验脚本（F-02）
// 用法：node tools/verify-release-manifest.mjs --check-current
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function expectedVersionCode(ver) {
  const parts = String(ver || '').split('.').map(x => Number.parseInt(x, 10));
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n) || n < 0)) return null;
  return parts[0] * 10000 + parts[1] * 100 + parts[2];
}

export function verifyManifestData({ appVer, updates, fnpack, manifest }) {
  const errors = [];
  if (!appVer || !/^\d+\.\d+\.\d+$/.test(appVer)) errors.push(`无法解析有效版本号 VERSION=${appVer}`);
  const expCode = expectedVersionCode(appVer);

  if (updates?.latest !== appVer) errors.push(`updates.json latest=${updates?.latest} 与 src/server.js VERSION=${appVer} 不一致`);
  const pkgs = updates?.packages || {};
  const pkgNames = Object.keys(pkgs);
  if (!pkgNames.includes('android') || !pkgNames.includes('androidMobile')) {
    errors.push('updates.json 缺少 android 或 androidMobile 独立通道');
  }
  for (const name of pkgNames) {
    const p = pkgs[name];
    if (!p || p.version !== appVer) errors.push(`updates.json packages.${name}.version=${p?.version} 与 ${appVer} 不一致`);
    if (p?.kind !== 'docker') {
      if (!p?.sha256 || !/^[0-9a-f]{64}$/i.test(p.sha256)) errors.push(`updates.json packages.${name}.sha256 无效`);
      if (!(Number(p?.size) > 0)) errors.push(`updates.json packages.${name}.size 无效`);
      if (!p?.url || !String(p.url).includes(appVer)) errors.push(`updates.json packages.${name}.url 未包含版本 ${appVer}`);
      if (p?.file && !String(p.url).endsWith('/' + p.file)) errors.push(`updates.json packages.${name}.url 未以 file=${p.file} 结尾`);
    }
    if (['android', 'androidMobile', 'scanner'].includes(name) && expCode != null) {
      if (Number(p?.versionCode) !== expCode) {
        errors.push(`updates.json packages.${name}.versionCode=${p?.versionCode} 与期望 ${expCode} 不一致`);
      }
    }
  }
  const classic = pkgs.android;
  const mobile = pkgs.androidMobile;
  if (classic && mobile) {
    if (classic.file && mobile.file && classic.file === mobile.file) errors.push('android 与 androidMobile 不得共用同一文件名');
    if (classic.url && mobile.url && classic.url === mobile.url) errors.push('android 与 androidMobile 不得共用同一 URL');
    if (classic.sha256 && mobile.sha256 && String(classic.sha256).toLowerCase() === String(mobile.sha256).toLowerCase()) {
      errors.push('android 与 androidMobile 不得指向同一 SHA-256 产物');
    }
    if (classic.file && classic.file !== `xerp-${appVer}-android.apk`) errors.push(`android.file=${classic.file} 应为 xerp-${appVer}-android.apk`);
    if (mobile.file && mobile.file !== `xerp-mobile-${appVer}-android.apk`) errors.push(`androidMobile.file=${mobile.file} 应为 xerp-mobile-${appVer}-android.apk`);
  }

  const rels = Object.keys(fnpack?.apps?.xerp?.releases || {});
  if (!rels.includes(appVer)) {
    errors.push(`fnpack.json releases (${rels.join(',')}) 未包含 ${appVer}`);
  } else {
    const fp = fnpack.apps.xerp.releases[appVer]?.packages?.all;
    const updFnos = pkgs.fnos;
    if (!fp || fp.sha256 !== updFnos?.sha256 || Number(fp.size) !== Number(updFnos?.size)) {
      errors.push('fnpack.json 与 updates.json 的 fnos 包 sha256/size 不一致');
    }
    if (!fp?.download_url || !String(fp.download_url).includes(`xerp-${appVer}.fpk`)) {
      errors.push(`fnpack.json download_url=${fp?.download_url} 未包含 xerp-${appVer}.fpk`);
    }
  }

  const mm = String(manifest || '').match(/^version\s*=\s*([^\s]+)$/m);
  const manifestVer = mm ? mm[1].trim() : '';
  if (manifestVer !== appVer) errors.push(`fnos/pkg/manifest version=${manifestVer} 与 ${appVer} 不一致`);

  return {
    ok: errors.length === 0,
    version: appVer,
    expectedVersionCode: expCode,
    updatesLatest: updates?.latest,
    fnpackReleases: rels,
    manifestVersion: manifestVer,
    packageCount: pkgNames.length,
    errors,
  };
}

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--check-current') || args.size === 0) {
    const serverSrc = read('src/server.js');
    const vm = serverSrc.match(/const VERSION = '([\d.]+)'/);
    const report = verifyManifestData({
      appVer: vm ? vm[1] : '',
      updates: JSON.parse(read('updates.json')),
      fnpack: JSON.parse(read('fnpack.json')),
      manifest: read('fnos/pkg/manifest'),
    });
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } else {
    console.error('未知参数。支持：--check-current');
    process.exit(1);
  }
}
