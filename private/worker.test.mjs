import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import { Runner } from './worker.mjs';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
const repository = { id: 1_221_324_420, full_name: 'spore-lang/spore-registry' };
const id = `spore/tools/demo/v1.0.0-alpha.1/${'a'.repeat(40)}`;
const proof = 'signed intent\n';
const grant = {
  token: 'temporary-fixture', expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  permissions: { contents: 'write', metadata: 'read' },
  repository_selection: 'selected', repositories: [repository],
};

const issued = fields => Response.json({ ...grant, ...fields }, { status: 201 });

function fixture(t, { result = ['204'], exit = 0, response, writes = 'enabled', secret = key } = {}) {
  const calls = [];
  const inputs = [];
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, ...init });
    return response ?? issued();
  });
  const container = {
    images: { verifier: 'local' },
    start() { this.running = true; },
    setInactivityTimeout() {},
    exec() {
      return {
        stdin: new WritableStream({ write(chunk) { inputs.push(new TextDecoder().decode(chunk)); } }),
        stdout: new ReadableStream({ start(stream) {
          for (const part of result) {
            stream.enqueue(new TextEncoder().encode(part));
          }
          stream.close();
        } }),
        exitCode: Promise.resolve(exit),
      };
    },
  };
  const runner = new Runner({ container }, { WRITES: writes, WRITER_KEY: secret });
  return {
    calls, inputs, runner,
    send: (action, length = proof.length) => runner.fetch(new Request(`https://runner/${action}/${id}`, {
      method: 'POST', body: proof, headers: { 'Content-Length': String(length) },
    })),
  };
}

await test('only a publishing Git password prompt gets a scoped installation token', async t => {
  const { calls, inputs, send } = fixture(t, { result: ['?', '2', '04'] });
  const result = await send('publish');
  assert.equal(result.status, 204);
  assert.equal(await result.text(), '');
  assert.deepEqual(inputs, [proof, `${grant.token}\n`]);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, 'https://api.github.com/app/installations/197946702/access_tokens');
  assert.equal(call.method, 'POST');
  assert.equal(call.redirect, 'manual');
  assert.deepEqual(JSON.parse(call.body), { repository_ids: [repository.id], permissions: { contents: 'write' } });
  const [header, claims, signature] = call.headers.Authorization.slice('Bearer '.length).split('.');
  assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url')));
  assert.equal(JSON.parse(Buffer.from(header, 'base64url')).alg, 'RS256');
  const { iss, iat, exp } = JSON.parse(Buffer.from(claims, 'base64url'));
  const now = Math.floor(Date.now() / 1000);
  assert.equal(iss, '6412615');
  assert.ok(iat <= now && now < exp && exp <= now + 600);
});

await test('only exact POSTs with bounded proofs can run on an enabled service', async t => {
  const { inputs, runner, send } = fixture(t);
  assert.equal((await runner.fetch(new Request(`https://runner/publish/${id}`))).status, 404);
  assert.equal((await send('push')).status, 404);
  assert.equal((await send('publish', 16_385)).status, 400);
  assert.equal((await send('publish', proof.length - 1)).status, 400);
  assert.deepEqual(inputs, []);
  for (const options of [{ writes: 'paused' }, { secret: null }]) {
    const job = fixture(t, options);
    assert.equal((await job.send('publish')).status, 503);
    assert.equal((await job.send('authorize')).status, 503);
    assert.deepEqual(job.inputs, []);
  }
});

await test('authorization, rejection and replay never need Git credentials', async t => {
  const job = fixture(t);
  assert.equal((await job.send('authorize')).status, 204);
  assert.equal((await job.send('publish')).status, 204);
  assert.deepEqual(job.inputs, [proof, proof]);
  assert.equal(job.calls.length, 0);
  const rejected = fixture(t, { result: ['422', '{"message":"tag moved"}'] });
  const response = await rejected.send('publish');
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { message: 'tag moved' });
  assert.equal(rejected.calls.length, 0);
  const unexpected = fixture(t, { result: ['?'] });
  assert.equal((await unexpected.send('authorize')).status, 503);
  assert.equal(unexpected.calls.length, 0);
});

await test('a restarted object discards a stale verifier image before accepting work', async () => {
  let ready = Promise.resolve();
  const container = {
    images: { verifier: 'new' }, running: true,
    inspect: () => ({ image: 'old' }),
    destroy() { this.running = false; },
  };
  const ctx = { container, blockConcurrencyWhile(fn) { ready = fn(); } };
  new Runner(ctx, { WRITES: 'enabled', WRITER_KEY: key });
  await ready;
  assert.equal(container.running, false);
});

await test('a retry can authorize during publication without admitting a second writer', async t => {
  const { send, inputs } = fixture(t);
  const first = send('publish');
  const retry = send('authorize');
  assert.equal((await send('publish')).status, 503);
  assert.equal((await retry).status, 204);
  assert.equal((await first).status, 204);
  assert.deepEqual(inputs, [proof, proof]);
});

await test('a failed process or lost reply is not confirmation', async t => {
  for (const options of [{ exit: 1 }, { result: [] }, { result: ['?', '?'] }, { result: ['?', '422{}'] }]) {
    const { send, calls } = fixture(t, options);
    assert.equal((await send('publish')).status, 503);
    assert.ok(calls.length <= 1);
  }
});

await test('refused, expired or out-of-scope grants stay out of the prompt and response', async t => {
  for (const response of [
    new Response(null, { status: 403 }),
    Response.redirect('https://other.invalid/', 307),
    issued({ expires_at: new Date(0).toISOString() }),
    issued({ expires_at: new Date(Date.now() + 7_200_000).toISOString() }),
    issued({ token: 'invalid\nextra' }),
    issued({ permissions: { contents: 'read' } }),
    issued({ permissions: { ...grant.permissions, issues: 'write' } }),
    issued({ repository_selection: 'all' }),
    issued({ repositories: [{ ...repository, id: 1 }] }),
    issued({ repositories: [{ ...repository, full_name: 'other/registry' }] }),
    issued({ repositories: [repository, { id: 2 }] }),
  ]) {
    const { send, inputs, calls } = fixture(t, { response, result: ['?', '204'] });
    const result = await send('publish');
    assert.equal(calls.length, 1);
    assert.equal(result.status, 503);
    assert.equal(await result.text(), '');
    assert.deepEqual(inputs, [proof]);
  }
});
