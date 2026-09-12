# GitHub simulator

Memory-only GitHub responses, control API, UI, and a bounded request journal. The
package uses only the Go standard library and does not import Droner's runtime or
database packages. `New()` returns an `http.Handler` that can be served directly
or mounted with `http.StripPrefix`. The event debugger mounts it at `/github/`.
There is no persistence or authentication; all tokens and missing tokens are
accepted. Restarting the hosting process clears everything.

## Connect Droner

```sh
DRONERD_GITHUB_API_BASE_URL=http://localhost:57877/github/api GITHUB_TOKEN=mock just dev
```

Open <http://localhost:57877/github/>. Droner still requires a nonempty token to
start polling; the simulator does not inspect it. The endpoint variable defaults
to `https://api.github.com`. Repository Git remotes remain normal `github.com`
URLs. This redirects Droner's HTTP client, not Git or agent-invoked `gh` commands.

1. Wait for a session's branch to appear in **Observed branches**.
2. Select it, set branch presence, and explicitly create any PR documents.
3. Edit PR fields, reviews, statuses, checks, or the full repository JSON.
4. **Save repository** publishes the entire draft. Droner's ordinary polling
   discovers the changes. One subscription is polled per tick, so many sessions
   increase the time until a particular branch is polled again.
5. Use **Fault rules** to alter HTTP responses or transport behavior, and
   **Request journal** to inspect what the simulator served.

Discovery creates only a record with repository, branch, first/last requested
times, and request count. Until explicitly configured, the branch reference
returns `404` and the PR list returns `200 []`. Counts include both ref and PR-list
requests, not just complete polls. No subscribe/unsubscribe protocol exists;
records remain until forgotten or reset. Deleting a branch does not delete PRs.

## Control API

Paths below are relative to the simulator mount (`/github` in the debugger).
Errors return JSON with a `message` field. JSON request bodies are limited to
4 MiB. Repository writes replace a whole repository atomically; the most recent
write wins. Writes and polling are concurrency-safe, but a multi-request Droner
poll may span an edit, just as it can with GitHub.

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/control/state` | `{repositories: [], targets: [], faults: [], requests: []}` |
| GET | `/control/repos/{owner}/{repo}` | Repository document; returns an empty document without creating state if absent |
| PUT | `/control/repos/{owner}/{repo}` | Replace repository document; returns saved document |
| PUT | `/control/faults` | Replace ordered fault rules; returns rules with assigned IDs |
| DELETE | `/control/targets?owner=…&repo=…&branch=…` | Forget discovery only; the next poll rediscovers it |
| POST | `/control/reset` | Clear resources, discoveries, rules, and journal |

Example repository document:

```json
{
  "owner": "acme",
  "name": "app",
  "branches": { "feature/example": true },
  "pulls": {
    "42": {
      "number": 42,
      "title": "Example change",
      "state": "open",
      "draft": false,
      "created_at": "2026-09-12T12:00:00Z",
      "updated_at": "2026-09-12T12:00:00Z",
      "closed_at": null,
      "merged_at": null,
      "mergeable": null,
      "mergeable_state": "unknown",
      "html_url": "https://github.com/acme/app/pull/42",
      "head": { "ref": "feature/example", "sha": "abc123" },
      "base": { "ref": "main" },
      "requested_reviewers": [{ "login": "alice" }],
      "requested_teams": []
    }
  },
  "reviews": {
    "42": [{ "user": { "login": "alice" }, "state": "APPROVED" }]
  },
  "commits": {
    "abc123": {
      "status": {
        "state": "pending",
        "statuses": [{ "context": "build", "state": "pending" }]
      },
      "checks": {
        "check_runs": [{ "name": "tests", "status": "completed", "conclusion": "success" }]
      }
    }
  }
}
```

Send it with `curl -X PUT -H 'Content-Type: application/json' --data-binary
@repository.json http://localhost:57877/github/control/repos/acme/app`.

PR numbers must match their map keys and each PR needs `head.ref`. Review values
must be arrays for stored PRs; commit `status` and `checks` must be JSON objects.
Other PR/review/CI fields are retained rather than normalized or enum-validated,
allowing unusual payloads. Use HTTP body overrides for malformed JSON or invalid
routing fields. Missing review documents return `[]`; missing commit documents
return `404`. The UI's explicit PR creation action adds empty reviews and initial
pending commit data to the draft. Changing the head SHA requires configuring that
SHA's commit documents separately.

PR list and detail responses come from the same stored document. `head` and
`state` filters are supported; head defaults to `{owner}:{head.ref}` unless a
document supplies `head.label`. Lists use descending PR number order; Droner
selects the newest `updated_at` itself. Pagination, arbitrary GitHub endpoints,
and GitHub write APIs are not emulated. All resources relevant to Droner's
current six GET endpoints are editable through this control API.

## Fault rules

```json
[
  {
    "id": "rate-limit-next-review",
    "method": "GET",
    "path": "/repos/acme/app/pulls/42/reviews",
    "query": {},
    "status": 403,
    "headers": { "Retry-After": "2", "X-RateLimit-Remaining": "0" },
    "body": "{\"message\":\"API rate limit exceeded\"}",
    "delayMs": 0,
    "disconnect": false,
    "remaining": 1
  }
]
```

The first matching unexhausted rule wins. `method` and `path` match exactly when
nonempty; omitted/empty values match anything. Paths are decoded and exclude
`/api`, e.g. `/repos/acme/app/git/ref/heads/feature/example`. `query` matches a
subset of query parameters. Discovery happens even if a matching fault overrides
the response.

- `status`: `0` or omitted preserves the normal status; otherwise `200`–`599`.
- `headers`: outgoing response headers.
- `body`: optional raw string; omitted preserves the normal body, `""` sends an
  empty body. This can contain invalid JSON.
- `delayMs`: `0`–`600000`; the request remains cancellable during the delay.
- `disconnect`: terminate the request without an HTTP response.
- `remaining`: `null`/omitted is persistent, positive N affects N requests, and
  `0` is exhausted. Consumption is atomic across concurrent requests.

Delay and disconnect settings are independent of document state. Droner's current
HTTP timeout is 10 seconds. Reset also excludes old in-flight responses from the
new journal. The journal retains 200 completed requests, each with at most 64 KiB
of body, and records served/cancelled/disconnected outcomes. It does not record
incoming authorization headers or claim that Droner applied a response.
