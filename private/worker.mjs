import { archiveRoute, download, storeArchives } from './delivery.mjs';
import { RateLimited, ref, registry, Snapshot } from './git.mjs';
import { installationToken } from './github.mjs';
import { authorize, checkTag, publisher, remoteTag, scope, signature, verifyRelease } from './publish.mjs';
import { available, decode, Rejected, requireValid } from './validation.mjs';
import { version } from './versions.mjs';
import { append, openIndex } from './writer.mjs';

const route = /^\/(authorize|publish)\/spore\/((?:packages|tools)\/[a-z][a-z0-9_-]*)\/v([0-9][0-9A-Za-z.-]*)\/([0-9a-f]{40})$/;

async function processRequest(request, env, [, action, subject, release, tag]) {
  version(release);
  const size = Number(request.headers.get('Content-Length'));
  requireValid(size > 0 && size <= 16_384, 'invalid signature size');
  const bytes = await request.arrayBuffer();
  requireValid(bytes.byteLength === size, 'invalid signature size');
  const proof = await signature(decode(bytes));
  // Failed POSTs cannot consume the alarm's allowance, or vice versa.
  available((await env.REQUESTS.limit({ key: action })).success);
  const reader = await installationToken(env.WRITER_KEY, 'read');
  const main = await ref(registry, 'heads/main', reader);
  const policy = new Snapshot(registry, main, reader);
  const submission = await publisher(policy, subject, release, tag, scope);
  await authorize(submission, proof);
  const index = await openIndex(policy);
  if (action === 'authorize') { return; }
  const signed = await remoteTag(submission);
  const source = new Snapshot(submission.rule.repository, signed.rev);
  const addition = await verifyRelease(submission, signed, index, source);
  if (addition) {
    await storeArchives(env.ARCHIVES, addition.archives);
    await checkTag(submission);
    await append(env.WRITER_KEY, policy, index, addition);
  }
}

export default {
  async fetch(request, env) {
    const { pathname, search } = new URL(request.url);
    const archive = archiveRoute.exec(pathname);
    if (archive && !search && (request.method === 'GET' || request.method === 'HEAD')) {
      try { return await download(env.ARCHIVES, archive, request.method); }
      catch { return new Response(null, { status: 503 }); }
    }
    const match = route.exec(pathname);
    if (!match || search || request.method !== 'POST') { return new Response(null, { status: 404 }); }
    if (env.WRITES !== 'enabled' || !env.WRITER_KEY) { return new Response(null, { status: 503 }); }
    try {
      await processRequest(request, env, match);
      return new Response(null, { status: 204 });
    } catch (error) {
      if (error?.constructor === Rejected) { return Response.json({ message: error.message }, { status: 422 }); }
      if (error?.constructor === RateLimited) {
        const seconds = Math.max(1, Math.ceil((error.until - Date.now()) / 1000));
        return new Response(null, { status: 429, headers: { 'Retry-After': String(seconds) } });
      }
      return new Response(null, { status: 503 });
    }
  },
};
