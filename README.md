# migr_ts

A CLI tool for migrating Salesforce records between orgs (or to/from files). It automatically discovers and migrates related records, resolves circular dependencies, matches existing records to avoid duplicates, and applies configurable "solvers" to fix errors during migration.

## Features

- **Relationship discovery** — starting from a set of record IDs, recursively fetches referenced records (lookups, master-detail, even IDs embedded in text/formula fields) up to a configurable depth
- **Value lookups** — follow text fields that name other records by a shared value (a UUID, a business key) instead of by ID, in either direction
- **Circular dependency resolution** — detects dependency cycles, temporarily clears required lookups, and restores them after all records are created
- **Matchers** — identify records that already exist in the target org (by name, developer name, or any field mapping) so they are reused instead of duplicated
- **Solvers** — pattern-based error handlers that automatically fix field values, skip records, retry with backoff, extract IDs from error messages, and more
- **Files** — moves the contents behind ContentVersion/ContentDocument, and reattaches them to the records they were on
- **Resumable migrations** — a per-target history file maps source IDs to target IDs, so re-runs skip already-migrated records
- **File mode** — serialize records to JSON or a SQLite database instead of inserting, or load from either instead of a source org
- **Anonymization** — obfuscate or sanitize email fields during migration
- **Records on disk** — for record sets too large for memory, keep the fetched records in a scratch SQLite database instead, optionally encrypted, deleted when the run ends
- **Anonymous Apex hooks** — run scripts in the target org before and after a confirmed migration, to disable automation and put it back
- **Interactive terminal UI** — full-screen TUI with progress, error resolution prompts, and the ability to add solvers on the fly (or run fully automated with `fullAuto`)
- **Record paths** — every retrieved record remembers the chain of lookups and child relationships that led to it from a requested record; press Tab in the TUI to browse the records by type and see each one's path, even while they are still being fetched

## Requirements

