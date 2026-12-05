import type { MatbotPluginSpec, MatbotMachine } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';
import { installProfileServices } from '@matatbread/matbot-storage-profiles';
import { SQLiteProfilesBackend, isSQLiteProfiles } from './backend.ts';

export { SQLiteProfilesBackend, SQLITE_PROFILES, isSQLiteProfiles } from './backend.ts';

// Set when THIS module's storageBackend.open() runs — the boot pre-scan. A hot reload gives the plugin a
// fresh module whose open() is not called, so the flag stays false and setup() looks at what is in force.
let openedByPreScan = false;
let uninstall: (() => void) | undefined;

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,

  // The boot pre-scan opens it before the services object exists (list it before any plugin whose
  // setup() calls createStore).
  storageBackend: {
    open: async (dataDir: string) => { openedByPreScan = true; return SQLiteProfilesBackend.open(dataDir); },
  },

  async setup(services: MatbotMachine) {
    // Hot-loaded: put the backend in force, as the plain SQLite plugin does. Unlike the filesystem profiles
    // plugin this is a medium of its own, not a layout of the host's, so it displaces whatever is in force
    // and has nothing to re-wrap when that comes back. The swap lands at the next quiescent edge, and
    // unloading the plugin reverts it.
    if (!openedByPreScan && !isSQLiteProfiles(services.StorageBackend)) {
      if (services.dataDir === undefined) {
        console.warn('[storage-sqlite-profiles] the host gives no data directory, so there is nowhere to keep the database.');
        return;
      }
      await services.register('StorageBackend', await SQLiteProfilesBackend.open(services.dataDir));
    }
    uninstall = await installProfileServices(services);
  },

  async teardown() {
    uninstall?.();
    uninstall = undefined;
  },
};
