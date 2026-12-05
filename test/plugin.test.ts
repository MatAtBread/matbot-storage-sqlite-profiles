import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleMachine, installPrincipalCarrier, installUsageCarrier, ProviderRegistryImpl, quiesced } from '@matatbread/matbot-core';
import { createAlsPrincipalCarrier, createAlsUsageCarrier, EnvFileVault, nodePluginMembers } from '@matatbread/matbot-host-node';
import { FilesystemStorageBackend, filesystemRoot } from '@matatbread/matbot-storage-filesystem';
import { asProfileDirectory } from '@matatbread/matbot-storage-profiles';
import { isSQLiteProfiles } from '../src/backend.ts';

const pluginDir = fileURLToPath(new URL('..', import.meta.url));

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) { await quiesced(); await new Promise(r => setTimeout(r, 10)); }
}

test('hot-loaded, it comes into force with the profile tools; unloaded, the host\'s backend is back', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-sqlite-profiles-plugin-'));
  const dataDir = join(dir, '.data');
  await writeFile(join(dir, '.env'), '');
  installPrincipalCarrier(createAlsPrincipalCarrier());
  installUsageCarrier(createAlsUsageCarrier());
  const { services, loaded, dispose } = assembleMachine({
    bootBackend: new FilesystemStorageBackend(dataDir),
    vault:       await EnvFileVault.open(join(dir, '.env')),
    providers:   new ProviderRegistryImpl([]),
    version:     'test',
    host: machine => ({ ...nodePluginMembers(machine, pluginDir), isSubAgent: () => false, dataDir }),
  });
  t.after(async () => { await dispose(); await rm(dir, { recursive: true, force: true }); });
  loaded();

  await services.loadPlugin(pluginDir);
  await settle();
  assert.ok(isSQLiteProfiles(services.StorageBackend), 'the swap to this backend landed');
  assert.ok(asProfileDirectory(services.StorageBackend), 'and it offers the profile facet');
  assert.ok(services.tools.list().some(tool => tool.name === 'profile_action'));
  assert.ok(services.tools.list().some(tool => tool.name === 'share'));

  await services.unloadPlugin(pluginDir);
  await settle();
  assert.equal(filesystemRoot(services.StorageBackend), dataDir);
  assert.ok(!services.tools.list().some(tool => tool.name === 'profile_action'));
});
