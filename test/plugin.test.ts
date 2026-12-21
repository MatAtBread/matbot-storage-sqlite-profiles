import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleMachine, ProviderRegistryImpl, VaultImpl } from '@matatbread/matbot-core';
import { createHost, installCarriers } from '@matatbread/matbot-host-node';
import { FilesystemStorageBackend, filesystemRoot } from '@matatbread/matbot-storage-filesystem';
import { asProfileDirectory } from '@matatbread/matbot-storage-profiles';
import { isSQLiteProfiles } from '../src/backend.ts';

const pluginDir = fileURLToPath(new URL('..', import.meta.url));

// A storage swap lands at the machine's next quiescent edge, after the load returns: wait for it to show.
async function until(ok: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) { if (ok()) return; await new Promise(r => setTimeout(r, 10)); }
  assert.fail(`timed out waiting for ${what}`);
}

test('hot-loaded, it comes into force with the profile tools; unloaded, the host\'s backend is back', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-sqlite-profiles-plugin-'));
  const dataDir = join(dir, '.data');
  installCarriers();
  const { services, loaded, dispose } = assembleMachine({
    bootBackend: new FilesystemStorageBackend(dataDir),
    vault:       new VaultImpl({}),
    providers:   new ProviderRegistryImpl([]),
    version:     'test',
    host:        createHost({ projectDir: pluginDir, dataDir }),
  });
  t.after(async () => { await dispose(); await rm(dir, { recursive: true, force: true }); });
  loaded();

  await services.loadPlugin(pluginDir);
  await until(() => isSQLiteProfiles(services.StorageBackend), 'the swap to this backend');
  assert.ok(asProfileDirectory(services.StorageBackend), 'and it offers the profile facet');
  assert.ok(services.tools.list().some(tool => tool.name === 'profile_action'));
  assert.ok(services.tools.list().some(tool => tool.name === 'share'));

  await services.unloadPlugin(pluginDir);
  await until(() => filesystemRoot(services.StorageBackend) === dataDir, 'the host\'s backend to come back');
  assert.ok(!services.tools.list().some(tool => tool.name === 'profile_action'));
});
