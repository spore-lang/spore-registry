import { archiveRoute } from './private/delivery.mjs';

// One durable receipt per signed tag. The private runner has no public route.
const route = /^\/v1\/publish\/(spore\/(?:packages|tools)\/[a-z][a-z0-9_-]*\/v[0-9][0-9A-Za-z.-]*\/([a-f0-9]{40}))$/;

const retryWindow = 2 * 60 * 60 * 1000;

function receipt(oid, status, message) {
  const codes = { unpublished: 404, accepted: 202, indexed: 200, rejected: 422, unavailable: 503, failed: 503 };
  return Response.json({ oid, status, message }, {
    status: codes[status], headers: { 'Cache-Control': 'no-store' },
  });
}

async function run(env, action, id, signature) {
  const response = await env.RUNNER.fetch(`https://runner/${action}/${id}`, {
    method: 'POST', body: signature, signal: AbortSignal.timeout(action === 'authorize' ? 12_000 : 60_000),
  });
  if (response.status === 204) {
    return null;
  }
  if (response.status === 422) {
    const { message } = await response.json();
    if (typeof message === 'string' && message) {
      return message;
    }
  }
  const error = new Error('Publication runner unavailable');
  if (response.status === 429) {
    const seconds = response.headers.get('Retry-After');
    if (/^[1-9]\d{0,9}$/.test(seconds)) { error.retryAfter = Number(seconds) * 1000; }
  }
  throw error;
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
    const [, id, oid] = match ?? [];
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    // Polling must not spend submission capacity. Changing the tag must not reset it.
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
      return receipt(oid, 'unavailable', 'Too many requests; retry later');
    }
    if (archive) {
      try {
        return await env.RUNNER.fetch('https://runner' + pathname, { method: request.method });
      } catch {
        return new Response(null, { status: 503 });
      }
    }
    if (request.method === 'POST') {
      const size = Number(request.headers.get('Content-Length'));
      if (request.headers.get('Content-Type') !== 'application/pgp-signature' || !(size > 0 && size <= 16_384)) {
        return receipt(oid, 'rejected', 'Expected a signature of 1 to 16384 bytes');
      }
      const signature = await request.arrayBuffer();
      if (signature.byteLength !== size) {
        return receipt(oid, 'rejected', 'Invalid signature size');
      }
      try {
        const error = await run(env, 'authorize', id, signature);
        if (error) {
          return receipt(oid, 'rejected', error);
        }
      } catch {
        // Only before contacting the object do we know this attempt was not accepted.
        return receipt(oid, 'unavailable');
      }
      request = new Request(request.url, { method: 'POST', body: signature });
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
    const [, id, oid] = route.exec(new URL(request.url).pathname);
    const signature = request.method === 'POST' ? await request.arrayBuffer() : null;
    const current = await this.storage.get('receipt');
    let status = current?.status ?? 'unpublished';
    // A crash can exhaust retries before recording failure. getAlarm() also
    // returns null while the handler itself is running.
    if (status === 'accepted' && !this.running && await this.storage.getAlarm() === null) {
      status = 'failed';
    }
    if (!signature || (status !== 'unpublished' && status !== 'failed')) {
      return receipt(oid, status, current?.message);
    }
    const now = Date.now();
    const job = current?.retryAt > now ? current : { status: 'accepted', id, signature, deadline: now + retryWindow };
    await this.schedule(job);
    return receipt(oid, 'accepted');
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
      const message = await run(this.env, 'publish', job.id, job.signature);
      result = message ? { status: 'rejected', message } : { status: 'indexed' };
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
