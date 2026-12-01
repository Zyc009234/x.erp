// REST release listing includes drafts even when the CLI tag lookup does not.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
export async function uploadRelease({ tag, files, repository, token, fetchImpl = fetch }) {
  if (!tag || !files?.length || !repository || !token) throw new Error('Release tag, files, repository and token are required');
  const root = 'https://api.github.com/repos/' + repository;
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  async function request(url, options = {}) {
    const response = await fetchImpl(url, { ...options, headers: { ...headers, ...options.headers } });
    if (!response.ok) throw new Error('GitHub ' + (options.method || 'GET') + ' failed (' + response.status + ')');
    return response.status === 204 ? null : response.json();
  }
  let release;
  for (let page = 1; page <= 20 && !release; page++) {
    const entries = await request(root + '/releases?per_page=100&page=' + page);
    release = entries.find(entry => entry.tag_name === tag);
    if (entries.length < 100) break;
  }
  if (!release) throw new Error('Release ' + tag + ' not found (including drafts)');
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
    console.log(JSON.stringify(await uploadRelease({ tag: process.argv[2], files: process.argv.slice(3), repository: process.env.GITHUB_REPOSITORY, token: process.env.GH_TOKEN })));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
