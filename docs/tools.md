# Tools reference

The agent does not get one tool per endpoint. It gets the Genesys Cloud Platform API (3,369 operations from the published OpenAPI spec, in `catalog/`) behind two tools that search it and two that run code against it, plus five small ones.

| Tool | Inputs | Changes data |
|---|---|---|
| `search` | `query`, `tag?`, `method?`, `readOnly?`, `limit?` | no |
| `describe` | `operationId?`, `schema?`, `depth?` | no |
| `execute` | `code`, `org?` | no |
| `execute_write` | `code`, `org?`, `beforeState?` | yes |
| `orgs` | none | no |
| `whoami` | `org?` | no |
| `ui_link` | `kind`, `id` (one or up to 50), `flowType?`, `org?` | no |
| `request_secret` | `name`, `description?`, `org?` | no |
| `inspect_secret_ref` | `ref`, `org?` | no |

`org` is the name or id of an org from the `orgs` tool; without it a call acts in the home org ([partner orgs](partner-orgs.md)). Any tool answer longer than 24,000 characters is cut, with a note telling the agent to return less; the [before-state](#before-state) block of `execute_write` has its own cap.

## search

Finds operations by plain words (`queue members`, `conversation details query`), a path (`/api/v2/routing/queues`) or an operationId.

- `query`: 1 to 300 characters.
- `tag`: only operations with this tag, e.g. `Routing`.
- `method`: `GET`, `POST`, `PUT`, `PATCH` or `DELETE`.
- `readOnly`: `true` for operations `execute` may call, `false` for the others.
- `limit`: 1 to 50, default 15.

The agent sees a JSON list:

```json
[
 {
  "operationId": "getRoutingQueueMembers",
  "method": "GET",
  "path": "/api/v2/routing/queues/{queueId}/members",
  "summary": "Get the members of this queue.",
  "readOnly": true,
  "deprecated": false
 }
]
```

With no match: `No operation matched. Try other words.`

## describe

One operation by `operationId`: method, path, summary and description, tags, scopes, permissions, parameters (with `in`, type and default), the request body and whether it is required, the response schema, and `readOnly`. Or `schema` to read one schema by name. `depth` (0 to 4) sets how far nested schemas are expanded; the default is 2 for an operation and 1 for a schema.

## execute and execute_write

`code` is the body of an async JavaScript function, at most 50,000 characters; `return` the result. The main door out is:

```js
const { status, body, headers } = await genesys.request({ method, path, query, body, headers });
```

- `path` is a concrete `/api/v2/...` path, with ids filled in (or `/uploads/v2/...` for a file upload in `execute_write`). Encode ids and names with `encodeURIComponent`.
- `query` is a flat object; a value can be a string, number, boolean or an array of up to 100 of them.
- `headers` (optional) takes only `Accept`, `Accept-Language`, `If-Match`, `If-None-Match` and `Idempotency-Key`: `Accept` and the header parameters the spec declares that have nothing to do with sign-in. Any other header, `Authorization`, `Cookie`, `Host` and `X-Forwarded-*` among them, is refused before anything is sent. Without `Accept` the server asks for JSON. A data action's template is text, so `GET /api/v2/integrations/actions/{actionId}/templates/requesttemplate.vm` needs `headers: { Accept: "text/plain" }`; without it Genesys answers 406.
- The response's `headers` holds only `content-type`, `inin-correlation-id`, `retry-after` and `etag`. A body that is not JSON (a template, an `.ics` calendar, an HTML error page) comes back as a string.
- `console.log` (and `info`, `warn`, `error`, `debug`) lines come back under `Logs`.

`execute` may call only operations the catalog marks read-only: GET, and POSTs with a `:readonly` scope on a query or search path. Anything else fails with a message naming the operation and pointing to `execute_write`. A path that is not in the catalog fails with `... is not a documented Genesys Cloud API operation`.

Limits per run: 55 s, 64 MB of memory, 100 calls (4 at a time), 20 s per call, 1 MB per request body and 5 MB per response, and a 100 KB result. A read that gets 429 or 503, or a write that gets 429, is retried up to twice. Each run gets a fresh sandbox, so nothing carries over between calls. Large data, such as an Architect flow configuration, has to be cut down in the code.

### Helpers

```js
const queues = await genesys.paginate({ path: "/api/v2/routing/queues", query: { pageSize: 100 }, maxItems: 500 });
const job = await genesys.waitFor({ path: `/api/v2/flows/export/jobs/${jobId}` });
await genesys.sleep(2000);
const file = await genesys.fetchSigned(job.downloadUrl);
```

- `paginate({ path, query, maxItems })` GETs page after page and returns the items (`entities`, or the first list in the body) up to `maxItems` (default 1,000). It follows `cursor` in the body (sent back as the `cursor` query, as analytics job results and audit query results use it), then `nextUri`, then `pageNumber` below `pageCount`. Each page is a call. A page with status 400 or more throws.
- `waitFor({ path, query, done, intervalMs, timeoutMs })` GETs `path` every `intervalMs` (default 2,000, at most 5,000) until `done(body)` is true, and returns that body. Without `done` it stops when the body's `state` or `status` is a terminal one, in any case and with or without `_`: Complete, Completed, PartialCompleted, Success, Succeeded, Fulfilled, Finished, Failed, Failure, PartialFailure, ValidationFailed, Error, InternalError, Cancelled, Canceled, Aborted, Terminated, Stopped or Expired. These are the catalog's values for flow import, export and validate jobs, analytics and audit queries, and data table, recording, knowledge and bulk jobs. A script upload's status (`GET /api/v2/scripts/uploads/{uploadId}/status`, with `succeeded` and `message`) is done when `succeeded` is true or a `message` says why not. Pass `done` for anything else, such as a contact list's `importstatus`. Each poll is a call, and a status of 400 or more throws. It sleeps at most the time that is left, starts no poll past `timeoutMs` (without it, a second before the run's 55 s), and gives up on a poll still unanswered then; it throws naming the last state, so the code can return the job id and poll again in another run.
- `sleep(ms)` waits up to 5,000 ms per call. It throws rather than run past the run's 55 s.
- `handle(url)` seals a download URL that `fetchSigned` could GET into an opaque handle for `transfer` in a later run. See [moving a file between orgs](#moving-a-file-between-orgs).
- `fetchSigned(url, { method, body, bodyBase64, contentType, headers })` fetches a presigned URL. The URL must have appeared, exactly as written, in a Genesys API response body earlier in the same run, and point at a Genesys host of the region or at AWS S3. No token or other credential header is sent; `headers` passes only `x-amz-*` and `content-md5`. It resolves to `{ status, contentType, text }`, or `base64` in place of `text` when the content is not UTF-8 text. 5 MB down, 1 MB up, each one a call. In `execute` it only GETs.

Where the URLs come from:

| Use | Operation | Field |
|---|---|---|
| Architect flow export (download) | `GET /api/v2/flows/export/jobs/{jobId}` | `downloadUrl` |
| Architect flow import (upload, PUT) | `POST /api/v2/flows/jobs` | `presignedUrl`, with `headers` to send |
| Data table CSV export (download) | `GET /api/v2/flows/datatables/{id}/export/jobs/{jobId}` | `downloadURI` |
| Data table CSV import (upload, PUT) | `POST /api/v2/flows/datatables/{id}/import/jobs` | `uploadURI`, with `uploadHeaders` |
| Knowledge document upload (PUT) | `POST /api/v2/knowledge/documentuploads` | `url`, with `headers` |
| Contact list export (download) | `GET /api/v2/outbound/contactlists/{id}/export` | `uri`, a `/api/v2/downloads/{id}` address: GET that with `issueRedirect=false` and fetch its `url` |
| Script export (download) | `POST /api/v2/scripts/{id}/export` | `url`, the same downloads address |
| Architect prompt resource (WAV) | `GET /api/v2/architect/prompts/{id}/resources/{lang}` | `uploadUri`: an `apps.<region>/uploads/v2/...` address, so a file upload below, with its path and query |

`execute_write` is the same, but may also call operations that create, change or delete data. It acts with your full rights in that org. Clients see it as destructive and the agent is told to say what will change before calling it. `ENABLE_WRITES=false` removes it. Only here may `fetchSigned` PUT or POST, and only here can a file be uploaded:

```js
await genesys.request({
  method: "POST",
  path: "/uploads/v2/contactlist",
  form: {
    file: { filename: "contacts.csv", contentType: "text/csv", text: csv }, // or base64
    fields: { id: contactListId, fileType: "contactlist", "contact-id-name": "id" },
  },
});
```

`execute_write` also has `transfer`, for files too large for the sandbox or that should not pass through the agent:

```js
const { status, bytes } = await genesys.transfer({ from, to, headers, method, contentType });
```

The server GETs `from` and streams the body straight into a `PUT` (the default) or `POST` to `to`, chunk by chunk, so the file never enters the sandbox and is never held whole. `to` must have appeared in a response in this run, on a Genesys host of the region or S3, like a `fetchSigned` URL. `from` is such a URL or a handle. No token or credential is sent to either side; `headers` passes only `x-amz-*` and `content-md5`; the source's `content-length` is passed on, as S3 presigned PUTs need it. Redirects are refused. A transfer stops at `TRANSFER_MAX_MB` (default 50 MB) and counts as one call. It resolves to the upload's `status` and the `bytes` sent.

A path under `/uploads/v2/` (for example `/uploads/v2/scripter` or `/uploads/v2/contactlist`) goes to `https://apps.<region>`, as the Genesys docs name it, with your token and the form as multipart data. The file is at most 1 MB; `file.field` names its form field (default `file`).

The published OpenAPI spec leaves these uploads out, so the server adds them to the catalog itself (`lib/catalog-uploads.ts`), where a rebuild of `catalog/` cannot drop them: `search` for `upload` lists them, and `describe` shows each one's form fields. They are `postUploadsScripter` (a script export, with `scriptName` and an optional `scriptIdToReplace`), `postUploadsContactlist` (`id`, `fileType: "contactlist"`, `contact-id-name`), `postUploadsDnclist` (the same path, with `fileType: "dnclist"`, `phoneColumns`, `emailColumns`) and `postUploadsPromptResource` (the path and query of a prompt resource's `uploadUri`).

Some writes are never sent, in either tool: to roles and grants, OAuth clients, org trusts, integration credentials, passwords, identity providers and org security settings. The full list is in [SECURITY.md](../SECURITY.md); `WRITE_DENY_EXTRA` adds to it.

### Before-state

Before each PUT, PATCH or DELETE that code sends with `genesys.request()` in `execute_write`, the server GETs the same path (no query, same org and token) to read what the write replaces. Nothing is stored: the result carries it in its own `beforeState` block, after `Result`, as a list in call order:

```
beforeState: what each PUT, PATCH and DELETE replaced, read by the server with a GET just before it; not part of the result. To roll back, GET the object for its current version, then PUT the before state back with that version. A DELETE cannot be truly undone: a recreated object gets a new id.
[
 {
  "method": "PUT",
  "path": "/api/v2/routing/queues/7b3e0c1a-…",
  "operationId": "putRoutingQueue",
  "status": 200,
  "before": { "id": "7b3e0c1a-…", "name": "Sales", "version": 3, "description": "old" }
 },
 {
  "method": "DELETE",
  "path": "/api/v2/alerting/alerts/all",
  "operationId": "deleteAlertingAlertsAll",
  "status": null,
  "before": "no before-state: no GET for this path"
 }
]
```

- Only when the catalog has a read-only GET with the same path template. Actions such as `/publish`, jobs and paths without one say `no before-state: no GET for this path`. POSTs, uploads, `fetchSigned` and `transfer` get no entry.
- The GET counts as one of the run's 100 calls and is listed under `API calls` as `(before-state read)`. When it would be the call past the limit it is skipped and the entry says so; the write still goes out.
- A GET that fails (a 404, a timeout) does not stop the write: the entry has its status and `no before-state: ...`.
- All entries together hold at most 50 KB of bodies; one that does not fit has `before: "too large: N bytes"`. This is apart from the 100 KB result and the 24,000-character cut, which apply to the main block only.
- The code never sees any of this: `request()` resolves exactly as before, and the return value is untouched.

To roll back, Genesys needs the object's current `version` (optimistic locking), so GET it first and PUT the before state with that version. A deleted object cannot be brought back as it was: creating it again gives it a new id, and whatever pointed at the old id stays broken.

For bulk changes, `execute_write` takes `beforeState`:

| `beforeState` | Reads before each write | The block holds |
|---|---|---|
| `full` (the default) | a GET, counted as a call | each object as it was, up to 50 KB in all |
| `summary` | a GET, counted as a call | `method`, `path`, `status` and the object's `version` and `name`, or `before` saying why there is none |
| `off` | nothing | one line: `beforeState: off. The server read nothing before the N PUT, PATCH and DELETE call(s) in this run, so there is no rollback data.` |

With `full` or `summary` each write costs two of the run's 100 calls, so 100 writes take two runs; with `off`, one. `summary` keeps the block small; it is no rollback. The choice is the agent's, as a tool input; the code cannot change it.

Every call also writes one line to the server's audit log ([configuration](configuration.md#audit-log)). What the agent reads is not masked.

### Moving a file between orgs

A run acts in one org. Copying a file between orgs takes two runs, linked by a handle. `genesys.handle(url)` works in `execute` and `execute_write`: it takes a URL that a response in the run gave, and returns an opaque string, the URL sealed for you and your home org, valid for 15 minutes (less if the URL expires sooner). The agent never sees the URL inside it. Only you, signed in from the same home org, can pass it to `transfer`.

An Architect flow from DEV to PROD. Run 1, in DEV. Starting an export job is a write in the catalog, so this is `execute_write`; reading a job already started works in `execute`:

```js
const { body: job } = await genesys.request({ method: "POST", path: "/api/v2/flows/export/jobs", body: { flows: [{ flow: { id: flowId } }] } });
const done = await genesys.waitFor({ path: `/api/v2/flows/export/jobs/${job.id}` });
if (done.status !== "Success") throw new Error(`export ${done.status}`);
return genesys.handle(done.downloadUrl);
```

Run 2, in PROD, with `execute_write`:

```js
const { body: job } = await genesys.request({ method: "POST", path: "/api/v2/flows/jobs", body: {} });
await genesys.transfer({ from: handle, to: job.presignedUrl, headers: job.headers });
return genesys.waitFor({ path: `/api/v2/flows/jobs/${job.id}` }); // the import job, once done
```

Data tables work the same way: `downloadURI` of `GET /api/v2/flows/datatables/{id}/export/jobs/{jobId}` in the source org, `uploadURI` with `uploadHeaders` of `POST /api/v2/flows/datatables/{id}/import/jobs` in the target. The audit line of the transfer names the source org from the handle and the org it ran in.

### Worked example

Asked *"Which queues have no members?"*, the agent first searches:

```json
{ "query": "list queues", "readOnly": true }
```

then runs:

```js
const empty = [];
for (let page = 1; ; page++) {
  const { body } = await genesys.request({
    method: "GET",
    path: "/api/v2/routing/queues",
    query: { pageSize: 100, pageNumber: page },
  });
  empty.push(...body.entities.filter((q) => q.memberCount === 0).map((q) => q.name));
  if (page >= body.pageCount) break;
}
console.log(`${empty.length} empty queues`);
return empty;
```

and sees:

```
Org: Contoso (org-contoso), region EU (Frankfurt), signed in as you@contoso.example

API calls: GET /api/v2/routing/queues → 200; GET /api/v2/routing/queues → 200

Logs:
2 empty queues

Result:
[
 "Overflow",
 "Test queue"
]
```

Filter and count in the code, so only the answer comes back. A failed run ends with `Error: <message>` in place of `Result`, and the tool result is marked as an error.

### Notes

A `Note:` line after `API calls` explains an answer that its status alone does not. The code still gets the response as it came.

- A call with the person's token (a request or an upload) got 401: `Genesys rejected the sign-in for org <name> (expired or revoked). Reconnect the connector to sign in again.` Signed URLs carry no token, so a 401 from `fetchSigned` or `transfer` means an expired URL and gets no note.
- In a customer org, an answer with the error code `upload.permissions`: `Through org trust you may only have group-level access; uploads need user-level permissions in the customer org. Ask the customer org's admin to grant them to the trustee user.`

## ui_link

The address that opens an object in the Genesys Cloud web app (Admin, Architect or Scripter), so the agent hands the person a link instead of guessing one. The agent is told to give it whenever it tells the person about an object.

- `kind`: one of the kinds below.
- `id`: one id, or a list of up to 50 of the same kind.
- `flowType`: for `flow`, the type of every id as `GET /api/v2/flows` gives it (`INBOUNDCALL`, `WORKFLOW`, ...). Without it the server reads the types with one `GET /api/v2/flows?id=...` in the org.
- `org`: as for the other tools.

Links are on the region's apps host, `https://apps.<region>` (`apps.mypurecloud.de`, `apps.mypurecloud.com`, `apps.euw2.pure.cloud`, ...). The web app opens in whatever org the browser is signed in to, so the answer names the org, and for a customer org tells the person to switch to it in the web app first. Nothing is written and no token goes into a link.

| `kind` | Path after `https://apps.<region>` | Format | Source |
|---|---|---|---|
| `flow` | `/architect/#/{type}/flows/{id}/latest` | confirmed | `{type}` is the API flow type in lower case (`inboundcall`, `inboundshortmessage`, `inqueuecall`, `bot`, `digitalbot`, `commonmodule`, `workflow`, `workitem`, ...): Architect's own flow-type ids and its flow-reference link builder (`apps.mypurecloud.com/architect/` bundle); a published link `/architect/#/inboundcall/flows/{id}/latest` (github.com/James-Rhodes-G/ChromeExtension, `js/utterance.js`). The retired `SPEECH` type gets no link |
| `trigger` | `/directory/#/admin/triggers/edit/{id}` | inferred | Admin hands `/admin/triggers` to `triggers-ui`, whose route table has `/edit/:id` |
| `outbound_ruleset` | `/directory/#/admin/outbound/admin/ruleManagement/ruleSets/update/{id}` | inferred | Route table of the `outbound` app (call and contact list rule sets) |
| `digital_ruleset` | `/directory/#/admin/outbound/admin/ruleManagement/digitalRuleSets/update/{id}` | inferred | Same |
| `campaign` | `/directory/#/admin/outbound/admin/campaignManagement/campaigns/update/{id}` | inferred | Same |
| `messaging_campaign` | `/directory/#/admin/outbound/admin/campaignManagement/messagingCampaigns/update/{id}` | inferred | Same |
| `contact_list` | `/directory/#/admin/outbound/admin/lists/contactLists/update/{id}` | inferred | Same |
| `dnc_list` | `/directory/#/admin/outbound/admin/lists/dncLists/update/{id}` | inferred | Same |
| `script` | `/directory/#/admin/scripts/{id}` | inferred | Admin hands `/admin/scripts` to Scripter's `/scripts`, whose edit route is `/scripts/{id}` |
| `queue` | `/directory/#/admin/organization/queues/{id}` | confirmed | Published link (github.com/James-Rhodes-G/ChromeExtension, `js/queues.js`); Admin's queue detail page is assigned `/admin/organization/queues` |
| `user` | `/directory/#/admin/directory/peopleV2/{id}` | confirmed | Published link (github.com/James-Rhodes-G/ChromeExtension, `js/users.js`); Admin's menu still lists `peopleV2` beside `peopleV3` |
| `datatable` | `/directory/#/admin/routing/datatables/{id}` | confirmed | Genesys's premium app wizard (github.com/MyPureCloud/purecloud-premium-app, `docs/wizard/scripts/enums.js`) |
| `data_action` | `/directory/#/admin/integrations/actions/{id}/summary` | inferred | Admin hands `/admin/integrations/actions` to `actions-admin-ui`, whose route is `/actions/{id}/summary` |
| `integration` | `/directory/#/admin/integrations/apps/{id}` | inferred | `integrations-admin-ui` routes `/integrations/{id}`; the older `/admin/integrations/apps/{type}/{id}` is in Genesys's premium app wizard |

"Inferred" means read from the route tables in the web app's own scripts (served publicly on the apps host), not seen in a published link; the answer says so for those kinds. Wrap-up codes have no page of their own in the web app (they are edited in the list), so there is no kind for them.

## orgs

Lists the home org and every org that trusts it, collected at sign-in. With none, it says so and tells the agent to reconnect after a customer org authorizes yours. It checks each org's sign-in as `whoami` does, all at once; an org whose token Genesys refuses is marked `sign-in rejected`, one it could not check `sign-in not checked`, each with its line below the list.

## whoami

```
Org: Contoso (org-contoso), region EU (Frankfurt), signed in as you@contoso.example
```

It checks the sign-in with one `GET /api/v2/tokens/me?preserveIdleTTL=true`, which leaves the token's idle timeout as it was, and waits at most 15 s for it, retries included. When Genesys answers 401, it adds `Genesys rejected the sign-in for org <name> (expired or revoked). Reconnect the connector to sign in again.` and marks the result as an error. With no answer in time or a server error it says it could not check, not that the sign-in was rejected. `ui_link` says the same when its flow lookup gets 401.

## request_secret and inspect_secret_ref

See [secrets](secrets.md).
