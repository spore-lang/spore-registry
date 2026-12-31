import { gzipSync } from 'fflate/browser';
import { packTar } from 'modern-tar';
import { stringify } from 'smol-toml';
import { ascii } from './record.mjs';
import { decode, encode, hash, requireValid as check } from './validation.mjs';

// The signed projection is the complete input. Never walk the source tree again.
export async function packTarget({ name, version }, kind, files) {
  const stem = `${name}-${version}-${kind}`;
  check(stem.length + '.tar.gz'.length <= 255, 'archive filename too long');
  const members = new Map([...files].filter(([path]) => path.endsWith('.sp')));
  const read = key => JSON.parse(decode(files.get(key)));
  members.set('spore.toml', encode(stringify({ package: { name, version }, [kind]: read('target.json') })));
  if (kind === 'tool') {
    members.set('spore.lock', encode(stringify({ format: '0.2', roots: { tool: read('tool.lock.json') } })));
  }
  const entries = [...members.keys()].sort(ascii).map(path => {
    const body = members.get(path);
    const header = { name: stem + '/' + path, size: body.length, type: 'file',
      mode: 0o644, uid: 0, gid: 0, mtime: new Date(0) };
    return { header, body };
  });
  // Pin the encoder and its parameters for identical bytes under Node and workerd.
  const bytes = gzipSync(await packTar(entries), { level: 9, mtime: 0 });
  const sha256 = await hash('SHA-256', bytes);
  return { key: `v0.2/archives/${sha256}/${stem}.tar.gz`, bytes, sha256 };
}
