import { installationToken } from './github.mjs';

const route = /^\/(authorize|publish)\/spore\/(?:packages|tools)\/[a-z][a-z0-9_-]*\/v[0-9][0-9A-Za-z.-]*\/[a-f0-9]{40}$/;
const unavailable = () => new Response(null, { status: 503 });

export default {
  fetch(request, env, ctx) {
    return ctx.exports.Runner.getByName('index').fetch(request);
  },
};

async function verify(container, path, proof, publish, key) {
  if (!container.running) {
    container.start({ image: container.images.verifier, instance: 'basic', enableInternet: true });
  }
  await container.setInactivityTimeout(60_000);
  // Bound the whole process group, even if the caller disconnects mid-push.
  const job = await container.exec([
    '/usr/bin/setpriv', '--no-new-privs', '--inh-caps=-all', '--ambient-caps=-all',
    '/usr/bin/timeout', '-k', '1', publish ? '50' : '9',
    '/usr/bin/python3', '-EsB', '/srv/verify.py', path, String(proof.byteLength),
  ], { stdin: 'pipe', stderr: 'ignore' });
  const input = job.stdin.getWriter();
  const exit = job.exitCode.catch(() => -1);
  let reply = '';
  let prompted = false;
  let code;
  try {
    await input.write(new Uint8Array(proof));
    for await (const chunk of job.stdout) {
      // Only Git's password prompt can precede the final WSGI response.
      const text = new TextDecoder().decode(chunk);
      if (!reply && text === '?') {
        if (!publish || prompted) {
          throw new Error('Unexpected credential prompt');
        }
        prompted = true;
        const token = await installationToken(key);
        await input.write(new TextEncoder().encode(`${token}\n`));
      } else {
        reply += text;
      }
    }
  } finally {
    // A failed exchange must also release a waiting askpass.
    await input.close().catch(() => {});
    code = await exit;
  }
  if (code !== 0) {
    return unavailable();
  }
  if (reply === '204') {
    return new Response(null, { status: 204 });
  }
  if (reply.startsWith('422') && !prompted) {
    const { message } = JSON.parse(reply.slice(3));
    if (typeof message === 'string' && message) {
      return Response.json({ message }, { status: 422 });
    }
  }
  return unavailable();
}

export class Runner {
  constructor(ctx, env) {
    const { container } = ctx;
    this.container = container;
    this.key = env.WRITES === 'enabled' && env.WRITER_KEY;
    this.active = new Set();
    // Deploying a new Worker does not replace an already running image.
    if (container?.running) {
      ctx.blockConcurrencyWhile(async () => {
        if ((await container.inspect())?.image !== container.images.verifier) {
          await container.destroy();
        }
      });
    }
  }

  async fetch(request) {
    const { pathname, search } = new URL(request.url);
    const match = route.exec(pathname);
    if (!match || search || request.method !== 'POST') {
      return new Response(null, { status: 404 });
    }
    const size = Number(request.headers.get('Content-Length'));
    if (!(size > 0 && size <= 16_384)) {
      return new Response(null, { status: 400 });
    }
    // A retry may need authorization while the original alarm is still publishing.
    const action = match[1];
    if (!this.key || this.active.has(action)) {
      return unavailable();
    }
    this.active.add(action);
    try {
      const proof = await request.arrayBuffer();
      if (proof.byteLength !== size) {
        return new Response(null, { status: 400 });
      }
      return await verify(this.container, pathname, proof, action === 'publish', this.key);
    } catch {
      return unavailable();
    } finally {
      this.active.delete(action);
    }
  }
}
