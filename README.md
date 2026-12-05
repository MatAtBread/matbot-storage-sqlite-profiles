# @matatbread/matbot-storage-sqlite-profiles

A [matbot](https://github.com/MatAtBread/matbot) storage plugin: the SQLite backend, with storage
profiles. Each profile keeps the namespaces it isolates (`sessions` by default) in its own partition of
the same database, and an item can be shared from one profile to another, or copied into it.

It is what `@matatbread/matbot-storage-sqlite` and `@matatbread/matbot-storage-profiles` do between them,
for an installation that wants both. Those two do not combine: the profiles plugin partitions the
filesystem layout, and only one storage backend is ever in force.

Node only (`node:sqlite`).

## Install

List it first in `plugins:`, before any plugin whose `setup()` opens a store, and **instead of** both
`matbot-storage-sqlite` and `matbot-storage-profiles`:

```yaml
plugins:
  - '@matatbread/matbot-storage-sqlite-profiles'
```

It can also be added while matbot runs (`plugin add`). The swap to it lands at the next quiescent edge,
and removing the plugin puts back the backend the host started with.

## Your existing SQLite data

The base partition is exactly the plain SQLite backend's: the same `matbot.db` in the data directory, a
table per namespace, `file_meta` for files, read and written by the same code. So the default principal,
every namespace a profile does not isolate, and everything written before this plugin was installed are
what `matbot-storage-sqlite` reads. Either plugin can replace the other over one database, and nothing is
migrated in either direction.

What a profile isolates is kept in tables the plain backend does not list (`<namespace>_partition`,
`partitioned_file_meta`, and the shares in `profile_share`), so switching back to the plain plugin shows
the unprofiled data and no profile's.

There is no migration from the **filesystem** profiles plugin. `@matatbread/matbot-storage-copy` copies
what the backend shows the principal running it, so it carries the base data across, but profiles'
partitions and shares do not arrive as partitions and shares.

## Tools

The same `profile_action` and `share` tools as `matbot-storage-profiles`, from that package, so the web UI
shows its profile selector exactly as it does there. Selecting a profile is the browser's concern (the
`x-matbot-principal` request header); see `@matatbread/matbot-frontend-web`.

| Tool | Actions |
|---|---|
| `profile_action` | `list`, `available_namespaces`, `create`, `set_isolated`, `delete` |
| `share` | `share` (default), `unshare`, `copy`, `owner` |

## Sharing, in a database

A shared item is a row in `profile_share` naming the item, the profile reading it and the partition that
owns it. The profile reads the owner's row live: a partition's view of a namespace is its own rows and
those shared into it, one `UNION ALL` that a filtered, sorted, paged query is pushed down over whole, as
the plain backend pushes a query down over one table.

The rules are the filesystem plugin's, with two refusals it lacks:

- A shared item is read-only to the profile it is shared with. A write to it is refused with the branded
  `ReadOnlyError`, and deleting it only takes the share away.
- An item that is itself shared in is shared from its owner, not passed along.
- A profile cannot be shared an item under an id it already has one of its own under, nor two items
  under one id. Each id names one row, so a write to it is never ambiguous. (`share` with an id of `*`
  passes over such items rather than failing.)
- `copy` gives the target rows of its own, keeping ids. An item the target was reading shared becomes its
  own copy, and the share is dropped.

Files are one axis (`files`), as in the filesystem plugin: a profile isolating it keeps its whole file
area in its partition.

## Not in scope

As with `matbot-storage-profiles`, this is an example of partitioning rather than a security boundary:
any client may assert any profile through the request header, and there is no authentication on choosing
one. Sharing is not gated. It is an item's owner using their own authority over it.

Deleting a profile removes its registry entry only. Its rows, and shares naming it, stay, so recreating
the name reattaches them.

## Developing

Until the matbot release carrying the exports this uses is published, develop against a matbot checkout:

```sh
npm run link-checkout            # links ../matbot's packages, TypeScript and Node types into node_modules
npm run link-checkout -- /path/to/matbot
npm run typecheck
npm test
```
