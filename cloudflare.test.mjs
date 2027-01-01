import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createTestServer } from '@cloudflare/test-server';
import config from './cloudflare.config.ts';

const rate = limiter => limiter.simple.limit / limiter.simple.period;

await test('only the registry domain serves production and previews cannot bind the runner', () => {
  const { worker } = config({ isPreview: false, mode: 'production' });
  assert.deepEqual(worker.domains, ['registry.spore-lang.dev']);
  assert.equal(worker.workersDev, false);
  assert.equal(worker.previewUrls, false);
  const limiters = [
    worker.env.INGRESS,
    worker.env.POST_INGRESS,
    worker.env.GLOBAL_BURST,
    worker.env.GLOBAL_SUSTAINED,
  ];
  for (const limiter of limiters) {
    assert.equal(limiter.type, 'rate-limit');
  }
  assert.equal(new Set(limiters.map(l => l.namespace)).size, limiters.length);
  // Sustained windows must be longer and strictly tighter in average RPS than burst windows.
  assert.ok(worker.env.POST_INGRESS.simple.period > worker.env.INGRESS.simple.period);
  assert.ok(rate(worker.env.POST_INGRESS) < rate(worker.env.INGRESS));
  assert.ok(worker.env.GLOBAL_SUSTAINED.simple.period > worker.env.GLOBAL_BURST.simple.period);
  assert.ok(rate(worker.env.GLOBAL_SUSTAINED) < rate(worker.env.GLOBAL_BURST));
  assert.throws(() => config({ isPreview: true, mode: 'production' }), /Previews/);
});

await test('the built Worker verifies an OIDC submission through the private service and alarm', async t => {
  const rev = 'a'.repeat(40);
  const id = `tools/demo/v1.0.0/${rev}`;
  const path = `/v0.1/publish/${id}`;
  const runner = `export default {
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body = await request.text();
      if (request.method !== 'POST') {
        return Response.json({ message: 'bad method' }, { status: 405 });
      }
      if (path === '/authorize/${id}') {
        return body === 'oidc-jwt'
          ? new Response('hmac-grant', { status: 200 })
          : Response.json({ message: 'bad token' }, { status: 422 });
      }
      if (path === '/publish/${id}') {
        return body === 'hmac-grant'
          ? Response.json({ message: 'tag moved' }, { status: 422 })
          : Response.json({ message: 'bad grant' }, { status: 422 });
      }
      return new Response(null, { status: 404 });
    },
  };`;
  const miniflareConfig = {
    name: 'spore-registry-runner',
    compatibilityDate: '2026-11-20',
    manifest: {
      mainModule: 'runner.js',
      modules: { 'runner.js': { type: 'esm', contents: runner } },
    },
  };
  const server = createTestServer({ remoteBindings: false, workers: [{ projectDir: './' }, { miniflareConfig }] });
  t.after(() => server.close());
  await server.listen();
  const send = token => server.fetch(path, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal((await server.fetch(`${path}?source=other`, { method: 'POST' })).status, 404);
  assert.equal((await server.fetch(path, { method: 'DELETE' })).status, 405);
  assert.equal((await send('invalid')).status, 422);
  assert.equal((await server.fetch(path)).status, 404);
  const response = await send('oidc-jwt');
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { rev, status: 'accepted' });
  let result = await server.fetch(path);
  for (let i = 0; i < 10 && result.status === 202; i++) {
    await setTimeout(500);
    result = await server.fetch(path);
  }
  assert.equal(result.status, 422);
  assert.deepEqual(await result.json(), { rev, status: 'rejected', message: 'tag moved' });
});
