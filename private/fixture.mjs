import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const secret = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
const repo = { id: 1_221_324_420, full_name: 'spore-lang/spore-registry' };
const sha = text => createHash('sha1').update(text).digest('hex');

// Model GitHub's replace-capable FileAddition and independent branch tips.
export function github(t) {
  const pages = new Map();
  const server = {
    main: 'a'.repeat(40), base: 'b'.repeat(40), next: 'c'.repeat(40),
    files: { 'config.toml': 'format = 1\n' }, grants: [], writes: [], pages,
  };
  server.head = server.base;
  server.message = `Resume publication\n\nPolicy: ${server.main}`;
  function snapshot(commit, files, name = repo.full_name) {
    const root = Object.create(null);
    for (const [path, text] of Object.entries(files)) {
      const parts = path.split('/');
      const leaf = parts.pop();
      let parent = root;
      for (const part of parts) { parent = parent[part] ??= Object.create(null); }
      parent[leaf] = text;
      pages.set(`https://raw.githubusercontent.com/${name}/${commit}/${path}`, text);
    }
    function directory(entries, id) {
      const tree = Object.entries(entries).map(([path, value]) => {
        if (typeof value !== 'string') { return { path, mode: '040000', type: 'tree', sha: directory(value) }; }
        const size = Buffer.byteLength(value);
        return { path, mode: '100644', type: 'blob', size, sha: sha(`blob ${size}\0${value}`) };
      });
      const oid = id ?? sha(JSON.stringify(tree));
      pages.set(`/repos/${name}/git/trees/${oid}`, { tree, sha: oid, truncated: false });
      return oid;
    }
    directory(root, commit);
  }
  server.snapshot = snapshot;
  snapshot(server.base, server.files);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { pathname, origin } = new URL(url);
    const auth = init.headers.Authorization;
    assert.equal(init.redirect, 'manual');
    if (origin === 'https://raw.githubusercontent.com') {
      assert.ok(!auth && pages.has(url));
      return new Response(pages.get(url));
    }
    if (origin === 'https://token.actions.githubusercontent.com') {
      assert.ok(!auth && pages.has(url));
      return Response.json(pages.get(url), { headers: { 'Cache-Control': 'max-age=300' } });
    }
    assert.equal(origin, 'https://api.github.com');
    if (pathname === '/app/installations/197946702/access_tokens') {
      const [header, claims, signature] = auth.slice(7).split('.');
      assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url')));
      const { iss, iat, exp } = JSON.parse(Buffer.from(claims, 'base64url'));
      assert.equal(iss, '6412615');
      const now = Date.now() / 1000;
      assert.ok(iat <= now && now < exp && exp <= now + 600);
      const input = JSON.parse(init.body);
      const contents = input.permissions.contents;
      assert.deepEqual(input, { repository_ids: [repo.id], permissions: { contents } });
      server.grants.push(contents);
      return Response.json({ token: contents, permissions: { contents, metadata: 'read' },
        repository_selection: 'selected', repositories: [repo],
        expires_at: new Date(Date.now() + 3_600_000).toISOString(), ...server.grant }, { status: 201 });
    }
    if (pathname === '/graphql') {
      assert.ok(auth === 'Bearer write');
      const { input } = JSON.parse(init.body).variables;
      server.writes.push(input);
      server.beforeCommit?.();
      if (input.expectedHeadOid !== server.head) { return Response.json({ errors: [{ message: 'stale' }] }); }
      const [{ path, contents }] = input.fileChanges.additions;
      const parent = server.head;
      server.files[path] = Buffer.from(contents, 'base64').toString();
      server.head = server.next;
      server.message = input.message.headline + '\n\n' + input.message.body;
      server.afterCommit?.();
      snapshot(server.head, server.files);
      if (server.dropReply) { throw new Error('lost reply'); }
      const commit = { oid: server.head, parents: { nodes: [{ oid: parent }] } };
      return Response.json({ data: { createCommitOnBranch: { commit } } });
    }
    assert.equal(init.method, 'GET');
    const prefix = `/repos/${repo.full_name}/git/`;
    assert.ok(pathname.startsWith(prefix) ? auth === 'Bearer read' : !auth);
    for (const [branch, id] of [['main', server.main], ['index', server.head]]) {
      if (pathname === `${prefix}ref/heads/${branch}`) {
        return Response.json({ ref: `refs/heads/${branch}`, object: { sha: id, type: 'commit' } });
      }
    }
    if (pathname === `${prefix}commits/${server.head}`) {
      return Response.json({ sha: server.head, message: server.message });
    }
    assert.ok(pages.has(pathname), pathname);
    return Response.json(pages.get(pathname));
  });
  return server;
}
