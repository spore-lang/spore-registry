import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestServer } from '@cloudflare/test-server';
import { bindings } from 'cf/config';
import config from './cloudflare.config.ts';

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
