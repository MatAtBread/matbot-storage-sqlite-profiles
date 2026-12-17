import type { DatabaseSync } from 'node:sqlite';
import type {
  FileFilter, FileHandle, ImplementationOf, Notifier, Principal, QueryResult, StorageBackend, Store, StoreQuery,
  VisibilityQuery,
} from '@matatbread/matbot-plugin-api';
import { readOnlyError } from '@matatbread/matbot-plugin-api';
import { tryCurrentPrincipal } from '@matatbread/matbot-core';
import {
  SQLiteStore, SQLiteFileStore, openDatabase, queryDocs, quoteIdent, classified, TABLE_SUFFIX, PARTITION_SUFFIX,
} from '@matatbread/matbot-storage-sqlite';
import {
  ProfileRouter, BASE, FILES_NS, PROFILE_REGISTRY_NS, type Profile, type ProfileDirectory,
} from '@matatbread/matbot-storage-profiles';

type Doc = { id: string; version: string };
type Reader<T extends Doc> = Pick<Store<T>, 'get' | 'query'>;

// Who reads what they do not own. One row per item shared into a partition: (namespace, target, id) names
// what the target reads, `owner` the partition holding it (BASE for the base layout). Ends in neither
// store suffix, so the plain backend's `namespaces()` never lists it.
const SHARE_TABLE = 'profile_share';

/**
 * Brands the backend, so this plugin can tell its own is already in force without `instanceof` (a hot
 * reload gives the module a fresh class identity). `Symbol.for` is one key across every copy, and it
 * reads through the host's forwarding proxy like any property.
 */
export const SQLITE_PROFILES: unique symbol = Symbol.for('@matatbread/matbot-storage-sqlite-profiles#backend');

export function isSQLiteProfiles(backend: unknown): boolean {
  return backend !== null && typeof backend === 'object'
    && (backend as { [SQLITE_PROFILES]?: unknown })[SQLITE_PROFILES] === true;
}

/**
 * The SQLite backend, partitioned per principal. Profiles, routing and the shared-in index are the
 * {@link ProfileRouter}'s, as they are for the filesystem profiles backend; this is SQLite's half.
 *
 * The base partition IS the plain SQLite backend's layout in the same `matbot.db`: a table per namespace,
 * `file_meta` for files, read and written by the very same stores. So the default principal, every
 * namespace a profile does not isolate, and everything written before profiles were installed, are
 * exactly what `@matatbread/matbot-storage-sqlite` reads, and either plugin can replace the other over one
 * database.
 *
 * A profile's partition is its rows of the partitioned tables (`<ns>_partition`, keyed by partition and
 * id). Sharing an item is a row in {@link SHARE_TABLE} rather than a symlink: a partition reads its own
 * rows and the rows shared into it, one UNION that a query is pushed down over whole, so a filtered,
 * sorted, paged query of a partition holding shared items is still answered by SQLite.
 *
 * Every statement is synchronous (node:sqlite), so a transaction never spans an await and no two
 * operations of this process interleave inside one.
 */
export class SQLiteProfilesBackend implements StorageBackend, ProfileDirectory {
  readonly fileStore: ImplementationOf<'MediaStore'>;

  private readonly db:        DatabaseSync;
  private readonly router:    ProfileRouter;
  // The stores of what each partition OWNS, per (partition, namespace) and per partition for files.
  // Constructing one creates its table, so they are made once and kept.
  private readonly ownDocs  = new Map<string, Store<Doc>>();
  private readonly ownFiles = new Map<string, ImplementationOf<'MediaStore'>>();
  private readonly files    = new Map<string, ImplementationOf<'MediaStore'>>();

  private constructor(db: DatabaseSync, router: ProfileRouter) {
    this.db     = db;
    this.router = router;
    const pick  = (): ImplementationOf<'MediaStore'> => this.filesOf(this.router.route(FILES_NS));
    this.fileStore = {
      put:       (name, mime, data, opts) => pick().put(name, mime, data, opts),
      putTemp:   (name, mime, data)       => pick().putTemp(name, mime, data),
      get:       id                       => pick().get(id),
      getByName: (name, ns)               => pick().getByName(name, ns),
      delete:    id                       => pick().delete(id),
      list:      filter                   => pick().list(filter),
    };
  }

