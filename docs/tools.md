# Tools reference

The agent does not get one tool per endpoint. It gets the Genesys Cloud Platform API (3,369 operations from the published OpenAPI spec, in `catalog/`) behind two tools that search it and two that run code against it, plus four small ones.

| Tool | Inputs | Changes data |
|---|---|---|
| `search` | `query`, `tag?`, `method?`, `readOnly?`, `limit?` | no |
| `describe` | `operationId?`, `schema?`, `depth?` | no |
| `execute` | `code`, `org?` | no |
| `execute_write` | `code`, `org?` | yes |
| `orgs` | none | no |
| `whoami` | `org?` | no |
| `request_secret` | `name`, `description?`, `org?` | no |
| `inspect_secret_ref` | `ref`, `org?` | no |

`org` is the name or id of an org from the `orgs` tool; without it a call acts in the home org ([partner orgs](partner-orgs.md)). Any tool answer longer than 24,000 characters is cut, with a note telling the agent to return less.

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

`code` is the body of an async JavaScript function, at most 50,000 characters; `return` the result. The only door out is:

```js
const { status, body, headers } = await genesys.request({ method, path, query, body });
```

- `path` is a concrete `/api/v2/...` path, with ids filled in. Encode ids and names with `encodeURIComponent`.
- `query` is a flat object; a value can be a string, number, boolean or an array of up to 100 of them.
- `headers` holds only `content-type`, `inin-correlation-id` and `retry-after`.
- `console.log` (and `info`, `warn`, `error`, `debug`) lines come back under `Logs`.

`execute` may call only operations the catalog marks read-only: GET, and POSTs with a `:readonly` scope on a query or search path. Anything else fails with a message naming the operation and pointing to `execute_write`. A path that is not in the catalog fails with `... is not a documented Genesys Cloud API operation`.

Limits per run: 30 s, 64 MB of memory, 50 API calls (4 at a time), 20 s per call, 1 MB per request body and 5 MB per response. A read that gets 429 or 503, or a write that gets 429, is retried up to twice. Each run gets a fresh sandbox, so nothing carries over between calls.

`execute_write` is the same, but may also call operations that create, change or delete data. It acts with your full rights in that org. Clients see it as destructive and the agent is told to say what will change before calling it. `ENABLE_WRITES=false` removes it.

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

## orgs

Lists the home org and every org that trusts it, collected at sign-in. With none, it says so and tells the agent to reconnect after a customer org authorizes yours.

## whoami

```
Org: Contoso (org-contoso), region EU (Frankfurt), signed in as you@contoso.example
```

## request_secret and inspect_secret_ref

See [secrets](secrets.md).
