import { archiveRoute } from './private/delivery.mjs';

// One durable receipt per release commit. The private runner has no public route.
const route = /^\/v0\.1\/publish\/((?:packages|tools)\/[a-z][a-z0-9_-]*\/v[0-9][0-9A-Za-z.-]*\/([a-f0-9]{40}))$/;

const retryWindow = 2 * 60 * 60 * 1000;

function receipt(rev, status, message) {
  const codes = { unpublished: 404, accepted: 202, indexed: 200, rejected: 422, unavailable: 503, failed: 503 };
  return Response.json({ rev, status, message }, {
    status: codes[status], headers: { 'Cache-Control': 'no-store' },
  });
}

async function run(env, action, id, payload) {
  const response = await env.RUNNER.fetch(`https://runner/${action}/${id}`, {
    method: 'POST', body: payload,
    headers: { 'Content-Length': String(payload.byteLength) },
    signal: AbortSignal.timeout(action === 'authorize' ? 12_000 : 60_000),
  });
  if (action === 'authorize' && response.status === 200) {
    const grant = await response.arrayBuffer();
    if (grant.byteLength > 0 && grant.byteLength <= 16_384) {
      return { ok: true, grant };
    }
  }
  if (action === 'publish' && response.status === 204) {
    return { ok: true };
  }
  if (response.status === 422) {
    const { message } = await response.json();
    if (typeof message === 'string' && message) {
      return { ok: false, message };
    }
  }
  const error = new Error('Publication runner unavailable');
  if (response.status === 429) {
    const seconds = response.headers.get('Retry-After');
    if (/^[1-9]\d{0,9}$/.test(seconds)) { error.retryAfter = Number(seconds) * 1000; }
  }
  throw error;
}

function bearerToken(request) {
  const header = request.headers.get('Authorization');
  if (!header?.startsWith('Bearer ')) { return null; }
  const token = header.slice('Bearer '.length);
  if (!token || token.length > 16_384 || /\s/.test(token)) { return null; }
  return new TextEncoder().encode(token);
}

export default {
  async fetch(request, env, ctx) {
    const { pathname, search } = new URL(request.url);
    const match = route.exec(pathname);
    const archive = archiveRoute.test(pathname);
    if ((!match && !archive) || search) {
      return new Response(null, { status: 404 });
    }
    if (request.method !== 'GET' && request.method !== (archive ? 'HEAD' : 'POST')) {
      return new Response(null, { status: 405 });
    }
    const [, id, rev] = match ?? [];
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    // Polling must not spend submission capacity. Changing the commit must not reset it.
    // Check per-IP buckets before per-location aggregate buckets so one IP cannot drain shared capacity.
    const action = archive ? 'archive' : request.method;
    const scope = `global:${action}`;
    if (
      !(await env.INGRESS.limit({ key: `${action}:${ip}` })).success ||
      (request.method === 'POST' && !(await env.POST_INGRESS.limit({ key: `POST:${ip}` })).success) ||
      !(await env.GLOBAL_BURST.limit({ key: scope })).success ||
      !(await env.GLOBAL_SUSTAINED.limit({ key: scope })).success
    ) {
      if (archive) { return new Response(null, { status: 429 }); }
      return receipt(rev, 'unavailable', 'Too many requests; retry later');
    }
    if (archive) {
      try {
        return await env.RUNNER.fetch('https://runner' + pathname, { method: request.method });
      } catch {
        return new Response(null, { status: 503 });
      }
    }
    if (request.method === 'POST') {
      const token = bearerToken(request);
      if (!token) {
        return receipt(rev, 'rejected', 'Expected Authorization: Bearer <OIDC token>');
      }
      const extra = await request.arrayBuffer();
      if (extra.byteLength !== 0) {
        return receipt(rev, 'rejected', 'Unexpected request body');
      }
      let auth;
      try {
        auth = await run(env, 'authorize', id, token);
      } catch {
        // Only before contacting the object do we know this attempt was not accepted.
        return receipt(rev, 'unavailable');
      }
      if (!auth.ok) {
        return receipt(rev, 'rejected', auth.message);
      }
      request = new Request(request.url, { method: 'POST', body: auth.grant });
    }
    return ctx.exports.Submission.getByName(id).fetch(request);
  },
};

export class Submission {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
  }

  async fetch(request) {
    const [, id, rev] = route.exec(new URL(request.url).pathname);
    const grant = request.method === 'POST' ? await request.arrayBuffer() : null;
    const current = await this.storage.get('receipt');
    let status = current?.status ?? 'unpublished';
    // A crash can exhaust retries before recording failure. getAlarm() also
    // returns null while the handler itself is running.
    if (status === 'accepted' && !this.running && await this.storage.getAlarm() === null) {
      status = 'failed';
    }
    if (!grant || (status !== 'unpublished' && status !== 'failed')) {
      return receipt(rev, status, current?.message);
    }
    const now = Date.now();
    const job = current?.retryAt > now ? current : { status: 'accepted', id, grant, deadline: now + retryWindow };
    await this.schedule(job);
    return receipt(rev, 'accepted');
  }

  async schedule(job) {
    // No intervening await: the receipt and its wake-up commit atomically.
    await Promise.all([
      this.storage.put('receipt', job),
      this.storage.setAlarm(job.retryAt ?? Date.now()),
    ]);
    await this.storage.sync();
  }

  async alarm({ retryCount }) {
    const job = await this.storage.get('receipt');
    if (job?.status !== 'accepted') {
      return;
    }
    const now = Date.now();
    const deadline = job.deadline ?? now + retryWindow;
    if (now >= deadline) { return this.storage.put('receipt', { status: 'failed' }); }
    if (job.retryAt > now) { return this.storage.setAlarm(job.retryAt); }
    let result;
    this.running = true;
    try {
      const reply = await run(this.env, 'publish', job.id, job.grant);
      result = reply.ok ? { status: 'indexed' } : { status: 'rejected', message: reply.message };
    } catch (error) {
      // setAlarm resets the platform's retryCount. Carry spent retries across waits.
      const retries = (job.retries ?? 0) + retryCount;
      if (retries < 3) {
        if (!error?.retryAfter) { throw error; }
        const retryAt = Date.now() + Math.max(error.retryAfter, 60_000 * 2 ** retries);
        if (retryAt < deadline) {
          await this.schedule({ ...job, deadline, retryAt, retries: retries + 1 });
          return;
        }
      }
      result = { status: 'failed' };
    } finally {
      this.running = false;
    }
    await this.storage.put('receipt', result);
  }
}
