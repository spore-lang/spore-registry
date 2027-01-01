import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { Submission } from './worker.mjs';

const rev = 'a'.repeat(40);
const id = `packages/math/v1.2.3/${rev}`;
const url = `https://registry.example/v0.1/publish/${id}`;
const ok = () => new Response(null, { status: 204 });
const granted = () => new Response('signed-grant', { status: 200 });
const reject = () => Response.json({ message: 'tag moved' }, { status: 422 });
const limited = seconds => new Response(null, { status: 429, headers: { 'Retry-After': String(seconds) } });
const allow = () => ({ success: true });

function fixture(publish, limits = {}) {
  const {
    ingress = typeof limits === 'function' ? limits : allow,
    postIngress = allow,
    globalBurst = allow,
    globalSustained = allow,
  } = typeof limits === 'function' ? {} : limits;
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
    INGRESS: { limit: ingress },
    POST_INGRESS: { limit: postIngress },
    GLOBAL_BURST: { limit: globalBurst },
    GLOBAL_SUSTAINED: { limit: globalSustained },
    RUNNER: { async fetch(target, init) {
      const body = new TextDecoder().decode(init.body);
      if (target === `https://runner/authorize/${id}`) {
        if (body === 'limited') { return limited(60); }
        if (body === 'offline') {
          throw new Error('runner offline');
        }
        return body === 'jwt-token' ? granted() : reject();
      }
      assert.equal(target, `https://runner/publish/${id}`);
      assert.equal(body, 'signed-grant');
      return publish();
    } },
  };
  let submission = new Submission({ storage }, env);
  const namespace = {
    getByName(name) {
      assert.equal(name, id);
      return submission;
    },
  };
  return {
    storage, alarms,
    restart: () => { submission = new Submission({ storage }, env); },
    request: async (token, ip = '192.0.2.1', target = url, body) => {
      const headers = { 'CF-Connecting-IP': ip };
      if (token !== undefined) { headers.Authorization = `Bearer ${token}`; }
      const init = token === undefined ? { headers } : { method: 'POST', headers, ...(body !== undefined && { body }) };
      const req = new Request(target, init);
      const response = await worker.fetch(req, env, { exports: { Submission: namespace } });
      return [response.status, await response.json()];
    },
    alarm: (retryCount = 0) => submission.alarm({ retryCount }),
  };
}

await test('only an authorized, durably scheduled POST has a receipt', async () => {
  const { alarms, request, storage } = fixture(ok);
  for (const token of ['', 'x'.repeat(16_385), 'has space', 'invalid']) {
    assert.equal((await request(token))[0], 422);
  }
  assert.equal((await request('jwt-token', '192.0.2.1', url, 'unexpected-body'))[0], 422);
  assert.deepEqual(await request('offline'), [503, { rev, status: 'unavailable' }]);
  assert.deepEqual(await request('limited'), [503, { rev, status: 'unavailable' }]);
  assert.deepEqual(await request(), [404, { rev, status: 'unpublished' }]);
  assert.deepEqual(alarms, []);
  storage.sync = async () => { throw new Error('storage unavailable'); };
  await assert.rejects(request('jwt-token'), /storage unavailable/);
});

await test('throttling applies across submissions without denying queries for an accepted request', async () => {
  const buckets = new Set();
  const { request, alarms } = fixture(ok, ({ key }) => {
    const success = !buckets.has(key);
    buckets.add(key);
    return { success };
  });
  assert.equal((await request('jwt-token'))[0], 202);
  assert.equal((await request('jwt-token'))[0], 503);
  assert.equal((await request())[0], 202);
  const [code, reply] = await request(undefined, '192.0.2.1', url.replace('math', 'other'));
  assert.equal(code, 503);
  assert.equal(reply.status, 'unavailable');
  assert.equal((await request('jwt-token', '192.0.2.2'))[0], 202);
  assert.equal(alarms.length, 1);
});