  get [SQLITE_PROFILES](): true { return true; }

  static async open(dotData: string): Promise<SQLiteProfilesBackend> {
    const db = openDatabase(dotData);
    db.exec(`CREATE TABLE IF NOT EXISTS ${SHARE_TABLE} (
      namespace TEXT NOT NULL,
      target    TEXT NOT NULL,
      id        TEXT NOT NULL,
      owner     TEXT NOT NULL,
      PRIMARY KEY (namespace, target, id)
    )`);
    const router  = await ProfileRouter.load(classified(new SQLiteStore<Profile>(db, PROFILE_REGISTRY_NS)));
    const backend = new SQLiteProfilesBackend(db, router);
    const shares  = db.prepare(`SELECT namespace, target, id FROM ${SHARE_TABLE}`).all() as unknown as ShareRow[];
    for (const s of shares) router.noteSharedIn(s.target, s.namespace, s.id);
    return backend;
  }

  async close(): Promise<void> {
    this.db.close();
  }

  // ── StorageBackend ─────────────────────────────────────────────────────────────

  createStore<T extends Doc>(namespace: string): Store<T> {
    this.router.observe(namespace);
    const read = (): Reader<T> => this.readerOf<T>(this.router.route(namespace), namespace);
    return {
      get:    id                    => read().get(id),
      query:  q                     => read().query(q),
      // Deleting an item shared IN is un-sharing it: the owner's row is never touched.
      delete: (id, expectedVersion) => this.deleteOrUnshare(namespace, id, expectedVersion),
      set:    async (id, value)          => { this.guardWrite(namespace, id); return this.own<T>(this.router.route(namespace), namespace).set(id, value); },
      cas:    async (id, expected, next) => { this.guardWrite(namespace, id); return this.own<T>(this.router.route(namespace), namespace).cas(id, expected, next); },
    };
  }

  /**
   * The namespaces the CURRENT principal would read something from. Each namespace with a table of either
   * layout is a candidate, kept if what this principal's route reads of it — the base table, or a
   * partition's own and shared-in rows — holds anything.
   */
  async namespaces(): Promise<string[]> {
    const principalId = tryCurrentPrincipal()?.id;
    const tables = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')`,
    ).all(`%\\${TABLE_SUFFIX}`, `%\\${PARTITION_SUFFIX}`) as unknown as Array<{ name: string }>;

