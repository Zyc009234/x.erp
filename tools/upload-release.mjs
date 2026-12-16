// REST release listing includes drafts even when the CLI tag lookup does not.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
// create: { name, body } lets the caller create a missing release (CI); without it a missing
// release is an error and nothing is uploaded.
export async function uploadRelease({ tag, files, repository, token, fetchImpl = fetch, create = null }) {
  if (!tag || !files?.length || !repository || !token) throw new Error('Release tag, files, repository and token are required');
  const root = 'https://api.github.com/repos/' + repository;
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  async function request(url, options = {}) {
    const response = await fetchImpl(url, { ...options, headers: { ...headers, ...options.headers } });
    if (!response.ok) throw new Error('GitHub ' + (options.method || 'GET') + ' failed (' + response.status + ')');
    return response.status === 204 ? null : response.json();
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
      body: JSON.stringify({ tag_name: tag, name: create.name || tag, body: create.body || '', draft: Boolean(create.draft), prerelease: false }),
    });
    if (response.ok) release = await response.json();
    else if (response.status === 422) release = await find();
    else throw new Error('GitHub POST release failed (' + response.status + ')');
  }
  if (!release) throw new Error('Release ' + tag + ' not found (including drafts)');
  release.assets = release.assets || [];
  const uploaded = [];
  for (const filename of files) {
    const name = path.basename(filename), body = await fs.readFile(filename);
    const old = release.assets.find(asset => asset.name === name);
    if (old) await request(root + '/releases/assets/' + old.id, { method: 'DELETE' });
    const asset = await request(release.upload_url.split('{')[0] + '?name=' + encodeURIComponent(name), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
    });
    const digest = 'sha256:' + createHash('sha256').update(body).digest('hex');
    if (asset.size !== body.length || asset.digest !== digest) throw new Error('Uploaded asset integrity mismatch: ' + name);
    uploaded.push({ name, size: asset.size, digest });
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
    console.log(JSON.stringify(await uploadRelease({ tag, files: process.argv.slice(3), repository: process.env.GITHUB_REPOSITORY, token: process.env.GH_TOKEN, create })));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
