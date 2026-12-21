import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FileMetaData, ImplementationOf, Store, StoreQuery } from '@matatbread/matbot-plugin-api';
import { executeQuery } from '@matatbread/matbot-plugin-api/storage-base';
import { isReadOnlyError, runAs } from '@matatbread/matbot-plugin-api';
import { installCarriers } from '@matatbread/matbot-host-node';
import { SQLiteStorageBackend } from '@matatbread/matbot-storage-sqlite';
import { asProfileDirectory, createShareTool } from '@matatbread/matbot-storage-profiles';
import { SQLiteProfilesBackend } from '../src/backend.ts';

installCarriers();

type Doc = { id: string; version: string; title?: string; n?: number };

const as = <T>(id: string, fn: () => Promise<T>): Promise<T> => runAs({ id, type: 'user' }, fn);
const nobody = <T>(fn: () => Promise<T>): Promise<T> => as('nobody', fn);
const bytes = (s: string) => (async function* () { yield new TextEncoder().encode(s); })();

async function text(h: { stream(): AsyncIterable<Uint8Array> } | null): Promise<string | undefined> {
  if (h === null) return undefined;
  let out = '';
  for await (const c of h.stream()) out += new TextDecoder().decode(c);
  return out;
}

// A query over the backend's own file store, answered from its listing as core answers one for a store
// that does not implement `query` itself.
async function queryFiles(files: ImplementationOf<'FileStore'>, q: StoreQuery): Promise<string[]> {
  const metas: FileMetaData[] = [];
  for await (const h of files.list()) metas.push(h);
  return executeQuery(metas, q).items.map(f => f.id);
}

