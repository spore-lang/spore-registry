// Only this immutable, digest-qualified path is reachable through the public edge.
export const archiveRoute = /^\/v0\.2\/archives\/([a-f0-9]{64})\/(?=.{1,255}$)([a-z][a-z0-9_-]*-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?-(?:library|tool|platform)\.tar\.gz)$/;

function matches(object, digest) {
  const bytes = object?.checksums?.sha256;
  return bytes && Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('') === digest;
}

export async function storeArchives(bucket, archives) {
  for (const [key, bytes] of archives) {
    const [, sha256] = archiveRoute.exec('/' + key);
    // A retry may have lost the reply to an earlier successful PUT.
    const stored = await bucket.put(key, bytes, {
      onlyIf: new Headers({ 'If-None-Match': '*' }), sha256,
    }) ?? await bucket.head(key);
    if (!matches(stored, sha256) || stored.size !== bytes.length) { throw new Error('Unconfirmed archive'); }
  }
}

export async function download(bucket, [path, digest, filename], method) {
  const key = path.slice(1);
  const object = method === 'HEAD' ? await bucket.head(key) : await bucket.get(key);
  if (!object) { return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } }); }
  if (!matches(object, digest)) { throw new Error('Unexpected archive checksum'); }
  return new Response(method === 'HEAD' ? null : object.body, {
    headers: {
      'Content-Type': 'application/gzip',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(object.size),
      'Cache-Control': 'public, max-age=31536000, immutable, no-transform',
      'X-Content-Type-Options': 'nosniff',
      ETag: `"${digest}"`,
    },
  });
}
