import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createTestServer } from '@cloudflare/test-server';
import { bindings } from 'cf/config';
import publicConfig from '../cloudflare.config.ts';
import config from './cloudflare.config.ts';
import { packTarget } from './archive.mjs';
import { storeArchives } from './delivery.mjs';
import { project } from './targets.mjs';

const rate = limiter => limiter.simple.limit / limiter.simple.period;

await test('private, paused without credentials by default, no previews', () => {
  for (const mode of ['production', 'publish']) {
    const { worker } = config({ isPreview: false, mode });
    assert.equal(worker.workersDev, false);
    assert.equal(worker.previewUrls, false);
    assert.equal(worker.domains, undefined);
    assert.equal(worker.routes, undefined);
    assert.equal(worker.exports, undefined);
    const { ARCHIVES, ...publication } = worker.env;
    assert.deepEqual(ARCHIVES, bindings.r2({ name: 'spore-registry-archives' }));
    if (mode === 'publish') {
      assert.deepEqual(worker.env.WRITER_KEY, bindings.secret());
      assert.equal(worker.env.REQUESTS.type, 'rate-limit');
      const { worker: edge } = publicConfig({ isPreview: false, mode: 'production' });
      const namespaces = [
        edge.env.INGRESS, edge.env.POST_INGRESS, edge.env.GLOBAL_BURST, edge.env.GLOBAL_SUSTAINED,
        worker.env.REQUESTS,
      ].map(l => l.namespace);
      assert.equal(new Set(namespaces).size, namespaces.length);
      // One IP must not be able to exhaust the private runner's shared per-location allowance.
      assert.ok(rate(edge.env.POST_INGRESS) < rate(worker.env.REQUESTS));
    } else {
      assert.deepEqual(publication, { WRITES: bindings.text('paused') });
    }
  }
  assert.throws(() => config({ isPreview: true, mode: 'publish' }), /no previews/);
});

await test('invalid proof crosses the real service binding without creating a receipt', async t => {
  const server = createTestServer({
    remoteBindings: false,
    workers: [
      { projectDir: './' },
      { projectDir: './private', envOverrides: { WRITER_KEY: bindings.text('not-a-key') } },
    ],
  });
  t.after(() => server.close());
  await server.listen();
  const oid = 'a'.repeat(40);
  const path = `/v1/publish/spore/packages/math/v1.0.0/${oid}`;
  const response = await server.fetch(path, {
    method: 'POST', body: 'not a signature', headers: { 'Content-Type': 'application/pgp-signature' },
  });
  assert.equal(response.status, 422);
  assert.equal((await response.json()).status, 'rejected');
  assert.equal((await server.fetch(path)).status, 404);
});

await test('immutable R2 archives reach the public edge while publication is paused', async t => {
  const server = createTestServer({ remoteBindings: false, workers: [
    { projectDir: './' },
    { projectDir: './private', envOverrides: { WRITES: bindings.text('paused'), WRITER_KEY: bindings.text('unused') } },
  ] });
  t.after(() => server.close());
  await server.listen();
  const { ARCHIVES: bucket } = await server.getWorker('spore-registry-runner').getEnv();
  const module = readFileSync(new URL('./fixtures/volvox/src/volvox.sp', import.meta.url));
  const { files } = await project({ modules: () => new Map([['src/volvox.sp', module]]) },
    'library', { path: 'src', exposes: ['volvox'] });
  const { key, bytes, sha256 } = await packTarget({ name: 'volvox', version: '1.0.0' }, 'library', files);
  const path = '/' + key;
  const archives = new Map([[key, bytes]]);
  assert.equal((await server.fetch(path)).status, 404);
  await storeArchives(bucket, archives);
  const version = (await bucket.head(key)).version;
  await storeArchives(bucket, archives);
  assert.equal((await bucket.head(key)).version, version);
  const download = await server.fetch(path);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('Content-Type'), 'application/gzip');
  assert.equal(download.headers.get('Content-Encoding'), null);
  assert.equal(download.headers.get('ETag'), `"${sha256}"`);
  assert.equal(download.headers.get('Content-Disposition'), 'attachment; filename="volvox-1.0.0-library.tar.gz"');
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
  const head = await server.fetch(path, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), String(bytes.length));
  assert.equal(await head.text(), '');
  assert.equal((await server.fetch(path, { method: 'PUT', body: 'other' })).status, 405);
  assert.equal((await server.fetch(path + '?write')).status, 404);
  assert.equal((await server.fetch(path.replace('library', 'tool'))).status, 404);
  await bucket.put(key, 'damaged');
  await assert.rejects(storeArchives(bucket, archives));
  assert.equal((await server.fetch(path)).status, 503);
});