    const candidates = new Set<string>();
    for (const { name } of tables) {
      const suffix = name.endsWith(TABLE_SUFFIX) ? TABLE_SUFFIX : PARTITION_SUFFIX;
      candidates.add(name.slice(0, -suffix.length));
    }
    const out: string[] = [];
    for (const ns of candidates) {
      const { total } = await this.readerOf(this.router.routeFor(principalId, ns), ns).query({ limit: 0 });
      if ((total ?? 0) > 0) out.push(ns);
    }
    return out.sort();
  }

  // ── ProfileDirectory: the medium-independent half ──────────────────────────────

  listProfiles(): Profile[]                                         { return this.router.listProfiles(); }
  createProfile(name: string, isolated?: string[]): Promise<Profile> { return this.router.createProfile(name, isolated); }
  setIsolated(id: string, isolated: string[]): Promise<Profile>      { return this.router.setIsolated(id, isolated); }
  deleteProfile(id: string): Promise<boolean>                        { return this.router.deleteProfile(id); }
  availableNamespaces(): string[]                                    { return this.router.availableNamespaces(); }
  visible(q: VisibilityQuery): boolean                               { return this.router.visible(q); }
  filePartition(): string | undefined                                { return this.router.filePartition(); }
  enterFilePartition<T>(token: string, fn: () => Promise<T>): Promise<T> { return this.router.enterFilePartition(token, fn); }
  attachNotifier(notifier: Notifier): void                           { this.router.attachNotifier(notifier); }

  // ── Sharing ────────────────────────────────────────────────────────────────────

  // Let `target` read an item the current principal owns: a row naming it, never a copy. `id` may be `'*'`,
  // every item the source owns; that form passes over an item it cannot share rather than failing on it.
  async share(namespace: string, id: string, target: string): Promise<void> {
    const ends = this.router.shareEnds('share', namespace, id, target);
    const glob = id === '*';
    for (const one of glob ? await this.ownIds(ends.source, namespace) : [id]) {
      const refusal = await this.cannotShare(namespace, one, ends.source, ends.target, target);
      if (refusal !== undefined) { if (glob) continue; throw new Error(refusal); }
      this.db.prepare(`INSERT OR IGNORE INTO ${SHARE_TABLE} (namespace, target, id, owner) VALUES (?, ?, ?, ?)`)
        .run(namespace, ends.target, one, ends.source);
      this.router.noteSharedIn(ends.target, namespace, one);
      this.router.announce('saved', 'share', namespace, one, ends.target);
    }
  }

  // Why `id` cannot be shared from `source` into `targetPart`, or undefined. A partition reads either its
  // own row or a shared one under an id, never both, which is what keeps a write to an id unambiguous: so
  // an item already shared in is shared from its owner, and a target with an item of its own under the id
  // cannot be given another.
  private async cannotShare(namespace: string, id: string, source: string, targetPart: string, target: string): Promise<string | undefined> {
    if (this.router.isSharedIn(source, namespace, id)) return `"${id}" is itself shared in — share it from its owner.`;
    if (!await this.owns(source, namespace, id)) {
      return namespace === FILES_NS ? `No file "${id}" to share.` : `No "${id}" in "${namespace}" to share.`;
    }
    if (await this.owns(targetPart, namespace, id)) return `"${target}" has a "${id}" of its own in "${namespace}", so it cannot also be shared one.`;
    const owner = this.shareOwner(namespace, targetPart, id);
    if (owner !== undefined && owner !== source) return `"${target}" already reads a "${id}" shared by "${owner || 'global'}".`;
    return undefined;
  }

  async unshare(namespace: string, id: string, target: string): Promise<void> {
    const targetPart = this.router.routeFor(target, namespace);
    if (targetPart === BASE) return;
    const ids = id === '*' ? this.router.sharedInIds(targetPart, namespace) : [id];
    for (const one of ids) this.unshareOne(namespace, one, targetPart);
  }

  private unshareOne(namespace: string, id: string, targetPart: string): void {
    this.dropShare(namespace, id, targetPart);
    this.router.announce('deleted', 'unshare', namespace, id, targetPart);
  }

  private dropShare(namespace: string, id: string, targetPart: string): void {
    this.db.prepare(`DELETE FROM ${SHARE_TABLE} WHERE namespace = ? AND target = ? AND id = ?`).run(namespace, targetPart, id);
    this.router.dropSharedIn(targetPart, namespace, id);
  }

  async ownerOf(namespace: string, id: string): Promise<Principal | undefined> {
    const part  = this.router.route(namespace);
    const owner = part === BASE ? undefined : this.shareOwner(namespace, part, id);
    return owner === undefined ? undefined : { id: owner, type: 'user' };
  }

  async sharedInOwners(namespace: string): Promise<Record<string, string>> {
    const part = this.router.route(namespace);
    const rows = this.db.prepare(`SELECT id, owner FROM ${SHARE_TABLE} WHERE namespace = ? AND target = ?`)
      .all(namespace, part) as unknown as Array<{ id: string; owner: string }>;
    return Object.fromEntries(rows.map(r => [r.id, r.owner]));
  }

  // Copy an item — or `'*'`, everything the source partition reads — into `target`'s partition as rows the
  // target owns. Ids are kept, so references within a copied set stay valid, and a shared-in source copies
  // its live content. An item the target was reading shared becomes its own: the share is dropped, so the
  // id names one row. SKILLS are not handled here: the share tool routes them through the SkillManager.
  async copy(namespace: string, id: string, target: string): Promise<void> {
    const ends = this.router.shareEnds('copy', namespace, id, target);
    if (namespace === FILES_NS) return this.copyFiles(id, ends.source, ends.target);

    const src   = this.readerOf<Doc>(ends.source, namespace);
    const dst   = this.own<Doc>(ends.target, namespace);
    const items = id === '*' ? (await src.query({})).items : [await src.get(id)];
    for (const item of items) {
      if (item === null) throw new Error(`No "${id}" in "${namespace}" to copy.`);
      if (this.router.isSharedIn(ends.target, namespace, item.id)) this.dropShare(namespace, item.id, ends.target);
      await dst.set(item.id, item);
      this.router.announce('saved', 'copy', namespace, item.id, ends.target);
    }
  }

  private async copyFiles(id: string, source: string, targetPart: string): Promise<void> {
    const src = this.filesOf(source);
    const dst = this.ownFilesOf(targetPart);
    const handles: FileHandle[] = [];
    if (id === '*') for await (const h of src.list()) handles.push(h);
    else {
      const h = await src.get(id);
      if (h === null) throw new Error(`No file "${id}" to copy.`);
      handles.push(h);
    }
    for (const h of handles) {
      if (this.router.isSharedIn(targetPart, FILES_NS, h.id)) this.dropShare(FILES_NS, h.id, targetPart);
      await dst.put(h.name, h.mimeType, h.stream(), {
        id: h.id,
        ...(h.namespace !== undefined ? { namespace: h.namespace } : {}),
        ...(h.sessionId !== undefined ? { sessionId: h.sessionId } : {}),
        ...(h.messageId !== undefined ? { messageId: h.messageId } : {}),
        ...(h.allowed   !== undefined ? { allowed:   h.allowed   } : {}),
        ...(h.originalName !== undefined ? { originalName: h.originalName } : {}),
      });
      this.router.announce('saved', 'copy', FILES_NS, h.id, targetPart);
    }
  }

  // ── Documents ──────────────────────────────────────────────────────────────────

  // What `part` owns of `namespace`: the plain table for base, the partition's rows otherwise.
  private own<T extends Doc>(part: string, namespace: string): Store<T> {
    const key = `${part}::${namespace}`;
    let store = this.ownDocs.get(key);
    if (store === undefined) {
      store = classified(part === BASE ? new SQLiteStore<Doc>(this.db, namespace) : new SQLiteStore<Doc>(this.db, namespace, part));
      this.ownDocs.set(key, store);
    }
    return store as unknown as Store<T>;
  }

  // What `part` reads of `namespace`. Base reads its own table, as nothing is ever shared into it. A
  // partition reads its own rows and, under each id shared into it, the owner's row.
  private readerOf<T extends Doc>(part: string, namespace: string): Reader<T> {
    if (part === BASE) return this.own<T>(BASE, namespace);
    const own = this.own<T>(part, namespace);
    this.own(BASE, namespace);                               // the UNION names both tables, so both must exist
    const partitioned = quoteIdent(`${namespace}${PARTITION_SUFFIX}`);
    const base        = quoteIdent(`${namespace}${TABLE_SUFFIX}`);
    const source = {
      text: `(SELECT id, doc FROM ${partitioned} WHERE part = ?
        UNION ALL SELECT s.id, t.doc FROM ${SHARE_TABLE} s JOIN ${base} t ON t.id = s.id
          WHERE s.namespace = ? AND s.target = ? AND s.owner = ''
        UNION ALL SELECT s.id, t.doc FROM ${SHARE_TABLE} s JOIN ${partitioned} t ON t.part = s.owner AND t.id = s.id
          WHERE s.namespace = ? AND s.target = ? AND s.owner <> '')`,
      params: [part, namespace, part, namespace, part],
    };
    return classified({
      get: async (id: string): Promise<T | null> => {
        const mine = await own.get(id);
        if (mine !== null) return mine;
        const owner = this.shareOwner(namespace, part, id);
        return owner === undefined ? null : this.own<T>(owner, namespace).get(id);
      },
      query: async (q: StoreQuery): Promise<QueryResult<T>> => queryDocs<T>(this.db, source, q),
    });
  }

  private async deleteOrUnshare(namespace: string, id: string, expectedVersion?: string): Promise<boolean> {
    const part = this.router.route(namespace);
    if (part !== BASE && this.router.isSharedIn(part, namespace, id)) {
      this.unshareOne(namespace, id, part);
      return true;
    }
    return this.own(part, namespace).delete(id, expectedVersion);
  }

  // A write to an item shared IN would create the target's own row under an id it reads from its owner.
  // Branded (not `new Error`): the turn pump tells it apart with isReadOnlyError() and reports it as the
  // turn's error rather than failing the mandatory persist at turn start.
  private guardWrite(namespace: string, id: string): void {
    const part = this.router.route(namespace);
    if (part === BASE || !this.router.isSharedIn(part, namespace, id)) return;
    throw readOnlyError(namespace, id, this.shareOwner(namespace, part, id) ?? BASE);
  }

  // ── Files ──────────────────────────────────────────────────────────────────────

  private ownFilesOf(part: string): ImplementationOf<'MediaStore'> {
    let store = this.ownFiles.get(part);
    if (store === undefined) {
      store = classified(part === BASE ? new SQLiteFileStore(this.db) : new SQLiteFileStore(this.db, part));
      this.ownFiles.set(part, store);
    }
    return store;
  }

  // The file area `part` reads: its own files and those shared into it, with the same read-only rule as
  // documents. Base is the plain file store, nothing being shared into it.
  private filesOf(part: string): ImplementationOf<'MediaStore'> {
    if (part === BASE) return this.ownFilesOf(BASE);
    const cached = this.files.get(part);
    if (cached !== undefined) return cached;

    const own    = this.ownFilesOf(part);
    const shared = (id: string): ImplementationOf<'MediaStore'> | undefined => {
      const owner = this.shareOwner(FILES_NS, part, id);
      return owner === undefined ? undefined : this.ownFilesOf(owner);
    };
    const guard  = (id: string | undefined): void => {
      if (id === undefined || !this.router.isSharedIn(part, FILES_NS, id)) return;
      throw readOnlyError(FILES_NS, id, this.shareOwner(FILES_NS, part, id) ?? BASE);
    };
    const store: ImplementationOf<'MediaStore'> = {
      put:       async (name, mime, data, opts) => { guard(opts?.id ?? name); return own.put(name, mime, data, opts); },
      putTemp:   async (name, mime, data)       => { guard(name); return own.putTemp(name, mime, data); },
      get:       async id         => (await own.get(id)) ?? (await shared(id)?.get(id)) ?? null,
      getByName: async (name, ns) => (await own.getByName(name, ns)) ?? (await shared(name)?.getByName(name, ns)) ?? null,
      delete:    async id         => {
        if (this.router.isSharedIn(part, FILES_NS, id)) return this.unshareOne(FILES_NS, id, part);
        return own.delete(id);
      },
      list:      filter           => this.listFiles(own, part, filter),
    };
    this.files.set(part, store);
    return store;
  }

  // Own files, then each owner's files that are shared in — listed through the owner's store so the filter
  // is the store's own, never a second copy of it.
  private async *listFiles(own: ImplementationOf<'MediaStore'>, part: string, filter?: FileFilter): AsyncIterable<FileHandle> {
    yield* own.list(filter);
    const rows = this.db.prepare(`SELECT id, owner FROM ${SHARE_TABLE} WHERE namespace = ? AND target = ?`)
      .all(FILES_NS, part) as unknown as Array<{ id: string; owner: string }>;
    const byOwner = new Map<string, Set<string>>();
    for (const r of rows) byOwner.set(r.owner, (byOwner.get(r.owner) ?? new Set()).add(r.id));
    for (const [owner, ids] of byOwner) {
      for await (const h of this.ownFilesOf(owner).list(filter)) if (ids.has(h.id)) yield h;
    }
  }

  // ── Shared helpers ─────────────────────────────────────────────────────────────

  private shareOwner(namespace: string, targetPart: string, id: string): string | undefined {
    const row = this.db.prepare(`SELECT owner FROM ${SHARE_TABLE} WHERE namespace = ? AND target = ? AND id = ?`)
      .get(namespace, targetPart, id) as unknown as { owner: string } | undefined;
    return row?.owner;
  }

  private async owns(part: string, namespace: string, id: string): Promise<boolean> {
    return namespace === FILES_NS
      ? (await this.ownFilesOf(part).get(id)) !== null
      : (await this.own(part, namespace).get(id)) !== null;
  }

  // Ids of everything `part` owns in `namespace`, for the `*` fan-out of `share`.
  private async ownIds(part: string, namespace: string): Promise<string[]> {
    if (namespace !== FILES_NS) return (await this.own(part, namespace).query({})).items.map(d => d.id);
    const ids: string[] = [];
    for await (const h of this.ownFilesOf(part).list()) ids.push(h.id);
    return ids;
  }
}

interface ShareRow { namespace: string; target: string; id: string }
