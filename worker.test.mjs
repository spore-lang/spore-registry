import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { Submission } from './worker.mjs';

const oid = 'a'.repeat(40);
const id = `spore/packages/math/v1.2.3/${oid}`;
const url = `https://registry.example/v1/publish/${id}`;
const ok = () => new Response(null, { status: 204 });
const reject = () => Response.json({ message: 'tag moved' }, { status: 422 });

function fixture(publish, limit = () => ({ success: true })) {
  const data = new Map();
  const alarms = [];
  const storage = {
    get: key => data.get(key),
    put: (key, value) => data.set(key, structuredClone(value)),
    getAlarm: () => alarms.at(-1) ?? null,
    setAlarm: time => alarms.push(time),
    sync: async () => {},
  };
  const env = {
    INGRESS: { limit },
    RUNNER: { async fetch(target, init) {
      const body = new TextDecoder().decode(init.body);
      if (target === `https://runner/authorize/${id}`) {
        if (body === 'offline') {
          throw new Error('runner offline');
        }
        return body === 'proof' ? ok() : reject();
      }
      assert.equal(target, `https://runner/publish/${id}`);
      assert.equal(body, 'proof');
      return publish();
    } },
  };
  const submission = new Submission({ storage }, env);
  const namespace = {
    getByName(name) {
      assert.equal(name, id);
      return submission;
    },
  };
  return {
    storage, alarms,
    request: async (body, ip = '192.0.2.1', target = url) => {
      const headers = { 'CF-Connecting-IP': ip };
      const req = new Request(target, body === undefined ? { headers } : {
        method: 'POST', body,
        headers: { ...headers, 'Content-Length': String(body.length), 'Content-Type': 'application/pgp-signature' },
      });
      const response = await worker.fetch(req, env, { exports: { Submission: namespace } });
      return [response.status, await response.json()];
    },
    alarm: (retryCount = 0) => submission.alarm({ retryCount }),
  };
}

await test('only an authorized, durably scheduled POST has a receipt', async () => {
  const { alarms, request, storage } = fixture(ok);
  for (const proof of ['', 'x'.repeat(16_385), 'invalid']) {
    assert.equal((await request(proof))[0], 422);
  }
  assert.deepEqual(await request('offline'), [503, { oid, status: 'unavailable' }]);
  assert.deepEqual(await request(), [404, { oid, status: 'unpublished' }]);
  assert.deepEqual(alarms, []);
  storage.sync = async () => { throw new Error('storage unavailable'); };
  await assert.rejects(request('proof'), /storage unavailable/);
});

await test('throttling applies across tags without denying queries for an accepted request', async () => {
  const buckets = new Set();
  const { request, alarms } = fixture(ok, ({ key }) => {
    const success = !buckets.has(key);
    buckets.add(key);
    return { success };
  });
  assert.equal((await request('proof'))[0], 202);
  assert.equal((await request('proof'))[0], 503);
  assert.equal((await request())[0], 202);
  const [code, reply] = await request(undefined, '192.0.2.1', url.replace('math', 'other'));
  assert.equal(code, 503);
  assert.equal(reply.status, 'unavailable');
  assert.equal((await request('proof', '192.0.2.2'))[0], 202);
  assert.equal(alarms.length, 1);
});

await test('lost response and duplicate submission resume one job; retries stop at completion', async () => {
  let attempts = 0;
  const { alarms, request, alarm } = fixture(() => ++attempts === 1 ? new Response(null, { status: 503 }) : ok());
  await request('proof');
  const accepted = [202, { oid, status: 'accepted' }];
  assert.deepEqual(await request(), accepted);
  assert.deepEqual(await request('proof'), accepted);
  assert.equal(alarms.length, 1);
  await assert.rejects(alarm());
  assert.deepEqual(await request(), accepted);
  await alarm(1);
  await alarm(2);
  assert.equal(attempts, 2);
  assert.deepEqual(await request('proof'), [200, { oid, status: 'indexed' }]);
  assert.equal(alarms.length, 1);
});

await test('a retry repairs a missing wake-up without rescheduling a running job', async () => {
  const { request, alarm, alarms } = fixture(async () => {
    alarms.length = 0;
    assert.equal((await request('proof'))[0], 202);
    assert.equal(alarms.length, 0);
    return ok();
  });
  await request('proof');
  alarms.length = 0;
  assert.deepEqual(await request(), [503, { oid, status: 'failed' }]);
  assert.equal(alarms.length, 0);
  assert.equal((await request('proof'))[0], 202);
  assert.equal(alarms.length, 1);
  await alarm();
  assert.equal((await request())[0], 200);
});

await test('an explicit retry can resume after outage, but not undo a rejection', async () => {
  let online = false;
  const { request, alarms, alarm } = fixture(() => online ? reject() : new Response(null, { status: 503 }));
  await request('proof');
  await alarm(3);
  assert.deepEqual(await request(), [503, { oid, status: 'failed' }]);
  online = true;
  assert.equal((await request('proof'))[0], 202);
  await alarm();
  const rejected = [422, { oid, status: 'rejected', message: 'tag moved' }];
  assert.deepEqual(await request(), rejected);
  assert.deepEqual(await request('proof'), rejected);
  assert.equal(alarms.length, 2);
});