- Node.js 22.5+ (the SQLite export and the on-disk record store use the built-in `node:sqlite` module, added in 22.5)
- [Salesforce CLI](https://developer.salesforce.com/tools/salesforcecli) with authenticated orgs — the tool connects via org aliases using `@salesforce/core` — or direct instance URL + access token auth (`sourceOrgUrl` / `sourceOrgToken` and `targetOrgUrl` / `targetOrgToken`)

## Usage

Download `bundle.js` from the [latest release](https://github.com/mpekacki/migr_ts/releases/latest) and run it with Node — the bundle is self-contained, so no `npm install` is needed next to it:

```bash
node bundle.js -c config.json [-o output.log] [-d] [-p]
```

Or build it from source:

```bash
npm install
npm run build
node bundle.js -c config.json
```

| Flag | Description |
|------|-------------|
| `-c, --config-json <path>` | Path to the config file (required, except with `--dump-store`) |
| `-o, --output-file <path>` | Save output logs to a file |
| `-d, --debug` | Enable debug mode |
| `-p, --plain` | Use the plain streaming UI instead of the full-screen TUI |
| `--dump-store <path>` | Print what a kept record store holds as JSON, and exit — see [Keeping records on disk](#keeping-records-on-disk) |

### Before you point it at something you care about

The tool **inserts records into the target org**. It asks for confirmation first, showing what it is about to migrate — and in the TUI, Tab opens every retrieved record grouped by type, with the path of lookups and child relationships that pulled each one in (Enter steps up a path, typing filters by id, name or type, Esc goes back). The view is available from the first fetched record - it fills in live while fetching runs - until the run ends. `fullAuto.enabled` and `fullAuto.skipConfirmation` both skip the prompt, so read a run's plan at least once before automating it; the plain UI and the log carry each record's path on its `fetching record` line.

It also **writes a history file** — `{targetOrg}__history.json` in the working directory, unless `historyFilePath` says otherwise. That file is what makes a run resumable: a re-run skips records already mapped in it. Delete it to force a fresh migration, and keep in mind it holds source-to-target ID pairs for the org you migrated into.

Two cheap ways to rehearse: set `targetSqlite` (or `targetFile`) to export the record graph without touching an org, or set `files.enabled: false` to leave file contents behind while you check the shape of what gets pulled in.

## Access tokens

An org connected by alias needs nothing else: the Salesforce CLI keeps its credentials encrypted. An org connected by URL needs an access token, and a token written into the config travels wherever the config does. Two ways keep it out:

- **A token file** — `sourceOrgTokenFile` / `targetOrgTokenFile` name a file holding just the token. Keep it outside the project and readable only by you (`chmod 600` on Linux/macOS; on Windows, a file in your user profile is private by default).
- **Environment variables** — with neither a token nor a token file in the config, the token is read from `MIGR_TS_SOURCE_ORG_TOKEN` / `MIGR_TS_TARGET_ORG_TOKEN`. This is how CI systems pass secrets, and it works the same on every platform:

  ```bash
  export MIGR_TS_SOURCE_ORG_TOKEN=$(sf org display -o src --json | jq -r .result.accessToken)
  ```
  ```powershell
  $env:MIGR_TS_SOURCE_ORG_TOKEN = (sf org display -o src --json | ConvertFrom-Json).result.accessToken
  ```

What the config names wins over the environment. There is no command-line option for a token on purpose: command lines show up in process listings and shell history. If you have a token but no alias, `sf org login access-token --instance-url <url> --alias <alias>` stores it with the Salesforce CLI, after which the alias works.

## Configuration

[config.json](config.json) is a starting point rather than an exhaustive one: it carries a curated set of matchers for the standard and setup objects a migration usually drags in, plus a couple of solvers. The full field list is below.

The config is read as JSON with comments: `//` line comments, `/* */` block comments and trailing commas are all accepted, so you can annotate entries or switch one off by commenting it out. Editors flag comments in a `.json` file unless they are told it is JSONC (in VS Code, the language mode in the status bar), or you can name the file `.jsonc` — the tool does not look at the extension.

| Field | Description |
|-------|-------------|
| `sourceOrg` / `targetOrg` | Org aliases (as known to the Salesforce CLI) |
| `sourceOrgUrl` / `sourceOrgToken`<br>`targetOrgUrl` / `targetOrgToken` | Connect by instance URL and access token instead of an alias. To keep the token out of the config, see [Access tokens](#access-tokens) |
| `sourceOrgTokenFile` / `targetOrgTokenFile` | A file holding the access token, instead of `sourceOrgToken` / `targetOrgToken` (naming both is refused). The file holds the token alone; surrounding whitespace and a trailing newline are ignored |
| `recordIds` | Record IDs to start the migration from |
| `recordQueries` | SOQL queries run against the source org; every record they return is a starting record, as if its id were in `recordIds` (the two combine, duplicates counted once). Each query must select `Id`, e.g. `["SELECT Id FROM Account WHERE Industry = 'Banking'"]`. A query that fails stops the run before anything is fetched. Not available with `sourceFile` / `sourceSqlite` |
| `relatedRecordDepthLimit` | How many levels of related records to fetch. **There is no default — omit it and the fetch is not depth-limited**, which from a well-connected record can pull in a large part of the org |
| `matchers` | How to identify records that already exist in the target org. `whenMissing` (`create` or `skip`) controls what happens when no match is found; omitting it behaves like `create` |
| `solvers` | Automatic error handlers — see [Solvers](#solvers) |
| `relationships` | Child relationships to fetch explicitly (e.g. `Account` → `Contacts`) |
| `valueLookups` | Text fields that name another record by a value both carry (a UUID, a business key) rather than by id — see [Value lookups](#value-lookups) |
| `maxConcurrentRequests` | How many fetch requests go to the source, and matcher queries to the target, at once (default: 10). Inserts and updates are governed by `maxConcurrentBatches` instead |
| `fetchBatchSize` | How many records of one SObject a single fetch request retrieves (default: 200, at most 2000; `1` retrieves every record on its own). The `relationships` of that many records are queried together too, at most 300 per query (the query travels in the URL). SObjects carrying files (ContentVersion, Attachment, Document - anything with a base64 field) are always retrieved one record at a time, and an SObject the source refuses to retrieve in batches falls back to that for the rest of the run |
| `maxConcurrentBatches` | How many batches of up to 200 records are inserted, and later updated, at once (default: 1, one at a time). The batches sent together all come back before any of their errors is dealt with, so solvers and prompts still go one record at a time, and quitting at an error still records everything those batches created. Batches touching the same parent record can fail with `UNABLE_TO_LOCK_ROW` — a `retry` or `backoff` solver deals with that. With `recordStore.type: sqlite`, this many batches are held in memory at once |
| `historyFilePath` | Where to keep the resume history. Names either the file itself or a directory to put it in (end it with a separator to mean a directory). Defaults to `{targetOrg}__history.json` in the working directory |
| `fullAuto.enabled` | Run without any interactive prompt. Implies `fullAuto.skipConfirmation` |
| `fullAuto.skipConfirmation` | Skip only the confirmation prompt — an error no solver handles still goes to the user. For a run whose record set you already trust but whose errors you still want to see |
| `fullAuto.unhandledErrorBehavior` | What `fullAuto.enabled` does with an error no solver handles: `skip` the record and carry on, or `saveAndExit`. Required with `enabled` |
| `anonymization.emailFields` | Obfuscate or sanitize email addresses. `mode` is `obfuscate` (replaces the address with a hash) or `sanitize` (rewrites `a@b.com` to `a.at.b.com`); `template` sets the resulting address, either a bare domain or a pattern containing `{0}` (default `{0}@example.com`) |
| `files.enabled` | Migrate file contents (default: `true`) |
| `files.maxFileSizeMb` | Files larger than this are migrated without their contents (default: 25) |
| `apex.beforeMigration` / `apex.afterMigration` | Anonymous Apex scripts to run in the target org around the migration |
| `sourceFile` / `targetFile` | Migrate from/to a JSON file instead of an org |
| `sourceSqlite` / `targetSqlite` | Migrate from/to a SQLite database instead of an org |
| `recordStore.type` | Where the run keeps the records it fetched: `memory` (default) or `sqlite`, a scratch database on disk — see [Keeping records on disk](#keeping-records-on-disk) |
| `recordStore.path` | The scratch database. Defaults to `{targetOrg}__records.{timestamp}.db` next to the history file; must not exist yet |
| `recordStore.keep` | Leave the scratch database behind when the run ends, for inspection (default: `false`) |
| `recordStore.encrypt` | Encrypt every record in the scratch database (default: `false`) |

### Solvers

A solver is an error handler: a pattern, and what to do when an error matches it. Every solver has a `message` and an `action`.

**`message` is a regular expression by default**, not a literal — it is compiled with `new RegExp(...)` and tested against the error text Salesforce returned. That means `.`, `(`, `[` and friends carry their regex meaning and need escaping if you want them literally. Solvers are tried in the order they are listed and the first match wins, so put the specific ones first.

**`exact: true` turns that off**: the solver then matches only an error whose text is `message` in full, compared literally. Use it for the validation rule message that is full of punctuation, and for the message that is a prefix of another one the solver must not act on.

```json
{
  "solvers": [
    {
      "message": "FIELD_CUSTOM_VALIDATION_EXCEPTION",
      "action": "skip"
    },
    {
      "message": "Choose a valid contract status and save your changes. Ask your admin for details.",
      "exact": true,
      "action": "skip"
    },
    {
      "message": "duplicate value found: .* duplicates value on record with id: (\\w+)",
      "action": "match"
    }
  ]
}
```

Solvers come in two families, and which one an action belongs to decides what it can react to.

**Per-record errors** — a record the API rejected while the rest of the batch succeeded:

| Action | Extra fields | What it does |
|--------|--------------|--------------|
| `fix` | `changeFields: [{ field, value }]` | Sets each field to `value` and retries the record. The **original value is written back in the update pass** after the insert, so this is for getting a record past a check that only bites on the way in |
| `skip` | — | Gives up on the record and moves on |
| `match` | — | Reads an existing target record ID out of the error and treats the record as already migrated. The ID is taken from **capture group 1** of `message`, so the pattern must contain a group |
| `extract_column` | `replaceWith`, `fromFields` | Clears the offending field and retries. The field name comes from capture group 1 of `message`, or from the error's own `fields` list when `fromFields` is true. `replaceWith: null` drops the field outright — unlike `fix`, a dropped field is *not* restored later |
| `append_random` | `changeFields: [{ field, length }]` | Appends `.` and `length` random characters to each field and retries. For uniqueness constraints on names and external IDs |
| `retry_separately` | — | Retries the record unchanged, but in a request of its own instead of batched with other records — for an error that comes from what the record was sent with (row locks, mixed DML, limits shared across the batch) rather than from the record. Covers one attempt: if it fails again, the next solver or the user decides |

**Whole-operation errors** — the API call itself failed, so there is no single record to blame:

| Action | Extra fields | What it does |
|--------|--------------|--------------|
| `retry` | `maxAttempts` (3), `delay` (1000 ms) | Re-runs the operation on a fixed delay |
| `backoff` | `maxAttempts` (3), `initialDelay` (1000 ms), `backoffMultiplier` (2) | Re-runs it on an exponential delay. For `REQUEST_LIMIT_EXCEEDED` and friends |
| `fallback` | `fallbackAction` | `skip` abandons the operation, `log_and_continue` reports it and carries on |

Worth knowing:

- Any solver may set `hideError: true`, which keeps the matched error out of the output and out of the error count entirely. Useful for the expected, uninteresting failures — see the `DUPLICATE_VALUE` note under [Files](#files).
- Each solver is used **once per record per message per pass**, so a solver that does not actually resolve an error cannot spin on it. If a record produces the same error again, the next matching solver is tried instead.
- A `match` or `extract_column` whose pattern captures nothing leaves the error unresolved rather than silently succeeding. An exact solver has no pattern and so can never capture: `exact` is refused on `match`, and on `extract_column` unless it takes the column from `fromFields`.
- An error no solver matches goes to the user, who can write a solver on the spot (`a` — typed as JSON, or built step by step by pressing Enter on the empty line; `f` takes its fields the same two ways) and have it applied to every later error in the run. Under `fullAuto.enabled` it falls to `unhandledErrorBehavior` instead; `fullAuto.skipConfirmation` on its own still brings it to the user.

**Solvers apply to the update pass too.** The values a `fix` solver stashed, and the lookups cleared to break a circular dependency, are written back after every record is inserted, and that write can be rejected in its own right — a validation rule that fires on update, a lookup pointing at a record that never made it, a bad picklist value. Those failures go through the same solvers, and the record is updated again with what the solver changed; what no solver can act on goes to the user, exactly as an insert failure does. Two things differ from the insert pass:

- `match` does nothing here and is passed over — the record is already in the target, and the update is addressed to it — so the error falls to the next matching solver. It is not among the answers the user is offered either.
- `fix` has nothing to stash for later: the update pass *is* the later pass, so the value — the solver's, or the one the user types — is what the field ends up holding. An error a solver dealt with is still reported, marked as fixed and naming the solver, so the run says the source value did not survive.

Everything else is as it is during the insert: `r`/`ra` send the record again, `rs` sends it again in a request of its own, `a` writes a solver on the spot, `s` leaves the record's update undone and reports it, and `h` writes the report and stops the run — with the `afterMigration` scripts still closing it out.

### Files

Files are fetched and inserted differently from ordinary records, and the tool handles both sides of that automatically — no configuration is needed to migrate a `ContentVersion`.

Retrieving a record does not bring its file along: a blob field such as `ContentVersion.VersionData` comes back holding the *path* of the endpoint that serves it, so the contents are downloaded per record and put back into the field base64 encoded. From there the record travels the ordinary path, which means exports carry file contents too and a `sourceFile` / `sourceSqlite` run restores them.

A `ContentDocument` has no createable field, so it can never be inserted. The target creates one of its own the moment the `ContentVersion` carrying the file lands, and the tool maps the source document ID onto that new one. That mapping is what makes attachments work: point `relationships` at `ContentDocumentLinks` and the files on a record follow it into the target org.

```json
{
  "recordIds": ["001XXXXXXXXXXXXXXX"],
  "relationships": {
    "Account": [{ "name": "ContentDocumentLinks" }]
  }
}
```

Worth knowing:

- Only the **latest version** of each file is migrated. A file with a version history arrives in the target as a single version holding the current contents.
- `maxFileSizeMb` defaults to 25 because a non-multipart request body may carry at most 37.5 MB of base64, and a 25 MB file encodes to roughly 33 MB. A file over the limit is reported and its record is migrated without contents — which for a `ContentVersion` means the insert then fails, since the field is required.
- Salesforce shares every new file with its owner by itself. Migrating the source's owner `ContentDocumentLink` therefore runs into `DUPLICATE_VALUE`; a `skip` solver on `is already linked with the entity` disposes of it.
- `files.enabled: false` migrates file records without their contents, which is useful for rehearsing a large migration.

### Value lookups

Some fields name another record without holding its ID — an `External_Key__c` text field holding the UUID or business key of the record it belongs with. The ID scan cannot see those, so `valueLookups` says where to look. It is keyed by the SObject that carries the field, and each entry names the field, the SObject the value points at, and the field there that holds the same value:

```json
{
  "valueLookups": {
    "Order__c": [
      { "field": "Customer_Key__c", "sObjectType": "Account", "matchField": "External_Key__c" }
    ]
  }
}
```

Every fetched `Order__c` then has `Customer_Key__c` read, and every source `Account` whose `External_Key__c` holds that value is fetched along with it.

- **Every match is fetched**, not just the first. A record whose field is null or empty looks nothing up.
- `field` is read off the fetched record, so it may be a field that cannot be inserted, such as a formula.
- Like an ordinary lookup, a value lookup is **not** stopped by `relatedRecordDepthLimit`.
- **`includeChildren: true`** follows the value back the other way too: every fetched `Account` has `External_Key__c` read, and every `Order__c` whose `Customer_Key__c` holds the same value is fetched as its child. Like `relationships`, this direction **does** stop at `relatedRecordDepthLimit`. There is no children-only form.
- Nothing is remapped on insert. The value goes across unchanged on both records, and that is what keeps them linked in the target.
- Both fields are checked to exist before the fetch starts, so a misspelled field fails the run up front. A `sourceFile` / `sourceSqlite` run fetches nothing and skips the check.
- In record paths, a record reached this way shows up as a lookup named after `field`, or, through `includeChildren`, as a child named `Order__c.Customer_Key__c`.

### Anonymous Apex around the migration

`apex.beforeMigration` and `apex.afterMigration` are lists of files holding Anonymous Apex, executed in the target org in the order they are listed — one script per file, the way `sf apex run -f` takes them. This is where the "switch the triggers off, put the rollups back afterwards" work goes.

```json
{
  "apex": {
    "beforeMigration": ["scripts/disable-automation.apex"],
    "afterMigration": ["scripts/enable-automation.apex", "scripts/recalculate-rollups.apex"]
  }
}
```

- The scripts bracket what the run **writes** to the target org, so they only run when it writes something. Answering `n` at the confirmation prompt leaves the target org untouched and runs neither phase, and so does a re-run that finds every record in its history already (`nothing to migrate`). `fullAuto` runs them without asking.
- `beforeMigration` runs before the first record is inserted; `afterMigration` runs after the last one has landed and the deferred lookup updates are done.
- They run as a **pair**: once `beforeMigration` has run, `afterMigration` runs on every way out of the migration — including a run abandoned part way with `h` (save and exit), so automation a `beforeMigration` script switched off is never left off.
- A script that fails — one that does not compile, or one that throws — stops the run with a non-zero exit code. A `beforeMigration` failure stops it before anything is inserted; an `afterMigration` failure is reported only after the migration summary has been written, so a broken cleanup script never costs you the record of what was migrated.
- Missing script files and combining `apex` with `targetFile` / `targetSqlite` (an export has no target org to run them in) are rejected before the run starts fetching.

### Keeping records on disk

A run holds every record it fetched until that record is migrated — every field as fetched, file contents included — and by default it holds them in memory. For a record set too large for that, `recordStore.type: "sqlite"` keeps them in a scratch SQLite database instead, from the fetch through to the last insert (or the export). Only an index of record ids and types stays in memory, along with the much smaller bookkeeping the run always keeps: how each record was reached, the history map, the fields set aside for the update pass, errors, and the records view in the TUI. Records are read back a chunk at a time to be inserted. Expect a run to be somewhat slower than in memory.

```json
"recordStore": { "type": "sqlite", "encrypt": true }
```

The database is scratch space, not a source: every run starts a new one, and it is deleted when the run ends — normally, with an error, or with Ctrl+C. `keep: true` leaves it behind for inspection; it then holds every record the run fetched, plus whatever was still waiting to be migrated when the run ended. A process that is killed outright (`kill -9`, a power cut) cannot clean up after itself, so the file stays — which is what encryption is for.

**`encrypt: true`** seals each record with AES-256-GCM before it reaches the disk; only record ids are stored in the clear. By default the key is random and exists only in the memory of the running process, so nothing needs configuring and a file a crash leaves behind can never be read. To be able to read a kept, encrypted store, set the `MIGR_TS_STORE_KEY` environment variable: the key is then derived from that passphrase (scrypt, with a random salt stored in the file), and

```bash
MIGR_TS_STORE_KEY='…' node bundle.js --dump-store records.db > records.json
```

prints what it holds. `keep` together with `encrypt` is refused without `MIGR_TS_STORE_KEY`, since the file could never be opened. An unencrypted store stores each record as JSON text, readable with any SQLite client (`SELECT data FROM fetched`).

A `sourceSqlite` import is read a record at a time as well, but a `sourceFile` JSON import is still read whole: JSON cannot be parsed in pieces. Use SQLite exports for record sets that do not fit in memory.

### SQLite export format

`targetSqlite` writes the fetched records to a SQLite database instead of inserting them, and `sourceSqlite` reads that database back as the source of a later migration. The database is a plain SQLite file with no extensions, so it can be opened with any SQLite client:

```bash
sqlite3 export.db "SELECT Id, Name FROM Account"
```

Each SObject type gets its own table, named after the type (`Account`, `Custom_Object_A__c`), with the record id as the primary key and one column per field. Every field fetched from the source is exported, read-only ones included — formula fields, `Name` on `User`, `DeveloperName` on `RecordType` — so the export can be queried on them and matchers can match on them. Which fields can actually be inserted is decided on import, not on export. Two bookkeeping tables sit alongside them:

| Table | Contents |
|-------|----------|
| `_migr_meta` | Export format version and timestamp |
| `_migr_fields` | The JS type of every field, so booleans (stored as `0`/`1`) and numbers are restored on import rather than coming back as text |

An export merges into a database already at that path: records only the database holds are left alone, and records the new run exports again replace their stored version, so several migrations can accumulate in one file. Delete the file to start a fresh export. A file that is not a migr_ts export is never overwritten — the run fails instead.

Records edited in place with SQL are picked up on the next `sourceSqlite` run, which makes the database a convenient place to tweak data between orgs.

An export's report (`allMigratedRecords` in the output) lists the id of every exported record; the records themselves are in the export.

### Example

```json
{
  "sourceOrg": "myDevOrg",
  "targetOrg": "myScratchOrg",
  "recordIds": ["001XXXXXXXXXXXXXXX"],
  "relatedRecordDepthLimit": 5,
  "matchers": [
    {
      "sObjectType": "User",
      "fieldMappings": [{ "sourceField": "Name", "targetField": "Name" }],
      "whenMissing": "skip"
    }
  ],
  "solvers": [
    {
      "message": "FIELD_CUSTOM_VALIDATION_EXCEPTION",
      "action": "skip"
    }
  ]
}
```

## Development

```bash
npm run build        # bundle main.ts to bundle.js
npm run release      # build in build/v{version}/
npm run lint         # eslint
npm test             # run all tests
```

Unit tests run standalone. The main e2e suite (`tests/e2e.test.ts`) requires a build (`npm run build`) and two authenticated Salesforce orgs aliased `testMigrationOrgA` and `testMigrationOrgB` with the [TestProject](tests/TestProject) metadata deployed — see [tests/create_scratch.sh](tests/create_scratch.sh). CI provisions scratch orgs automatically.

## License

[ISC](LICENSE)
