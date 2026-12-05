# Live Wire

_Public name of the India Politics Flash project._

A 24/7 India-focused political news flash service. An always-on worker ingests the 20 RSS feeds in `config/india-news-rss.json`, filters for political relevance, translates and summarizes items (Hindi, Tamil, Bengali → English), clusters reports of the same event across publishers and languages, and assigns **evidence-based** verification badges. It publishes neutral English flashes to a newsroom-style site with live updates.

- **Zero npm dependencies.** Node ≥ 22.13 only (`node:http`, `node:sqlite`, `node:test`, `fetch`).
- Web and worker are **separate processes**. The worker never depends on a browser being open.
- Docs: [Architecture, costs, licensing](docs/ARCHITECTURE.md) · [Deployment runbook](docs/RUNBOOK.md) · [Acceptance checklist and status](docs/ACCEPTANCE.md)

## Quick start (local)
```bash
cp .env.example .env            # set SESSION_SECRET (48+ chars); LLM_API_KEY optional; set NODE_ENV=development, PUBLIC_BASE_URL=http://localhost:3000, DATABASE_PATH=./data/ipf.sqlite
npm run migrate                 # create or upgrade the database
npm run admin:create -- --username you --role admin   # prompts for a password (≥ 12 chars)
npm run seed:demo               # optional: FICTIONAL demo items, clearly labelled DEMO
npm run dev                     # web on :3000 + worker, as two processes
```
Open http://localhost:3000 (public site) and http://localhost:3000/admin (admin).

| Command | What it does |
|---|---|
| `npm run dev` | migrations, then web + worker together |
| `npm run web` / `npm run worker` | run one role (production uses one process each) |
| `npm run migrate` | apply pending SQL migrations |
| `npm test` | 72 unit and integration tests |
| `npm run validate:catalog` | schema-check the feed catalog and show ownership/independence groups |
| `npm run seed:demo` / `seed:clear-demo` | add or remove labelled fictional demo data |
| `docker compose up --build` | local reproducible stack (migrate → web + worker) |

## Public API
- `GET /api/flashes?section=&q=&from=&to=&state=&party=&topic=&source=&language=&verification=&urgency=&demo=&limit=&before=` returns `{schema_version, processed_at, stale, flashes[], next_cursor}`.
- `GET /api/flashes/:event_key` returns one flash plus its revision history.
- Also: `GET /api/facets` · `GET /api/sources` · `GET /api/status` · `GET /api/stream` (server-sent events).
- Metrics: `GET /api/metrics` (Prometheus; `Authorization: Bearer $METRICS_TOKEN` or an admin session).
- Health: `GET /api/health/live` · `GET /api/health/ready` (503 if the DB, the worker heartbeat or feed ingest is unhealthy) · `GET /api/health/worker`.

Each flash has these fields: `event_key, status, politics_relevance, headline_en, summary_en, original_headline, original_language, published_at, event_at, updated_at, source{id,name,tier,url}, verification_status, related_sources[], entities{people,parties,organizations,locations}, states[], topics[], urgency, why_it_matters, caveat, revision, is_demo, ai_generated`.

## Verification labels
| Label | Rule |
|---|---|
| Unverified · single source | Only one independent group. Feeds from the same publisher or owner, declared wire copy (PTI, ANI…) and near-identical syndicated text each count once. |
| Corroborated | Two or more independent groups. |
| Officially confirmed | A reviewer attached a record on an official government domain. |
| Disputed | Conflicting credible evidence. This always opens a human review. |

The language model never sets a label. High-stakes single-source items get a prominent UNVERIFIED caveat and a review task. Potentially defamatory or communal single-source items are held until a reviewer approves them.

## Project layout
```
config/india-news-rss.json     canonical source catalog (unchanged from the brief)
src/lib/                       xml + feed parser, fetch (SSRF, retries), time, text, schema validator, env, logger
src/db/                        SQLite access, migrations
src/pipeline/                  catalog, ingest, classify, llm, process, cluster, verify, flash, alerts
src/worker/                    durable queue + always-on worker
src/web/                       HTTP server, auth, queries, status, public/ (app.js + styles.css = minimal public page; admin.js + admin.css)
src/seed/demo.js               labelled fictional demo data
scripts/                       dev runner, catalog validator, admin creation, worker healthcheck
deploy/                        Caddyfile (HTTPS), litestream.yml (backups)
test/                          node:test suites
docs/                          architecture, runbook, acceptance
```

## Free hosting on GitHub (Actions + Pages)
`.github/workflows/update-site.yml` runs one pass of the real worker about every 10 minutes:
- polls every due catalog feed (robots.txt, ETag/Last-Modified, Retry-After, back-off);
- processes items (dedupe, clustering, evidence-based verification, optional LLM);
- exports `site/data.json`, builds `site/index.html` (`npm run build:standalone -- --static site`) and deploys both to GitHub Pages.

The page re-checks `data.json` every 60 s and shows **Stale data** if it is older than 45 min or ingestion is failing. The worker database is kept in the Actions cache, which is not public, so publisher teasers are never committed or published.

Setup:
1. Push this project to a **public** repository; the default branch must be `main`.
2. Go to Settings → Pages → Source: **GitHub Actions**.
3. Optional: add the secret Settings → Secrets → Actions → `LLM_API_KEY` for translation and AI summaries. Without it, flashes are headline-only.
4. Go to Actions → "Update site" → **Run workflow** to start immediately.

Limits compared with a server deployment:
- No realtime stream (the page polls every minute) and no admin dashboard or review approvals. Held items stay unpublished.
- Scheduled runs can be delayed by GitHub.
- GitHub pauses schedules in repositories with no activity for 60 days.

## Editable single file
`npm run build:standalone` writes `dist/india-politics-flash.html`: one self-contained file (HTML, CSS and JS) with all catalog sources embedded.
- `CONFIG.API_BASE = ''` opens from disk with fictional DEMO data.
- Set `CONFIG.API_BASE` to a deployed server's URL for live data and realtime updates.
- Set `CONFIG.DATA_URL` to a published `data.json` for the GitHub Pages mode.
