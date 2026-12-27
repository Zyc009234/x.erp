#!/usr/bin/env node
// 发布元数据与版本一致性核验脚本（F-02）
// 用法：node tools/verify-release-manifest.mjs --check-current
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

function checkCurrent() {
  const errors = [];
  const serverSrc = read('src/server.js');
  const vm = serverSrc.match(/const VERSION = '([\d.]+)'/);
  const appVer = vm ? vm[1] : '';
  if (!appVer) errors.push('无法从 src/server.js 解析 VERSION');

  const updates = JSON.parse(read('updates.json'));
  if (updates.latest !== appVer) errors.push(`updates.json latest=${updates.latest} 与 src/server.js VERSION=${appVer} 不一致`);
  const pkgNames = Object.keys(updates.packages || {});
  if (!pkgNames.includes('android') || !pkgNames.includes('androidMobile')) {
    errors.push('updates.json 缺少 android 或 androidMobile 独立通道');
  }
  for (const name of pkgNames) {
    const p = updates.packages[name];
    if (p.version !== appVer) errors.push(`updates.json packages.${name}.version=${p.version} 与 ${appVer} 不一致`);
    if (p.kind !== 'docker') {
      if (!p.sha256 || !/^[0-9a-f]{64}$/i.test(p.sha256)) errors.push(`updates.json packages.${name}.sha256 无效`);
      if (!(Number(p.size) > 0)) errors.push(`updates.json packages.${name}.size 无效`);
      if (!p.url || !String(p.url).includes(appVer)) errors.push(`updates.json packages.${name}.url 未包含版本 ${appVer}`);
    }
  }

  const fnpack = JSON.parse(read('fnpack.json'));
  const rels = Object.keys(fnpack.apps?.xerp?.releases || {});
  if (!rels.includes(appVer)) errors.push(`fnpack.json releases (${rels.join(',')}) 未包含 ${appVer}`);
  else {
    const fp = fnpack.apps.xerp.releases[appVer]?.packages?.all;
    const updFnos = updates.packages?.fnos;
    if (!fp || fp.sha256 !== updFnos?.sha256 || Number(fp.size) !== Number(updFnos?.size)) {
      errors.push('fnpack.json 与 updates.json 的 fnos 包 sha256/size 不一致');
    }
  }

  const manifest = read('fnos/pkg/manifest');
  const mm = manifest.match(/^version\s*=\s*([^\s]+)$/m);
  const manifestVer = mm ? mm[1].trim() : '';
  if (manifestVer !== appVer) errors.push(`fnos/pkg/manifest version=${manifestVer} 与 ${appVer} 不一致`);

  const report = {
    ok: errors.length === 0,
    version: appVer,
    updatesLatest: updates.latest,
    fnpackReleases: rels,
    manifestVersion: manifestVer,
    packageCount: pkgNames.length,
    errors,
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

if (args.has('--check-current') || args.size === 0) {
  checkCurrent();
} else {
  console.error('未知参数。支持：--check-current');
  process.exit(1);
}
