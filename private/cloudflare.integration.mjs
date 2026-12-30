import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestServer } from '@cloudflare/test-server';
import { bindings } from 'cf/config';
import publicConfig from '../cloudflare.config.ts';
import config from './cloudflare.config.ts';

const rate = limiter => limiter.simple.limit / limiter.simple.period;

await test('private, paused without credentials by default, no previews', () => {
  for (const mode of ['production', 'publish']) {
    const { worker } = config({ isPreview: false, mode });
    assert.equal(worker.workersDev, false);
    assert.equal(worker.previewUrls, false);
    assert.equal(worker.domains, undefined);
    assert.equal(worker.routes, undefined);
    assert.equal(worker.exports, undefined);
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
      assert.deepEqual(worker.env, { WRITES: bindings.text('paused') });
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