await test('per-IP POST throttling blocks before spending aggregate capacity or calling runner', async () => {
  const postKeys = new Set();
  const globalCalls = [];
  const { request, alarms } = fixture(ok, {
    postIngress: ({ key }) => {
      const success = !postKeys.has(key);
      postKeys.add(key);
      return { success };
    },
    globalBurst: ({ key }) => {
      globalCalls.push(key);
      return { success: true };
    },
  });
  assert.equal((await request('jwt-token', '192.0.2.1'))[0], 202);
  // A throttled invalid token must return 503 before touching aggregate capacity or runner (which would return 422).
  const [code, reply] = await request('invalid', '192.0.2.1');
  assert.equal(code, 503);
  assert.equal(reply.status, 'unavailable');
  assert.deepEqual(globalCalls, ['global:POST']);
  // GET polling from the same IP and POSTs from another IP still succeed.
  assert.equal((await request(undefined, '192.0.2.1'))[0], 202);
  assert.equal((await request('jwt-token', '192.0.2.2'))[0], 202);
  assert.equal(alarms.length, 1);
});

await test('aggregate burst and sustained limits throttle across IPs without mixing GET and POST', async () => {
  const burstCounts = new Map();
  const sustainedCounts = new Map();
  const { request } = fixture(ok, {
    globalBurst: ({ key }) => {
      const n = (burstCounts.get(key) ?? 0) + 1;
      burstCounts.set(key, n);
      return { success: n <= 2 };
    },
    globalSustained: ({ key }) => {
      const n = (sustainedCounts.get(key) ?? 0) + 1;
      sustainedCounts.set(key, n);
      return { success: n <= 1 };
    },
  });
  // First GET succeeds; second GET from a different IP hits sustained limit.
  assert.equal((await request(undefined, '192.0.2.1'))[0], 404);
  assert.equal((await request(undefined, '192.0.2.2'))[0], 503);
  // Third GET hits burst limit without invoking sustained limiter again.
  assert.equal((await request(undefined, '192.0.2.3'))[0], 503);
  assert.equal(sustainedCounts.get('global:GET'), 2);
  // Exhausting GET aggregate budget does not deny POST.
  assert.equal((await request('jwt-token', '192.0.2.4'))[0], 202);
});

await test('lost response and duplicate submission resume one job; retries stop at completion', async () => {
  let attempts = 0;
  const { alarms, request, alarm } = fixture(() => ++attempts === 1 ? new Response(null, { status: 503 }) : ok());
  await request('jwt-token');
  const accepted = [202, { rev, status: 'accepted' }];
  assert.deepEqual(await request(), accepted);
  assert.deepEqual(await request('jwt-token'), accepted);
  assert.equal(alarms.length, 1);
  await assert.rejects(alarm());
  assert.deepEqual(await request(), accepted);
  await alarm(1);
  await alarm(2);
  assert.equal(attempts, 2);
  assert.deepEqual(await request('jwt-token'), [200, { rev, status: 'indexed' }]);
  assert.equal(alarms.length, 1);
});

await test('a deferred publication survives restart, replay and an early alarm', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let attempts = 0;
  const { request, alarm, alarms, restart } = fixture(() => ++attempts === 1 ? limited(3600) : ok());
  const accepted = [202, { rev, status: 'accepted' }];
  assert.deepEqual(await request('jwt-token'), accepted);
  await alarm();
  const due = now + 3_600_000;
  assert.equal(alarms.at(-1), due);
  restart();
  now = due - 1;
  assert.deepEqual(await request('jwt-token'), accepted);
  assert.equal(alarms.length, 2);
  alarms.length = 0;
  assert.deepEqual(await request('jwt-token'), accepted);
  assert.deepEqual(alarms, [due]);
  alarms.length = 0;
  await alarm();
  assert.deepEqual(alarms, [due]);
  assert.equal(attempts, 1);
  assert.deepEqual(await request(), accepted);
  now = due;
  await alarm();
  await alarm();
  assert.equal(attempts, 2);
  assert.deepEqual(await request(), [200, { rev, status: 'indexed' }]);
});

