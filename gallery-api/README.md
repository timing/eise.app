# gallery-api

Small Hono backend for the Eise gallery submission flow.

Runs anywhere Hono runs. Local dev uses `@hono/node-server`. Production target: Bunny Edge Scripting.

## Local dev

```bash
cd gallery-api
cp .env.example .env
# edit .env — ADMIN_PASS at minimum
npm install
npm run dev
# → http://localhost:8787
```

Storage falls back to `./uploads/` and DB to `./gallery.db` when Bunny env vars are absent.

## Endpoints

Public:
- `GET /submissions/token` — an upload token, valid 10 minutes, bound to the caller's IP
- `POST /submissions` — multipart: `name`, `description`, `astrobin_url`, `image` (PNG, at least 16x16), `thumb` (WebP). Requires the token in an `X-Upload-Token` header, and an `Origin` on the CORS list if one is sent at all. Desktop clients (`Origin: app://eise`) are exempt from the token until 2027-06-01, because their web content lags by months; `scripts/upload-auth-census.mjs` says whether that exemption is still in use
- `GET /submissions` — approved list

Admin (HTTP Basic Auth: `ADMIN_USER` / `ADMIN_PASS`):
- `GET /admin/submissions[?status=pending|approved|rejected]`
- `POST /admin/submissions/:id/approve`
- `POST /admin/submissions/:id/reject`
- `DELETE /admin/submissions/:id`

## Deploy to Bunny Edge Scripting

Deploy path is TBD; the `createApp(env).fetch` handler is compatible with Bunny's fetch-based runtime.
