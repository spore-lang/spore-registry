import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestServer } from '@cloudflare/test-server';
import { bindings } from 'cf/config';
import config from './cloudflare.config.ts';

await test('the runner is private, paused by default and unavailable to previews', () => {
  const { worker } = config({ isPreview: false, mode: 'production' });
  assert.equal(worker.workersDev, false);
  assert.equal(worker.previewUrls, false);
  assert.equal(worker.domains, undefined);
  assert.equal(worker.routes, undefined);
  assert.deepEqual(worker.env, { WRITES: bindings.text('paused') });
  assert.throws(() => config({ isPreview: true, mode: 'publish' }), /no previews/);
});

await test('the public Worker rejects invalid proof through the built private Container', async t => {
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
  assert.deepEqual(await response.json(), { oid, status: 'rejected', message: 'expected a submission signature' });
  assert.equal((await server.fetch(path)).status, 404);
});
