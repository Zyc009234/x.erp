// REST release listing includes drafts even when the CLI tag lookup does not.
// Atomic upload flow: pre-flight local files -> stage upload -> digest + download verify
// -> rename old to .bak -> rename staged to final -> delete .bak -> optional publish / onAllVerified.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';

const sha256Digest = buf => 'sha256:' + createHash('sha256').update(buf).digest('hex');

// create: { name, body, draft } lets the caller create a missing release (CI); without it a missing
// release is an error and nothing is uploaded.
export async function uploadRelease({
  tag,
  files,
  repository,
  token,
  fetchImpl = fetch,
  create = null,
  verifyLocal = null,
  verifyDownload = true,
  publishRelease = false,
  onAllVerified = null,
}) {
  if (!tag || !files?.length || !repository || !token) {
    throw new Error('Release tag, files, repository and token are required');
  }

  // 1. Pre-flight ALL local files before making any remote API calls.
  const prepared = [];
  const seenNames = new Set();
  for (const filename of files) {
    const name = path.basename(filename);
    if (seenNames.has(name)) throw new Error('Duplicate asset filename: ' + name);
    seenNames.add(name);
    const body = await fs.readFile(filename);
    if (!body.length) throw new Error('Asset file is empty: ' + name);
    const digest = sha256Digest(body);
    const info = { filename, name, body, size: body.length, digest };
    if (typeof verifyLocal === 'function') await verifyLocal(info);
    prepared.push(info);
  }

  const root = 'https://api.github.com/repos/' + repository;
  const headers = {
    Authorization: 'Bearer ' + token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  async function request(url, options = {}) {
    const response = await fetchImpl(url, { ...options, headers: { ...headers, ...options.headers } });
    if (!response.ok) throw new Error('GitHub ' + (options.method || 'GET') + ' failed (' + response.status + ')');
    return response.status === 204 ? null : response.json();
  }

  async function safeDelete(assetId) {
    try {
      await fetchImpl(root + '/releases/assets/' + assetId, { method: 'DELETE', headers });
    } catch {}
  }

  async function renameAsset(assetId, newName) {
    return request(root + '/releases/assets/' + assetId, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newName }),
    });
  }

  async function downloadAndVerify(asset, item) {
    const useApiUrl = Boolean(asset.url);
    const dlUrl = asset.url || asset.browser_download_url;
    if (!dlUrl) {
      if (!asset.digest) throw new Error('Cannot verify uploaded asset (no digest or download URL): ' + item.name);
      return;
    }
    const dlHeaders = useApiUrl
      ? { ...headers, Accept: 'application/octet-stream' }
      : { Authorization: 'Bearer ' + token, Accept: 'application/octet-stream' };
    const resp = await fetchImpl(dlUrl, { method: 'GET', headers: dlHeaders });
    if (!resp.ok) throw new Error('Asset download verification failed (' + resp.status + '): ' + item.name);
    const bytes = Buffer.from(await resp.arrayBuffer());
    const dlDigest = sha256Digest(bytes);
    if (bytes.length !== item.size || dlDigest !== item.digest) {
      throw new Error('Downloaded asset integrity mismatch: ' + item.name);
    }
  }

  async function find() {
    for (let page = 1; page <= 20; page++) {
      const entries = await request(root + '/releases?per_page=100&page=' + page);
      const hit = entries.find(entry => entry.tag_name === tag);
      if (hit || entries.length < 100) return hit;
    }
  }

  let release = await find();
  if (!release && create) {
    // Several release workflows run on the same tag; the first creates the release and the
    // others get 422 (tag already has a release), then use the one that now exists.
    const response = await fetchImpl(root + '/releases', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: tag,
        name: create.name || tag,
        body: create.body || '',
        draft: Boolean(create.draft),
        prerelease: false,
      }),
    });
    if (response.ok) release = await response.json();
    else if (response.status === 422) release = await find();
    else throw new Error('GitHub POST release failed (' + response.status + ')');
  }
  if (!release) throw new Error('Release ' + tag + ' not found (including drafts)');
  release.assets = release.assets || [];

  const nonce = randomBytes(4).toString('hex');
  const uploadBase = release.upload_url.split('{')[0];
  const staged = [];

  // 2. Stage-upload ALL new assets under temporary names and verify integrity WITHOUT touching live assets.
  try {
    for (const item of prepared) {
      const stageName = `${item.name}.staging-${nonce}`;
      const asset = await request(uploadBase + '?name=' + encodeURIComponent(stageName), {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: item.body,
      });
      if (asset.id != null) staged.push({ item, asset, stageName });
      if (asset.size !== item.size || (asset.digest && asset.digest !== item.digest)) {
        throw new Error('Uploaded asset integrity mismatch: ' + item.name);
      }
      if (verifyDownload) {
        await downloadAndVerify(asset, item);
      } else if (!asset.digest) {
        throw new Error('Uploaded asset missing server digest: ' + item.name);
      }
    }
  } catch (err) {
    // Clean up all staged assets; original live assets remain 100% untouched.
    for (const s of staged) {
      await safeDelete(s.asset.id);
    }
    throw err;
  }

  // 3. Atomic swap: rename old -> .bak-<nonce>, then staged -> final name.
  //    Rollback any partial swap before throwing.
  const backedUp = [];
  const swapped = [];
  try {
    for (const s of staged) {
      const old = release.assets.find(a => a.name === s.item.name);
      let bakInfo = null;
      if (old) {
        const bakName = `${s.item.name}.bak-${nonce}`;
        await renameAsset(old.id, bakName);
        bakInfo = { id: old.id, origName: s.item.name, bakName };
        backedUp.push(bakInfo);
      }
      await renameAsset(s.asset.id, s.item.name);
      swapped.push({ id: s.asset.id, stageName: s.stageName, finalName: s.item.name, bakInfo });
    }
  } catch (err) {
    // Best-effort rollback in reverse order.
    for (const sw of [...swapped].reverse()) {
      try { await renameAsset(sw.id, `${sw.stageName}.rollback`); } catch {}
    }
    for (const bk of [...backedUp].reverse()) {
      try { await renameAsset(bk.id, bk.origName); } catch {}
    }
    for (const s of staged) {
      await safeDelete(s.asset.id);
    }
    throw err;
  }

  // 4. All new assets are now live and verified: remove backup assets (best-effort).
  for (const bk of backedUp) {
    await safeDelete(bk.id);
  }

  const uploaded = staged.map(s => ({
    name: s.item.name,
    size: s.item.size,
    digest: s.item.digest,
    id: s.asset.id,
  }));

  // 5. Optional draft publish and manifest/index update callback run ONLY after all assets are swapped & verified.
  if (publishRelease && release.id != null && release.draft) {
    await request(root + '/releases/' + release.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: false }),
    });
  }
  if (typeof onAllVerified === 'function') {
    await onAllVerified(uploaded);
  }
  return uploaded;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const tag = process.argv[2];
    const root = new URL('..', import.meta.url), notesFile = new URL(`docs/releases/${tag}.md`, root);
    let body = '';
    try { body = await fs.readFile(notesFile, 'utf8'); } catch {
      const manifest = await fs.readFile(new URL('fnos/pkg/manifest', root), 'utf8').catch(() => '');
      body = (/^changelog\s*=\s*(.*)$/m.exec(manifest)?.[1] || '').split(/[；;]\s*/).filter(Boolean).map(line => '- ' + line).join('\n');
    }
    const create = process.env.XERP_RELEASE_CREATE === '0' ? null : { name: `x.erp ${tag}`, body, draft: process.env.XERP_RELEASE_DRAFT === '1' };
    const publishRelease = process.env.XERP_RELEASE_PUBLISH === '1';
    const verifyDownload = process.env.XERP_VERIFY_DOWNLOAD !== '0';
    console.log(JSON.stringify(await uploadRelease({
      tag,
      files: process.argv.slice(3),
      repository: process.env.GITHUB_REPOSITORY,
      token: process.env.GH_TOKEN,
      create,
      publishRelease,
      verifyDownload,
    })));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
