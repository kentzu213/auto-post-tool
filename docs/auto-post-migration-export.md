# Auto Post → Izzi AI migration export

Operator runbook for the read-only PostgreSQL exporter that produces one
`izzi-auto-post-migration` **v1** JSON document for a single workspace, in the
shape Izzi AI has accepted since beta.56.

Source: `apps/api/src/migration/`.

---

## 1. What it does

Reads exactly one workspace out of the live Auto Post database and writes a
self-contained JSON manifest. The export is a **read**: it opens an explicit
interactive transaction whose first statement is `SET TRANSACTION READ ONLY`,
so PostgreSQL itself rejects any write attempted for the rest of the
transaction. Nothing in the exporter calls a mutation API.

The exporter is safe to run against production. It is not safe to run
carelessly against a shared filesystem — see [§6](#6-output-file-guarantees).

## 2. Prerequisites

| Requirement | Notes |
| --- | --- |
| `DATABASE_URL` | Points at the source PostgreSQL instance. A read-only role is sufficient and recommended. |
| Generated Prisma client | `pnpm --filter @auto-post/api exec prisma generate` |
| Compiled output | `pnpm --filter @auto-post/api build` |
| Destination directory | Must already exist. The exporter never creates directories. |

No new runtime dependency was added for this tool.

## 3. Running it

```bash
pnpm --filter @auto-post/api build

pnpm --filter @auto-post/api migration:export -- \
  --workspace 11111111-1111-4111-8111-111111111111 \
  --out /var/exports/izzi/workspace-11111111.json
```

Equivalently, without pnpm argument forwarding:

```bash
node apps/api/dist/migration/export-workspace.cli.js \
  --workspace <uuid> --out <absolute .json path>
```

Both `--flag value` and `--flag=value` are accepted, in either order.

### Argument rules

The parser is strict on purpose — a typo must not quietly export the wrong
workspace or clobber the wrong file.

* `--workspace` — required, exactly once. Must be a canonical UUID in 8-4-4-4-12
  hexadecimal form. No surrounding whitespace, no prefixes, no lookup by name.
  This shape check is deliberately looser than the manifest UUID rule below: it
  guards a lookup key, so an id that is well-formed but not a legal beta.56 UUID
  fails later as `manifest_contract_violation`, not as an argument typo.
* `--out` — required, exactly once. Must be an **absolute** path ending in
  `.json`.
* Unknown flags, repeated flags, flags without a value and positional arguments
  are all rejected. Nothing is ignored.
* Argument errors are detected *before* a database connection is opened.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Manifest written. One summary line on stdout. |
| `1` | Nothing was written. One diagnostic line on stderr, plus usage for argument errors. |

Failures are reported with a stable machine-readable code, e.g.
`[migration-export] output_exists: ...`. The full set is
`unknown_argument`, `duplicate_argument`, `missing_argument`, `missing_value`,
`unexpected_argument`, `invalid_workspace_id`, `invalid_output_path`,
`output_exists`, `workspace_not_found`, `invalid_export_clock`,
`manifest_contract_violation`, `write_failed`.

### What is logged

stdout carries a single line: the destination, the workspace id, the export
instant and per-collection **counts** — for example:

```text
[migration-export] wrote /var/exports/izzi/workspace-11111111.json \
  workspace=11111111-1111-4111-8111-111111111111 \
  exportedAt=2026-08-24T09:15:00.000Z socialAccounts=3 campaigns=2 posts=41 …
```

The workspace *name* and the manifest itself are never echoed. stderr carries a single
error line with connection-string credentials and any verbatim `DATABASE_URL`
redacted, borrowed driver text reduced to its first line and truncated. A
`manifest_contract_violation` names the offending field path and the rule it
broke, never the offending value. It is safe to capture both streams into
ordinary CI logs.

## 4. Manifest shape

```jsonc
{
  "schema": "izzi-auto-post-migration",
  "version": 1,
  "source": {
    "application": "@auto-post/api",
    "appVersion": "1.1.1",
    "exportedAt": "2026-08-24T09:15:00.000Z",
    "workspace": { "id": "…", "name": "…" }
  },
  "records": {
    "socialAccounts": [], "campaigns": [], "posts": [], "schedules": [],
    "mediaAssets": [], "templates": [], "hashtagSets": [], "rssSources": [],
    "analytics": []
  }
}
```

Four root keys, in that order. Two details the beta.56 parser is strict about:

* `source` is an **object**, not a string. Earlier drafts emitted
  `"source": "izzi-auto-post"`; that document is rejected.
* There is **no root `workspace` key**. The workspace is named once, inside
  `source`, as `{ id, name }` — no timestamps, no owner.

`source.application` and `source.appVersion` mirror the `name` and `version`
fields of `apps/api/package.json`; a test asserts they stay in step.

### Record fields

Exactly these fields, in this order, and nothing else:

| Collection | Fields |
| --- | --- |
| `socialAccounts` | `id`, `platform`, `platformAccountId`, `displayName`, `username`, `status`, `tokenExpiresAt` |
| `campaigns` | `id`, `name`, `description`, `kpiTarget`, `createdAt`, `updatedAt` |
| `posts` | `id`, `campaignId`, `title`, `content`, `contentType`, `status`, `scheduledAt`, `createdAt`, `updatedAt` |
| `schedules` | `id`, `postId`, `socialAccountId`, `platform`, `scheduledAt`, `status`, `publishedPostId`, `publishedUrl`, `retryCount`, `createdAt`, `updatedAt` |
| `mediaAssets` | `id`, `postId`, `type`, `mimeType`, `sizeBytes`, `createdAt` |
| `templates` | `id`, `name`, `content`, `platforms`, `contentType` |
| `hashtagSets` | `id`, `name`, `hashtags` |
| `rssSources` | `id`, `url`, `name`, `autoPost`, `platforms`, `lastFetched`, `isActive` |
| `analytics` | `scheduleId`, `reach`, `impressions`, `engagement`, `views`, `watchTime`, `clicks`, `shares`, `comments`, `likes`, `saves` |

No record carries `workspaceId` — the tenant is named once, in
`source.workspace`, and a record that repeats it is rejected. Analytics rows are
keyed by `scheduleId`; the analytics row's own id is not part of the contract.

Field definitions live in `apps/api/src/migration/migration.types.ts`; the
projections that produce them live in `migration.selects.ts`. The two are checked
against each other at runtime before anything is written — a mismatch fails with
`manifest_contract_violation` rather than emitting a document Izzi AI cannot
parse.

Serialization rules:

* Dates are canonical ISO-8601 strings (`Date#toISOString()`, always UTC, always
  millisecond precision).
* Nullable columns are emitted as `null`, never omitted and never `undefined`.
  The three exceptions — `mediaAssets.mimeType`, `mediaAssets.sizeBytes` and
  `rssSources.name` — are columns beta.56 refuses to accept as null; see
  [legacy nullable columns](#legacy-nullable-columns) below.
* Array columns (`platforms`, `hashtags`) preserve author order.
* 2-space indentation, trailing newline, UTF-8.

### Value contract

Matching the field *names* is not enough: beta.56 parses fail-closed and rejects
the whole document on the first value it does not like. The exporter therefore
checks values too, in `assertManifestContract`, and a violation fails the run
with `manifest_contract_violation` **before** the destination file is opened.

| Rule | Applies to |
| --- | --- |
| Canonical 8-4-4-4-12 UUID, RFC 4122 nibbles: version `1`-`5`, variant `8`/`9`/`a`/`b` (either case) | `source.workspace.id`, every `id`, and every id-shaped reference (`postId`, `socialAccountId`, `campaignId`, `scheduleId`). `posts.campaignId` may be `null`. |
| Non-empty string — raw `length > 0`, **not** trimmed, so `""` is rejected and `"   "` is accepted | `source.workspace.name`, `platform`, `platformAccountId`, `displayName`, `username`, `status`, `name`, `contentType`, `type`, `mimeType`, `posts.content`, `templates.content`, `rssSources.url` |
| Nullable string (`null` allowed, `undefined` never; if present, the non-empty rule above applies) | `description`, `kpiTarget`, `posts.title`, `publishedPostId`, `publishedUrl` |
| Canonical ISO-8601 UTC instant that round-trips | `source.exportedAt`, `createdAt`, `updatedAt`, `scheduledAt`, `tokenExpiresAt`, `lastFetched` |
| Safe, non-negative integer | `schedules.retryCount`, `mediaAssets.sizeBytes` — the only two the parser reads as integers |
| Finite, non-negative number — fractions allowed, no safe-integer ceiling (the parser's `isSafeNumber`) | every analytics metric, `watchTime` included |
| Boolean | `rssSources.autoPost`, `rssSources.isActive` |
| Array of non-empty strings, each at most 512 characters and untrimmed | `platforms`, `hashtags` |

Both `posts.content` and `templates.content` are parsed with the required-string
reader, so a body that is genuinely empty is rejected — an empty draft must carry
at least one character.

A regex-shaped but impossible timestamp such as `2026-13-45T99:99:99.999Z`, and
one that silently rolls over such as `2026-02-30T00:00:00.000Z`, are both
rejected as contract violations — not as an uncaught `RangeError` out of
`toISOString()`.

Length and cardinality ceilings live in one place, `BETA56_VALUE_LIMITS` in
`workspace-export.service.ts`, keyed by the parser's own constant names so the
whole set can be reconciled against
`apps/desktop/src/main/customer-marketing/customer-marketing-legacy-import.ts`
in a single edit:

| Limit | Value | Applies to |
| --- | --- | --- |
| `MAX_SHORT_STRING` | 512 | Label-shaped columns: names, statuses, platforms, MIME types, usernames, `posts.title`, `schedules.publishedPostId`, and every array item |
| `MAX_URL_STRING` | 2048 | `rssSources.url`, `schedules.publishedUrl` |
| `MAX_CONTENT_STRING` | 100 000 | Free-text columns: post/template bodies, `description`, `kpiTarget` |
| `MAX_STRING_ARRAY_ITEMS` | 64 | Items in one ordinary string array, i.e. every `platforms` array |
| `MAX_HASHTAG_ARRAY_ITEMS` | 256 | Items in one `hashtags` array |
| `MAX_RECORDS_PER_COLLECTION` | 10 000 | Records in one `records.<collection>` array |

Note `posts.title` is a label, not a body: nullable, but capped at 512 rather
than 100 000, even though it sits next to `content` on the same record. A
workspace with more than 10 000 records in any one collection cannot be exported
as a single v1 manifest.

**No rejected value is ever put in the error message.** A contract failure names
the field path, the rule and at most a type name or a length — so a post body, a
feed URL or a platform token never reaches a log line, a CI transcript or an
operator's terminal.

### Legacy nullable columns

Three legacy columns are nullable in Auto Post while beta.56 requires a value.
Dropping the affected rows would silently lose data and emitting `null` would
get the whole document rejected, so each null is replaced by an explicit,
documented sentinel:

| Column | Legacy state | Exported as |
| --- | --- | --- |
| `mediaAssets.mimeType` | `NULL` | `"application/octet-stream"` |
| `mediaAssets.sizeBytes` | `NULL` | `0` ("size unknown") |
| `rssSources.name` | `NULL` | `"Untitled RSS source <id>"` |

Notes an operator needs:

* **`NULL` is the only trigger.** A whitespace-only string is a value, not an
  absence: beta.56 does not trim, so `"   "` is a legal non-empty string and is
  exported byte-for-byte as stored, with no sentinel substituted. An empty
  string `""` is neither null nor legal, so it fails the export closed.
* The substitution is a pure function of data already in the manifest, so the
  export stays deterministic: the same row yields the same sentinel every run.
* The MIME type is deliberately generic. It is not guessed from `type` and not
  inferred from the excluded object `key`; the row keeps its own `type`
  discriminator, so nothing is lost and nothing is fabricated.
* The synthesised RSS name is keyed off the feed **id, not its URL**, which
  keeps the locator out of a field the importer surfaces as a user-facing label.
  It is grep-able after an import: search for `Untitled RSS source `.
* Only nulls are backfilled. A value that is *present but invalid* — an empty
  `mimeType`, a negative or fractional `sizeBytes`, a non-string `mimeType` — is
  left alone and fails the export closed, rather than being papered over. The
  failure names the field path and never echoes the value.

### Determinism

Everything in the document except `source.exportedAt` is a pure function of the
rows: ordering is total, key order is fixed, dates are canonical and no value is
`undefined`. `source.exportedAt` is read from the clock exactly once per run,
before the transaction opens.

So: **two exports of an unchanged workspace differ in exactly one field**, the
`exportedAt` string. They are not byte-identical and their checksums will not
match. To diff or checksum two runs, normalise that field first:

```bash
jq 'del(.source.exportedAt)' out.json | sha256sum
```

### Tenant scoping

Every collection is filtered to the requested workspace. Schedules are scoped by
*both* their post's workspace and their social account's workspace, and analytics
by the same predicate through their schedule. Consequence: every id referenced
anywhere in the manifest resolves to a record inside the same manifest — there
are no dangling cross-tenant references.

Rows are ordered by `createdAt` then `id` (analytics by `id`, which has no
`createdAt` column). The `id` tiebreak matters: `createdAt` is not unique and
PostgreSQL may return equal keys in any physical order.

## 5. What is permanently excluded

These omissions are a product decision, not an oversight. Do not "fix" them by
widening a projection.

**Fields**

| Model | Excluded | Why |
| --- | --- | --- |
| `User` | `password`, `twoFactorSecret` | Authentication secrets. |
| `SocialAccount` | `accessToken`, `refreshToken` | AES-256-GCM encrypted OAuth secrets. |
| `SocialAccount` | `avatarUrl` | Third-party CDN locator, invalid at the destination. |
| `MediaAsset` | `url`, `key` | Bucket-scoped S3 locators, not portable. |
| `Schedule` | `errorLog` | Can embed raw upstream provider payloads. |
| `ProviderCredential` | `clientId`, `clientSecret` | OAuth application credentials; the whole model is excluded too. |
| *every model* | `workspaceId` | Rejected by beta.56; the tenant is named once, in `source.workspace`. |

**Whole models**

`ProviderCredential` (encrypted OAuth client secrets), `InboxMessage`,
`Notification`, `AuditLog`, `User`, `TeamMember`, `PostVersion`,
`ApprovalRequest`, `QuotaAssignment`.

Anything not listed in the v1 manifest is out of scope by default: the exporter
uses exact `select` projections everywhere and never `include` or an implicit
`SELECT *`.

**The destination re-authenticates.** Because no tokens cross the boundary,
every social account in the imported workspace must be reconnected via OAuth in
Izzi AI. Media rows carry type/MIME/size metadata only — with a generic sentinel
where Auto Post never recorded one, see [legacy nullable
columns](#legacy-nullable-columns) — and the binaries are moved separately. Plan
for both before scheduling a cutover.

## 6. Output file guarantees

* **Never overwrites.** An existing file — or directory — at `--out` fails with
  `output_exists` and is left byte-for-byte untouched. Rotate the filename
  instead of deleting, so a botched run cannot destroy a good export.
* **Atomic publish.** Bytes are written and `fsync`-ed to a temporary file in
  the *destination directory*, then linked into place. A reader never observes
  a partial document under the target name, and the exclusive link means two
  concurrent runs cannot both claim the same path.
* **Restrictive mode.** The file is created `0600` where the platform supports
  it (POSIX). On Windows, inherit protection from the directory ACL.
* **Clean on failure.** The temporary file is removed on every failure path, so
  a crashed run leaves no `.export.json.<pid>.<rand>.tmp` litter.

## 7. Verifying an export

```bash
# Well-formed, and the contract markers are present.
jq -e '.schema == "izzi-auto-post-migration" and .version == 1' out.json

# Root shape beta.56 requires: four keys, object source, no root workspace.
jq -e '(keys == ["records","schema","source","version"])
       and (.source | type == "object")
       and (.source | keys == ["appVersion","application","exportedAt","workspace"])' out.json

# Per-collection counts, to compare against the source.
jq '.records | map_values(length)' out.json

# Must print nothing: no token-ish keys and no tenant id anywhere.
jq -r '.. | objects | keys[]' out.json | sort -u |
  grep -Ei 'token|secret|password|avatarurl|errorlog|^key$|^workspaceid$'

# Must print nothing: media rows carry metadata only, never a locator.
# (`url` is legitimate on rssSources, so scan that one collection instead of
# matching the bare key name everywhere.)
jq -r '.records.mediaAssets[] | keys[]' out.json | sort -u | grep -Ei '^(url|key)$'

# Must print nothing: every id is a canonical 8-4-4-4-12 UUID with an RFC 4122
# version nibble (1-5) and variant nibble (8/9/a/b), exactly as beta.56 reads it.
jq -r '[.source.workspace.id] + [.records[][] | .id // empty] | .[]' out.json |
  grep -Eiv '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'

# Must print nothing: no column beta.56 requires is null, empty or fractional.
# The test is `length > 0`, not "has a non-space character" — beta.56 does not
# trim, so a whitespace-only value is legal and must not be flagged here.
jq -e '(.records.mediaAssets | all(.mimeType != null and (.mimeType | length > 0)
          and (.sizeBytes | type == "number" and . >= 0 and floor == .)))
       and (.records.rssSources | all(.name != null and (.name | length > 0)))' out.json

# How many rows landed on a migration sentinel, i.e. had no value in Auto Post.
jq '{
      unknownMime: [.records.mediaAssets[] | select(.mimeType == "application/octet-stream")] | length,
      unknownSize: [.records.mediaAssets[] | select(.sizeBytes == 0)] | length,
      unnamedFeeds: [.records.rssSources[] | select(.name | startswith("Untitled RSS source "))] | length
    }' out.json

# Reproducibility: everything except the export instant is a pure function of
# the rows, so normalise it away before comparing two runs.
jq 'del(.source.exportedAt)' out.json | sha256sum
```

`jq keys` sorts, which is why the expected lists above are alphabetical; the
emitted document itself uses the insertion order shown in [§4](#4-manifest-shape)
and `jq -S` is not needed to compare two exports.

## 8. Tests

```bash
pnpm --filter @auto-post/api test -- src/migration
```

The suite covers tenant scoping, deterministic ordering, exact credential
exclusion, the beta.56 value contract, the legacy nullable backfill, missing
workspace, malformed CLI input, existing-output protection, temporary-file
cleanup, and the absence of any database mutation API usage. It runs against
in-memory doubles and a real temporary directory — no database and no generated
Prisma client required.

Four things worth knowing before changing the exporter:

* **The clock is injected.** `exportWorkspace(prisma, workspaceId, clock)` takes
  an `ExportClock` (`() => Date`), defaulting to `SYSTEM_CLOCK`, and the CLI
  passes it through as a dependency. Tests pin it to a fixed instant, which is
  what makes "same data + same clock ⇒ byte-identical output" a testable claim
  rather than the false "every export is byte-identical". A separate test pins
  two different instants and asserts the runs differ in `source.exportedAt` and
  nowhere else. A clock returning an invalid `Date` fails with
  `invalid_export_clock` before the transaction opens.
* **`describe('Izzi AI beta.56 compatibility')`** in
  `workspace-export.service.spec.ts` is the fixture-level compatibility test. It
  spells out the four root keys, the four `source` keys, the nine collection
  names and every field of every collection as literal lists — deliberately
  duplicating `migration.selects.ts` rather than importing from it, so that
  loosening a projection breaks a test instead of silently changing the
  contract. It also walks the whole manifest asserting no `workspaceId`,
  `accessToken`, `refreshToken`, `clientSecret`, `password`, `avatarUrl`,
  media `url`/`key` or `errorLog` appears at any depth. Since the fixture uses
  real UUID-shaped ids and legacy nullable media/RSS values, the same block also
  asserts at the *value* level: every id is a canonical UUID with a legal
  version and variant nibble, every timestamp round-trips through `Date`, no
  required column is null or empty, the two media columns and the feed name
  carry their sentinels, `retryCount` and `sizeBytes` are safe non-negative
  integers while every analytics metric is merely finite and non-negative,
  booleans are booleans, strings and arrays stay inside the parser limits
  (512/2048/100 000 characters, 64 items per `platforms` array and 256 per
  `hashtags` array), an absent value is an explicit `null` and never a missing
  key, and the serialized document survives a JSON round-trip still accepted by
  `assertManifestContract`. If Izzi AI publishes a new accepted shape, change
  that block first.
* **`describe('beta.56 value contract')`** drives `assertManifestContract`
  directly. Each test starts from a known-valid record and breaks exactly one
  field, so a failure names the rule that regressed. It also pins the two
  guarantees that matter operationally: an invalid value fails the *export*
  (nothing is handed back for a caller to write), and no error message contains
  the rejected value.
* **`describe('legacy nullable columns')`** covers the backfill end to end: a
  null produces the sentinel while a whitespace-only string is exported
  unchanged, an empty string fails closed instead of being backfilled, no row is
  dropped, repeat runs agree, a present-but-invalid `sizeBytes` still fails
  closed, and the mapper never projects the media `url`/`key` columns to do any
  of it.
