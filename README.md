# artifact

Self-hosted artifact publishing for agents. An agent writes an HTML page,
publishes it, and gets back `https://artifact.juliet.nyc/<id>`.

- **Hosting:** one Cloudflare Worker (`worker/src/index.js`, no dependencies)
  in front of one R2 bucket. A page view is one Worker invocation and one R2
  read. R2 has no egress fees, so at personal volume this stays inside the
  free tiers.
- **Lifetime:** artifacts stop being served 7 days after their last publish.
  A launchd job copies each one to the NAS first; the Worker's hourly cron
  deletes an expired artifact once it is archived, or 7 days after expiry if
  the archiver never reached it.
- **Password (optional):** stored as a salted PBKDF2 hash. Visitors get a
  small form and a signed, HttpOnly cookie scoped to that artifact. Scripts
  can use HTTP Basic auth (`curl -u :password`).
- **For agents:** a CLI, a plain HTTP API (one `curl`), a remote MCP server at
  `/mcp`, and a skill (`skills/artifact/SKILL.md`) that teaches agents to
  build small, fast pages.

## Use

```sh
artifact publish page.html [--slug name] [--password pw] [--ttl days]
artifact publish ./folder-with-index-html
artifact check page.html      # size and speed warnings, publishes nothing
artifact list
artifact rm <id>
artifact archive --dir /Volumes/home/artifacts
```

The CLI reads `ARTIFACT_TOKEN` (and optionally `ARTIFACT_URL`) from the
environment, or `{"token": "…"}` from `~/.config/artifact/config.json`.

MCP clients: add `https://artifact.juliet.nyc/mcp` as a Streamable HTTP server
with the header `Authorization: Bearer <token>`. For Claude Code:

```sh
claude mcp add --transport http --scope user artifact https://artifact.juliet.nyc/mcp \
  --header "Authorization: Bearer $ARTIFACT_TOKEN"
```

## HTTP API

All routes need `Authorization: Bearer <PUBLISH_TOKEN>`.

| Route | What it does |
| --- | --- |
| `POST /api/artifacts` | Publish. Raw body = `index.html` (options: `?slug=&title=&ttl_days=`, header `X-Artifact-Password`), or JSON `{html, files: [{path, content, encoding}], slug, title, password, ttl_days}`. Reusing a slug replaces the artifact. |
| `PUT /api/artifacts/:id/files/<path>` | Add or replace one file (raw body). |
| `GET /api/artifacts` | List. |
| `GET /api/artifacts/:id` | Details and file list. |
| `GET /api/artifacts/:id/files/<path>` | Download a file, bypassing the password. |
| `POST /api/artifacts/:id/archived` | Mark as archived (used by `artifact archive`). |
| `DELETE /api/artifacts/:id` | Delete now. |

## Deploy

Needs a Cloudflare account that holds the `juliet.nyc` zone, with R2 enabled.

```sh
cd worker
npx wrangler login
npx wrangler r2 bucket create juliet-artifacts
openssl rand -hex 32 | tee /dev/stderr | npx wrangler secret put PUBLISH_TOKEN
npx wrangler deploy          # creates the artifact.juliet.nyc DNS record and certificate
```

Then on each machine that should publish:

```sh
scripts/install.sh                                   # CLI + skill
scripts/install.sh --archiver /Volumes/home/artifacts   # only on the Mac that mounts the NAS
```

## Test

```sh
npm test
```

Runs the Worker against an in-memory R2 stand-in (`test/r2mock.mjs`),
including a pass over real HTTP with the actual CLI binary
(`test/e2e.test.mjs`). Nothing touches Cloudflare. After a deploy,
`scripts/smoke.sh` checks the live site.

## Things to know

- Links are unguessable, not private. Use a password for anything sensitive.
- Every artifact shares the `artifact.juliet.nyc` origin, so a page's script
  can read other artifacts the same visitor can open. Only publish pages you
  trust; do not serve third-party HTML from here.
- There is no rate limit on password attempts. Add a Cloudflare rate limiting
  rule on `*/__auth` if a password ever guards something that matters.
- The session cookie key is derived from `PUBLISH_TOKEN`; rotating the token
  signs every visitor out.