async function ids(files: ImplementationOf<'FileStore'>): Promise<string[]> {
  const out: string[] = [];
  for await (const h of files.list()) out.push(h.id);
  return out.sort();
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-sqlite-profiles-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

async function withBackend(fn: (b: SQLiteProfilesBackend, dir: string) => Promise<void>): Promise<void> {
  await withDir(async dir => {
    const backend = await SQLiteProfilesBackend.open(dir);
    try { await fn(backend, dir); } finally { await backend.close(); }
  });
}

const sessions = (b: SQLiteProfilesBackend): Store<Doc> => b.createStore<Doc>('sessions');

test('the facet is recognised, so the profiles tools and the web UI pick this backend up', async () => {
  await withBackend(async backend => {
    assert.equal(asProfileDirectory(backend), backend);
  });
});

test('the base partition is the plain SQLite backend: either opens what the other wrote', async () => {
  await withDir(async dir => {
    const plain = await SQLiteStorageBackend.open(dir);
    await plain.createStore<Doc>('sessions').set('old', { id: 'old', version: '1', title: 'before profiles' });
    await plain.fileStore.put('notes.txt', 'text/plain', bytes('plain'));
    await plain.close();

    const backend = await SQLiteProfilesBackend.open(dir);
    await backend.createProfile('alice', ['sessions', 'files']);
    await nobody(async () => {
      assert.equal((await sessions(backend).get('old'))?.title, 'before profiles');
      assert.equal(await text(await backend.fileStore.get('notes.txt')), 'plain');
      await sessions(backend).set('new', { id: 'new', version: '1' });
    });
    await as('alice', async () => {
      assert.equal(await sessions(backend).get('old'), null, 'an isolated namespace does not read the base');
      await sessions(backend).set('private', { id: 'private', version: '1' });
      await backend.fileStore.put('mine.txt', 'text/plain', bytes('alice'));
    });
    await backend.close();

    const again = await SQLiteStorageBackend.open(dir);
    const { items } = await again.createStore<Doc>('sessions').query({});
    assert.deepEqual(items.map(d => d.id).sort(), ['new', 'old'], 'the plain backend sees base rows and no partition rows');
    assert.equal(await again.fileStore.get('mine.txt'), null);
    assert.ok(!(await again.namespaces()).some(ns => ns.endsWith('_partition')), 'no partitioned table poses as a namespace');
    await again.close();
  });
});

test('isolated namespaces are private per profile; others fall through to base', async () => {
  await withBackend(async backend => {
    await backend.createProfile('alice', ['sessions']);
    await backend.createProfile('bob',   ['sessions']);
    await as('alice', () => sessions(backend).set('s', { id: 's', version: '1', title: 'alice' }));
    await as('bob',   () => sessions(backend).set('s', { id: 's', version: '1', title: 'bob' }));
    await as('alice', () => backend.createStore<Doc>('skills').set('k', { id: 'k', version: '1' }));

    assert.equal((await as('alice', () => sessions(backend).get('s')))?.title, 'alice');
    assert.equal((await as('bob',   () => sessions(backend).get('s')))?.title, 'bob');
    assert.equal(await nobody(() => sessions(backend).get('s')), null);
    assert.ok(await as('bob', () => backend.createStore<Doc>('skills').get('k')), 'skills is not isolated, so it is shared base');

    const cas = await as('alice', () => sessions(backend).cas('s', '1', { id: 's', version: '2', title: 'alice 2' }));
    assert.equal(cas.ok, true);
    assert.equal((await as('bob', () => sessions(backend).get('s')))?.version, '1', 'a CAS touches its own partition only');
    assert.equal(await as('bob', () => sessions(backend).delete('s')), true);
    assert.ok(await as('alice', () => sessions(backend).get('s')), 'nor does a delete');
  });
});

test('a query of a partition holding shared items is pushed down over both, filtered, sorted and paged', async () => {
  await withBackend(async backend => {
    await backend.createProfile('alice', ['sessions']);
    await backend.createProfile('bob',   ['sessions']);
    await as('alice', async () => {
      for (const n of [1, 3, 5]) await sessions(backend).set(`a${n}`, { id: `a${n}`, version: '1', n });
      await backend.share('sessions', 'a3', 'bob');
      await backend.share('sessions', 'a5', 'bob');
    });
    await nobody(async () => {
      await sessions(backend).set('b4', { id: 'b4', version: '1', n: 4 });
      await backend.share('sessions', 'b4', 'bob');
    });
    await as('bob', async () => {
      for (const n of [2, 6]) await sessions(backend).set(`o${n}`, { id: `o${n}`, version: '1', n });
      const store = sessions(backend);

      const all = await store.query({ sort: [{ field: 'n', dir: 'asc' }] });
      assert.deepEqual(all.items.map(d => d.id), ['o2', 'a3', 'b4', 'a5', 'o6']);

      const seen: string[] = [];
      let page = await store.query({ where: { op: 'gt', field: 'n', value: 2 }, sort: [{ field: 'n', dir: 'desc' }], limit: 2 });
      assert.equal(page.total, 4);
      for (;;) {
        seen.push(...page.items.map(d => d.id));
        if (page.cursor === undefined) break;
        page = await store.query({ cursor: page.cursor });
      }
      assert.deepEqual(seen, ['o6', 'a5', 'b4', 'a3']);
    });
    await as('alice', () => sessions(backend).set('a3', { id: 'a3', version: '2', n: 30 }));
    assert.equal((await as('bob', () => sessions(backend).get('a3')))?.n, 30, 'a share reads the owner\'s live row');
  });
});

test('a write to a shared-in item is refused as a branded ReadOnlyError; a delete only unshares', async () => {
  await withBackend(async backend => {
    await backend.createProfile('Matt', ['sessions']);
    await nobody(async () => {
      await sessions(backend).set('s1', { id: 's1', version: '1' });
      await backend.share('sessions', 's1', 'Matt');
    });
    await as('Matt', async () => {
      const store = sessions(backend);
      const doc   = await store.get('s1');
      assert.ok(doc);
      const e = await store.cas('s1', doc.version, { ...doc, version: '2' }).then(() => undefined, (x: unknown) => x);
      assert.ok(isReadOnlyError(e), String(e));
      assert.equal(e.owner, '');
      assert.match(e.message, /shared by "global"/);
      await assert.rejects(store.set('s1', { id: 's1', version: '3' }), isReadOnlyError);

      assert.deepEqual(await backend.sharedInOwners('sessions'), { s1: '' });
      assert.equal(await ownerAction(backend, { namespace: 'sessions', id: 's1' }).then(r => (r as { owner: unknown }).owner), 'global');

      assert.equal(await store.delete('s1'), true);
      assert.equal(await store.get('s1'), null);
    });
    assert.ok(await nobody(() => sessions(backend).get('s1')), 'the owner\'s row is untouched by the sharee\'s delete');
  });
});

test('share refuses what it cannot do, and the whole-namespace form passes over it', async () => {
  await withBackend(async backend => {
    await backend.createProfile('alice', ['sessions']);
    await backend.createProfile('bob',   ['sessions']);
    await backend.createProfile('carol', ['skills']);
    await as('alice', async () => {
      await sessions(backend).set('x', { id: 'x', version: '1' });
      await sessions(backend).set('y', { id: 'y', version: '1' });
    });
    await as('bob', async () => {
      await sessions(backend).set('x', { id: 'x', version: '1' });
      await sessions(backend).set('z', { id: 'z', version: '1' });
    });

    await as('alice', async () => {
      await assert.rejects(backend.share('sessions', 'x', 'bob'),     /has a "x" of its own/);
      await assert.rejects(backend.share('sessions', 'nope', 'bob'),  /No "nope" in "sessions"/);
      await assert.rejects(backend.share('sessions', 'x', 'carol'),   /doesn't isolate "sessions"/);
      await assert.rejects(backend.share('sessions', 'x', 'dave'),    /Unknown target profile/);
      await assert.rejects(backend.share('settings', 'x', 'bob'),     /shared globally/);
      await backend.share('sessions', '*', 'bob');
    });
    await as('bob', async () => {
      assert.deepEqual(await backend.sharedInOwners('sessions'), { y: 'alice' }, 'x was passed over: bob owns one');
      await backend.createProfile('dave', ['sessions']);
      await assert.rejects(backend.share('sessions', 'y', 'dave'), /itself shared in/);
    });
    await as('alice', () => backend.unshare('sessions', '*', 'bob'));
    assert.deepEqual(await as('bob', () => backend.sharedInOwners('sessions')), {});
  });
});

test('copy writes rows the target owns, and replaces a share of the same item', async () => {
  await withBackend(async backend => {
    await backend.createProfile('alice', ['sessions']);
    await backend.createProfile('bob',   ['sessions']);
    await as('alice', async () => {
      await sessions(backend).set('a', { id: 'a', version: '1', title: 'one' });
      await sessions(backend).set('b', { id: 'b', version: '1' });
      await backend.share('sessions', 'a', 'bob');
      await backend.copy('sessions', '*', 'bob');
    });
    await as('bob', async () => {
      assert.deepEqual(await backend.sharedInOwners('sessions'), {}, 'the copy supersedes the share');
      await sessions(backend).set('a', { id: 'a', version: '2', title: 'bob\'s now' });
    });
    assert.equal((await as('alice', () => sessions(backend).get('a')))?.title, 'one', 'the copy is independent');
    assert.deepEqual((await as('bob', () => sessions(backend).query({}))).items.map(d => d.id).sort(), ['a', 'b']);
  });
});

test('files: isolated per profile, shared read-only, unshared by delete, copied as the target\'s own', async () => {
  await withBackend(async backend => {
    await backend.createProfile('alice', ['files']);
    await backend.createProfile('bob',   ['files']);
    await nobody(() => backend.fileStore.put('base.txt', 'text/plain', bytes('base')));
    await as('alice', async () => {
      assert.equal(backend.filePartition(), 'alice');
      await backend.fileStore.put('a.txt', 'text/plain', bytes('alice'), { namespace: 'workspace' });
      await backend.fileStore.put('b.txt', 'text/plain', bytes('alice b'));
      assert.deepEqual(await ids(backend.fileStore), ['a.txt', 'b.txt']);
      await backend.share('files', 'a.txt', 'bob');
    });
    await as('bob', async () => {
      await backend.fileStore.put('own.txt', 'text/plain', bytes('bob'));
      assert.deepEqual(await ids(backend.fileStore), ['a.txt', 'own.txt']);
      assert.equal(await text(await backend.fileStore.get('a.txt')), 'alice');
      assert.equal(await text(await backend.fileStore.getByName('a.txt', 'workspace')), 'alice');
      const filtered = await queryFiles(backend.fileStore, { where: { op: 'eq', field: 'namespace', value: 'workspace' } });
      assert.deepEqual(filtered, ['a.txt'], 'a query finds a shared-in file');
      await assert.rejects(backend.fileStore.put('a.txt', 'text/plain', bytes('x')), isReadOnlyError);
      assert.equal((await backend.ownerOf('files', 'a.txt'))?.id, 'alice');
      await backend.fileStore.delete('a.txt');
      assert.equal(await backend.fileStore.get('a.txt'), null);
    });
    assert.equal(await as('alice', async () => text(await backend.fileStore.get('a.txt'))), 'alice');

    await as('alice', () => backend.copy('files', 'b.txt', 'bob'));
    await as('bob', async () => {
      const h = await backend.fileStore.get('b.txt');
      assert.equal(await text(h), 'alice b');
      await backend.fileStore.put('b.txt', 'text/plain', bytes('bob b'));
    });
    assert.equal(await as('alice', async () => text(await backend.fileStore.get('b.txt'))), 'alice b');
    assert.equal(await nobody(async () => text(await backend.fileStore.get('base.txt'))), 'base');
  });
});

test('namespaces() lists what the current principal would read', async () => {
  await withBackend(async backend => {
    await backend.createProfile('alice', ['sessions', 'notes']);
    await nobody(() => backend.createStore<Doc>('skills').set('k', { id: 'k', version: '1' }));
    await as('alice', () => backend.createStore<Doc>('notes').set('n', { id: 'n', version: '1' }));
    await nobody(() => sessions(backend).set('s', { id: 's', version: '1' }));

    const mine = await as('alice', () => backend.namespaces());
    assert.ok(mine.includes('notes') && mine.includes('skills'));
    assert.ok(!mine.includes('sessions'), 'alice isolates sessions and holds none');
    const theirs = await nobody(() => backend.namespaces());
    assert.ok(theirs.includes('sessions') && !theirs.includes('notes'));
  });
});

test('profiles and shares survive a reopen, and visibility follows the shares', async () => {
  await withDir(async dir => {
    const first = await SQLiteProfilesBackend.open(dir);
    await first.createProfile('alice', ['sessions']);
    await first.createProfile('bob',   ['sessions']);
    await as('alice', async () => {
      await sessions(first).set('s', { id: 's', version: '1' });
      await first.share('sessions', 's', 'bob');
    });
    await first.close();

    const backend = await SQLiteProfilesBackend.open(dir);
    try {
      assert.deepEqual(backend.listProfiles().map(p => p.id).sort(), ['alice', 'bob']);
      const change = { kind: '@matatbread/matbot-plugin-api#ItemChange' as never, namespace: 'sessions', id: 's', origin: { id: 'alice', type: 'user' as const } };
      assert.equal(backend.visible({ ...change, viewer: { id: 'bob',   type: 'user' } }), true, 'shared in');
      assert.equal(backend.visible({ ...change, viewer: { id: 'carol', type: 'user' } }), false, 'base viewer, alice\'s partition');
      assert.ok(await as('bob', () => sessions(backend).get('s')));
    } finally {
      await backend.close();
    }
  });
});

// Drive the real `share` tool: its presentation of the backend's answer.
async function ownerAction(backend: SQLiteProfilesBackend, args: { namespace: string; id: string }): Promise<unknown> {
  const tool = createShareTool(() => backend, () => undefined);
  for await (const ev of tool.executor.execute({ action: 'owner', ...args }, {} as never)) {
    if (ev.type === 'result') return ev.value;
    if (ev.type === 'error')  throw new Error(ev.message);
  }
  throw new Error('the owner action yielded no result');
}
