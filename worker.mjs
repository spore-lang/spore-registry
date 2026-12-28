// One durable receipt per signed tag. The private runner has no public route.
const route = /^\/v1\/publish\/(spore\/(?:packages|tools)\/[a-z][a-z0-9_-]*\/v[0-9][0-9A-Za-z.-]*\/([a-f0-9]{40}))$/;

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
  throw new Error('Publication runner unavailable');
}

export default {
  async fetch(request, env, ctx) {
    const { pathname, search } = new URL(request.url);
    const match = route.exec(pathname);
    if (!match || search) {
      return new Response(null, { status: 404 });
    }
    if (request.method !== 'POST' && request.method !== 'GET') {
      return new Response(null, { status: 405 });
    }
    const [, id, oid] = match;
    // Polling must not spend submission capacity. Changing the tag must not reset it.
    const key = `${request.method}:${request.headers.get('CF-Connecting-IP') ?? 'unknown'}`;
    if (!(await env.INGRESS.limit({ key })).success) {
      return receipt(oid, 'unavailable', 'Too many requests; retry later');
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
    // No intervening await: the receipt and its wake-up commit atomically.
    await Promise.all([
      this.storage.put('receipt', { status: 'accepted', id, signature }),
      this.storage.setAlarm(Date.now()),
    ]);
    await this.storage.sync();
    return receipt(oid, 'accepted');
  }

  async alarm({ retryCount }) {
    const job = await this.storage.get('receipt');
    if (job?.status !== 'accepted') {
      return;
    }
    let result;
    this.running = true;
    try {
      const message = await run(this.env, 'publish', job.id, job.signature);
      result = message ? { status: 'rejected', message } : { status: 'indexed' };
    } catch (error) {
      if (retryCount < 3) {
        throw error;
      }
      result = { status: 'failed' };
    } finally {
      this.running = false;
    }
    await this.storage.put('receipt', result);
  }
}