await test('new alarms cannot reset the retry count or extend the two-hour deadline', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const failed = [503, { rev, status: 'failed' }];
  const job = fixture(() => limited(3601));
  await job.request('jwt-token');
  await job.alarm();
  now = job.alarms.at(-1);
  job.restart();
  await job.request('jwt-token');
  await job.alarm();
  assert.deepEqual(await job.request(), failed);
  assert.equal(job.alarms.length, 2);

  let limitedNow = false;
  const mixed = fixture(() => limitedNow ? limited(300) : new Response(null, { status: 503 }));
  await mixed.request('jwt-token');
  await assert.rejects(mixed.alarm());
  await assert.rejects(mixed.alarm(1));
  limitedNow = true;
  await mixed.alarm(2);
  now = mixed.alarms.at(-1);
  mixed.restart();
  limitedNow = false;
  await mixed.alarm();
  assert.deepEqual(await mixed.request(), failed);
});

await test('only a bounded private rate-limit response defers work', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const hint of ['-1', '1e3', '0', 'NaN', 'Infinity', '1, 2']) {
    const { request, alarm, alarms } = fixture(() => limited(hint));
    await request('jwt-token');
    await assert.rejects(alarm());
    assert.equal(alarms.length, 1);
  }
  let attempts = 0;
  const { request, alarm, alarms } = fixture(() => { attempts++; return limited(1); });
  await request('jwt-token');
  await alarm();
  assert.equal(alarms.at(-1), now + 60_000);
  now += 7_200_000;
  await alarm();
  assert.deepEqual(await request(), [503, { rev, status: 'failed' }]);
  assert.equal(attempts, 1);
});

await test('a retry repairs a missing wake-up without rescheduling a running job', async () => {
  const { request, alarm, alarms } = fixture(async () => {
    alarms.length = 0;
    assert.equal((await request('jwt-token'))[0], 202);
    assert.equal(alarms.length, 0);
    return ok();
  });
  await request('jwt-token');
  alarms.length = 0;
  assert.deepEqual(await request(), [503, { rev, status: 'failed' }]);
  assert.equal(alarms.length, 0);
  assert.equal((await request('jwt-token'))[0], 202);
  assert.equal(alarms.length, 1);
  await alarm();
  assert.equal((await request())[0], 200);
});

await test('an explicit retry can resume after outage, but not undo a rejection', async () => {
  let online = false;
  const { request, alarms, alarm } = fixture(() => online ? reject() : new Response(null, { status: 503 }));
  await request('jwt-token');
  await alarm(3);
  assert.deepEqual(await request(), [503, { rev, status: 'failed' }]);
  online = true;
  assert.equal((await request('jwt-token'))[0], 202);
  await alarm();
  const rejected = [422, { rev, status: 'rejected', message: 'tag moved' }];
  assert.deepEqual(await request(), rejected);
  assert.deepEqual(await request('jwt-token'), rejected);
  assert.equal(alarms.length, 2);
});

await test('GET and HEAD share an archive budget and forward no caller credentials or receipt traffic', async () => {
  const path = '/v0.2/archives/' + 'f'.repeat(64) + '/basic-cli-0.0.1-alpha.3-platform.tar.gz';
  const budgets = [];
  const calls = [];
  const env = {
    INGRESS: { limit({ key }) { budgets.push(key); return { success: budgets.length < 3 }; } },
    GLOBAL_BURST: { limit: allow }, GLOBAL_SUSTAINED: { limit: allow },
    RUNNER: { fetch(target, init) { calls.push([target, init]); return new Response(null); } },
  };
  const request = (method, suffix = '') => worker.fetch(new Request('https://registry.example' + path + suffix, {
    method, headers: { Authorization: 'sensitive', 'CF-Connecting-IP': '192.0.2.1' },
  }), env);
  assert.equal((await worker.fetch(new Request(`https://registry.example/v1/publish/${id}`, {
    method: 'POST', headers: { 'CF-Connecting-IP': '192.0.2.1' },
  }), env)).status, 404);
  assert.equal((await worker.fetch(new Request('https://registry.example' + path.replace('/v0.2/', '/v2/'), {
    headers: { 'CF-Connecting-IP': '192.0.2.1' },
  }), env)).status, 404);
  assert.equal((await request('POST')).status, 405);
  assert.equal((await request('GET', '?url=elsewhere')).status, 404);
  assert.equal((await request('GET')).status, 200);
  assert.equal((await request('HEAD')).status, 200);
  assert.equal((await request('GET')).status, 429);
  assert.equal(new Set(budgets).size, 1);
  assert.deepEqual(calls, ['GET', 'HEAD'].map(method => ['https://runner' + path, { method }]));
});
