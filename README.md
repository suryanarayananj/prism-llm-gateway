# Prism: AI-Powered LLM API Gateway

An OpenAI-compatible LLM API gateway providing a single entry point for applications with virtual API keys, USD/token budgets, RPM/TPM rate limits, model aliases (`fast` / `smart` / `auto`), per-key semantic caching, and multi-provider failover. Includes a React Admin Console and Chat UI built on top of the gateway.

**Verification & Benchmarks:** [`VERIFICATION.md`](VERIFICATION.md) (smoke tests, concurrency load tests, routing accuracy evaluation, cost reconciliation, and latency percentiles).

---

## Live Demo

### 1. Wake the Gateway API
The backend runs on Render's free tier and sleeps after inactivity. Open the health endpoint first and wait ~30 seconds until you see `"status":"ok"`:
* **API Health:** https://prism-gateway-wlzq.onrender.com/health

### 2. Launch the Interfaces
| Interface | Live URL | Credentials / Notes |
|---|---|---|
| **Chat UI** | https://prism-chat-gateway.vercel.app | **Username:** `demo` / **Password:** `demo123` |
| **Admin Console** | https://prism-admin-gateway.vercel.app | **Admin Token (if prompted):** `prism-admin-demo` |

### 3. Quick 60-Second Walkthrough
1. **Test Routing & Streaming (Chat UI):** Sign in as `demo` and send a prompt (e.g., *"What is an LLM?"*) to observe SSE streaming and auto-routing.
2. **Test Semantic Caching (Chat UI):** Ask a slightly rephrased version of the same question to trigger a local MiniLM semantic cache hit (`$0` metered cost).
3. **Inspect Telemetry (Admin Console):** Open **Overview**, **Requests**, and **Cache** to see your live request logs, latency metrics, and cache hit counters update in real time.

---

## High-level design

```mermaid
flowchart LR
  api[Via_API] --> gateway[Fastify_gateway]
  adminApp[React_admin] --> gateway
  chatApp[React_chat] --> gateway
  gateway --> sqlite[(SQLite_prism_db)]
  gateway --> embed[Local_embedding_model]
  gateway --> adapter[Provider_adapter]
  adapter --> alpha[Provider_alpha]
  adapter --> beta[Provider_beta]
```

| Piece | Role |
|---|---|
| **Via API** | Calls `POST /v1/chat/completions` with a virtual key |
| **React admin** (`web/admin`, `:5173`) | Ops console → `/admin/*` (usage, requests, cache, plans, teams, users, charts) |
| **React chat** (`web/chat`, `:5174`) | Browser chat → `/app/*` (username/password; server holds the virtual key) |
| **Fastify gateway** (`src/`) | HTTP shell for auth, limits, budget, guardrails, **routing**, cache, metering, logs |
| **`auto` router** (inside gateway) | Local rules first; if unclear, optional small LLM classifier (`openai/gpt-4o-mini` via OpenRouter) → `fast` or `smart` |
| **SQLite** (`data/prism.db`, WAL) | Keys, usage, request logs, cache vectors, plans / teams / users |
| **Local MiniLM** | Embeddings for per-key semantic cache (not for routing) |
| **Adapter** | One upstream client. Alpha/beta slots fail over through OpenRouter. |

---

## Technology stack (and why)

| Technology | Where | Why we used it |
|---|---|---|
| **Node.js 22+** | Gateway runtime | Native `node:sqlite`, modern ESM, low-overhead SSE streaming |
| **Fastify** | HTTP server | Low overhead, modular plugins, fits a streaming gateway better than a heavy MVC stack |
| **SQLite + WAL** (`node:sqlite` DatabaseSync) | `data/prism.db` | Single-process atomic budget/usage updates; zero external DB setup |
| **In-process RPM / TPM / health** | `limiter.js`, `health.js` | Single gateway instance; synchronous check-and-consume prevents race conditions |
| **`@xenova/transformers` (MiniLM)** | Semantic cache | Local embeddings — no paid embedding API |
| **OpenRouter** | Via adapter only | Live upstream models and the optional `auto` classifier |
| **Vite + React** | `web/admin`, `web/chat` | Separate frontends with isolated builds and ports |
| **Recharts** | Admin Overview / Accounting | Usage, cost, latency, and routing distribution charts |
| **Docker Compose** | Gateway | One-command local gateway with persistent DB and embedding volumes |

---

## Features

### Core Gateway & Reliability

- OpenAI-compatible `POST /v1/chat/completions` with `x-prism-*` diagnostic headers
- Virtual-key authentication, model allowlists, synchronous RPM limits, TPM limits (reserve/finalize), and monthly USD/token budgets
- Real-time metering from upstream provider `usage` × configurable model price table
- Unbuffered Server-Sent Events (SSE) streaming with multi-chunk SSE replay on semantic cache hits
- Multi-provider **alpha → beta** failover with timeouts, exponential retries, health/degradation tracking, and least-latency / weighted routing strategies
- `fast` / `smart` / `auto` model aliases with hybrid rule-based + LLM classification
- Per-key semantic cache with TTL expiration (paraphrase hits without cross-key data leakage)
- Configurable prompt/PII guardrails (`off` / `flag` / `block` / `redact`) and automatic `fast` → `smart` escalation on refusal answers

### Admin Console (`web/admin`)

- **Overview** — Current-month cost/tokens; daily and per-model charts with **Tokens ↔ Cost** toggle and date range filters; routing distribution; latency percentiles; live provider health table
- **Requests** — Filterable request log with status codes, latency, cost, and rejection reasons
- **Cache** — Cached prompt/response entries and hit inspection, process + lifetime hit rate stats, manual entry deletion
- **Providers** — Alias-to-slot mapping and the OpenRouter model ids those slots call
- **Accounting** — Monthly spend tracking, cost-by-provider breakdown, and historical month selector
- **Access → Plan / Team / User** — Full CRUD; creating a **User** automatically mints a **virtual API key** inheriting the team’s plan; updating a plan propagates rules to active team keys
- **Virtual Keys** — Key creation, disable/enable, rotation (with seed-key protection), and secret masking toggles
- Granular plan policies: model allowlists, semantic cache similarity thresholds, guardrail modes, and optional multi-model **Verify** checker models
- Per-user **access modes**: API only / Chat only / Both

### Chat Application (`web/chat`)

- Username/password sign-in (virtual keys stay server-side); persistent conversation history (create / rename / delete) + SSE streaming
- Live **Token usage** progress bar (used vs monthly token cap)
- Live **Token predictor** estimating prompt tokens in the composer before sending
- Proactive **Token warnings** at 70% / 80% / 90% / 95%+ of the monthly cap
- Multi-model **Verify** toggle with `✓` verification badges on cross-checked answers
- Pre-seeded demo credentials: `demo` / `demo123`

---

## Request pipeline (data plane)

1. Client sends `POST /v1/chat/completions` with `Authorization: Bearer <virtual-key>` and alias `fast` / `smart` / `auto`.
2. Authenticate key → verify model allowlist → consume one RPM slot synchronously (**no `await` between check and consume**) → reserve TPM → enforce monthly budget & token caps.
3. Guardrails inspect the prompt (per-key modes: `off` / `flag` / `block` / `redact`).
4. If `auto`: evaluate local rules first; fall back to optional small classifier when OpenRouter is configured. Resolve alias → ordered primary + fallback chain.
5. Semantic cache lookup scoped strictly to **this virtual key + model**. Hit → emit stored response, `x-prism-cache: hit`, cost `0` (RPM still consumed).
6. Miss → adapter calls upstream with timeout + retries; on failure before first client byte → route to next provider, `x-prism-fallback: true`.
7. Stream SSE chunks as they arrive (`data: [DONE]` at end). Mid-stream failure terminates the client stream cleanly without splicing providers mid-response.
8. Compute cost from provider `usage` × `data/model_pricing.json`. Persist request log + atomic usage increment. Store successful responses in semantic cache.

**Browser chat:** `POST /app/login` → session token → `POST /app/chat` proxies to `/v1` using that user’s virtual key server-side and streams SSE back. The browser never handles raw API keys.

---

## Quick start (local)

Use this path to run the gateway against OpenRouter.

### Prerequisites

- Node.js **≥ 22**
- Python **3.9+** (`py -3` on Windows, `python3` on Linux/macOS)
- npm

### 1. Install dependencies

```bash
git clone https://github.com/suryanarayananj/prism-llm-gateway.git
cd prism-llm-gateway
npm install
npm --prefix web install
```

### 2. Configure environment

Copy `.env.example` → `.env` and set your key:

```env
PRISM_PORT=8080
PRISM_HOST=0.0.0.0
PRISM_UPSTREAM=openrouter
PRISM_UPSTREAM_TIMEOUT_MS=20000
OPENROUTER_API_KEY=sk-or-...
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
PRISM_ROUTING_STRATEGY=failover
PRISM_CACHE_TTL_SECONDS=86400
PRISM_ADMIN_TOKEN=prism-admin-demo
```

Restart the gateway after any `.env` change. Variables already exported in your shell take precedence over `.env`.

### 3. Start the gateway

```bash
npm start
```

Health check: `GET http://localhost:8080/health`

### 4. Start Admin & Chat UIs (optional)

```bash
npm run admin   # http://localhost:5173
npm run chat    # http://localhost:5174
```

Admin authenticates via `Authorization: Bearer prism-admin-demo` (or your `PRISM_ADMIN_TOKEN`).

**Seeded Chat UI account** (`research` team → access to `fast` / `smart` / `auto`):

| Field | Value |
|---|---|
| Username | `demo` |
| Password | `demo123` |
| Monthly token cap | 50,000 (demonstrates live usage bar & threshold warnings) |

### 5. Docker Compose

Requires [Docker Desktop](https://www.docker.com/products/docker-desktop/) (or Docker Engine + Compose v2).

```bash
docker compose up --build
```

| Service | Role | Host port |
|---|---|---|
| `gateway` | Prism Fastify API | `8080` |

**Persistent volumes:** `prism-db` → `/data/prism.db`; `prism-embeddings` → cached MiniLM weights.

**Quick verification:**

```bash
curl http://localhost:8080/health
curl -s http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer prism-sk-search-1a2b3c" \
  -H "Content-Type: application/json" \
  -d '{"model":"fast","messages":[{"role":"user","content":"ping"}]}'
```

Stop containers: `docker compose down` (preserves volumes) or `docker compose down -v` (resets DB + embeddings).

---

## Seeded demo keys & verification drills

Seed keys are loaded from `data/seed_keys.json` into SQLite on initial boot.

| Virtual key | Team | Budget | RPM | Allowlist | Semantic cache | Primary scenario |
|---|---|---|---|---|---|---|
| `prism-sk-search-1a2b3c` | search | $50 | 60 | `fast` | on (threshold **0.92**) | Smoke tests / semantic cache hits |
| `prism-sk-research-4d5e6f` | research | $500 | 300 | `fast`, `smart`, `auto` | on (0.92) | Routing evaluation / multi-alias |
| `prism-sk-free-7g8h9i` | free-tier | $5 | **10** | `fast` | on (0.85) | Concurrency & RPM rate-limit load test |
| `prism-sk-budget-demo-0j1k2l` | budget-demo | **$0.00001** | 60 | `fast` | **off** | HTTP `402` budget exhaustion check |

**Chat UI demo user:** username `demo` / password `demo123` (team **research**, access **both**, token cap **50,000**).

### End-to-end verification scenarios

1. **Happy path completion:**

```bash
curl -s -i http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer prism-sk-search-1a2b3c" \
  -H "Content-Type: application/json" \
  -d '{"model":"fast","messages":[{"role":"user","content":"What is a message queue?"}]}'
```

Expect `200 OK`, OpenAI-compatible JSON payload, and headers `x-prism-provider`, `x-prism-cache`, `x-prism-fallback`, `x-prism-cost-usd`.

2. **Contract smoke & concurrency load tests:**

```bash
python scripts/smoke_test.py --url http://localhost:8080 --key prism-sk-search-1a2b3c --model fast
python scripts/load_test.py --url http://localhost:8080 --key prism-sk-free-7g8h9i --model fast --requests 30 --concurrency 10 --rpm-limit 10
```

3. **Budget enforcement (`402 Payment Required`):**

```bash
curl -s -i http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer prism-sk-budget-demo-0j1k2l" \
  -H "Content-Type: application/json" \
  -d '{"model":"fast","messages":[{"role":"user","content":"Long enough prompt to exceed the tiny monthly budget for budget-demo."}]}'
```

4. **Routing accuracy benchmark (runs against local rules):**

```bash
npm run eval:routing
```

---

## API documentation

### Authentication

| Plane | Mechanism |
|---|---|
| Data plane | `Authorization: Bearer <virtual-key>` |
| Admin API | `Authorization: Bearer <PRISM_ADMIN_TOKEN>` (local default `prism-admin-demo`; required in production) |
| Chat app | Session token issued by `POST /app/login` |

### Data plane

#### `POST /v1/chat/completions`

OpenAI-compatible completion endpoint. Accepts `model` (`fast` | `smart` | `auto` or raw model ID), `messages`, and optional `stream` (`boolean`).

**Execution pipeline:** auth → allowlist → RPM → TPM (reserve) → budget/token caps → guardrails → route → semantic cache → upstream adapter → cost metering + log (TPM finalize).

**Response headers:**

| Header | Meaning |
|---|---|
| `x-prism-provider` | Upstream provider and model that served the request (e.g., `alpha/alpha-small`) |
| `x-prism-cache` | `hit` or `miss` |
| `x-prism-fallback` | `true` when a secondary/fallback model served the response |
| `x-prism-cost-usd` | Metered USD cost (`0` on cache hits; omitted on SSE streams, though logged in SQLite) |
| `x-prism-escalation` | `true` when a refusal-style response was retried on the `smart` tier |

Streaming responses return `Content-Type: text/event-stream`, emitting chunks as `data: …` and terminating with `data: [DONE]`. Mid-stream upstream failures terminate the client stream cleanly rather than splicing providers mid-response.

#### Error responses

Structured in OpenAI’s `{ "error": { "message", "type", "code" } }` format:

| Scenario | HTTP Status | `type` |
|---|---|---|
| Invalid or missing virtual key | `401` | `authentication_error` |
| Model not permitted by key allowlist | `403` | `model_not_allowed` |
| RPM limit exceeded | `429` | `rate_limit_exceeded` |
| TPM limit exceeded | `429` | `tpm_limit_exceeded` |
| Monthly USD or token budget exhausted | `402` | `budget_exceeded` |
| Unknown model alias or ID | `404` | `not_found_error` |
| All upstream providers failed | `502` | `upstream_error` |
| Guardrail policy violation (`block`) | `400` | `invalid_request_error` |
| Empty or malformed `messages` array | `400` | `invalid_request_error` |

### Admin endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/admin/usage?key=` | Aggregated usage & spend totals |
| `GET` | `/admin/logs?limit=` | Recent request logs |
| `GET` | `/admin/cache/stats` | Process and lifetime cache hit/miss metrics |
| `GET` | `/admin/cache/entries`, `/admin/cache/hits` | Inspect cached prompts and hit history |
| `GET` | `/admin/keys` | List virtual keys |
| `POST` | `/admin/keys` | Mint a virtual key (`team` + `plan_id` or custom limits) |
| `POST` | `/admin/keys/:id/disable` · `/enable` · `/rotate` | Key lifecycle management (seeded keys protected) |
| `GET/POST/PATCH` | `/admin/plans`, `/admin/teams`, `/admin/users` | Resource CRUD (creating a user mints a key from its team plan) |
| `GET` | `/admin/observability` | Latency percentiles (`p50`/`p95`/`p99`), per-provider outcomes, routing buckets |
| `GET` | `/admin/providers/health` | Rolling 60s degradation window |
| `GET` | `/admin/providers/catalog` | Alias → slot mapping (mock IDs & OpenRouter IDs) |
| `GET` | `/admin/models` | Assignable model aliases for plans |
| `DELETE` | `/admin/records/:table/:id` | Delete a single record |
| `DELETE` | `/admin/records/:table` | Clear a table (enforces foreign-key guards) |

### Chat app endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/app/login` | Authenticate username/password → session token |
| `GET` | `/app/me` | Fetch user profile, token usage, and model allowlist |
| `POST` | `/app/chat` | Proxied completion (streams SSE using the user’s virtual key server-side) |
| CRUD | `/app/conversations` | Server-side conversation and message persistence |

### Health check

- `GET /health` — Service liveness probe (`{"status":"ok"}`)

---

## Gateway modules

| Module | Role |
|---|---|
| `src/server.js` | Fastify server bootstrap and route registration |
| `src/config.js` | Environment variables, pricing table, seed keys, aliases, OpenRouter mapping |
| `src/db.js` | SQLite WAL schema initialization, seeding, and prepared queries |
| `src/auth.js` | Virtual-key Bearer authentication and model allowlist enforcement |
| `src/adminAuth.js` | Admin Bearer token verification for `/admin/*` |
| `src/passwords.js` | `crypto.scrypt` password hashing and verification for Chat UI users |
| `src/limiter.js` | Synchronous in-process RPM and TPM reserve/finalize rate limiter |
| `src/budget.js` | Monthly USD spend and token cap enforcement |
| `src/router.js` | Hybrid `auto` tier classifier (local heuristics + optional LLM judge) |
| `src/cache.js` | Per-key semantic similarity cache powered by local MiniLM embeddings |
| `src/metering.js` | Token usage cost calculation against `data/model_pricing.json` |
| `src/guardrails.js` | Prompt injection and PII detection (`off` / `flag` / `block` / `redact`) |
| `src/health.js` | Rolling provider latency/error tracking, degradation detection, and routing order |
| `src/errors.js` | `PrismError` class and OpenAI-compatible error formatter |
| `src/providers/adapter.js` | Unified upstream HTTP client with timeouts, retries, failover, and SSE parsing |
| `src/routes/chat.js` | `POST /v1/chat/completions` handler |
| `src/routes/admin.js` | Admin Console REST APIs |
| `src/routes/appChat.js` | Chat UI authentication, history, and streaming proxy |

---

## Persistence (SQLite)

| Table | Contents |
|---|---|
| `plans` | Budget, RPM, TPM, token cap, model allowlist, cache threshold, guardrail modes, verify models |
| `teams` | Team name and assigned `plan_id` |
| `users` | User profile, team, scrypt password hash, access mode, monthly token cap |
| `chat_sessions` | Active session tokens for signed-in Chat UI users |
| `virtual_keys` | Per-user (or seeded) metered API keys with limits inherited from plans |
| `usage` | Monthly rollups per key: total requests, prompt/completion tokens, USD cost, cache hits |
| `request_logs` | Granular audit log per request (including rate-limit, budget, and guardrail rejections) |
| `cache_entries` | Scoped per virtual key + model: prompt text, MiniLM vector, cached response |
| `cache_hits` | Audit log of served cache hits (cosine similarity score, prompt, request ID) |
| `conversations` / `conversation_messages` | Persistent Chat UI threads |

---

## Routing and failover design

**Aliases** (configured in `data/gateway_config.sample.json`):

| Alias | Primary | Fallback |
|---|---|---|
| `fast` | `alpha-small` | `beta-small` |
| `smart` | `alpha-large` | `beta-large` |
| `auto` | Classify complexity → route to `fast` or `smart` chain | Same |

**`auto` classification:** Evaluates fast, deterministic local heuristics first (zero external latency, works offline). When confidence is low and `OPENROUTER_API_KEY` is configured, an optional lightweight classifier (`openai/gpt-4o-mini`) adjudicates the tier. Evaluation ground-truth labels (`expected_tier` in `data/routing_eval.jsonl`) are used strictly for offline benchmarking (`npm run eval:routing`) and are never read at runtime.

**Failover:** The adapter iterates through the resolved provider chain with per-attempt timeouts and retries. If the primary provider fails or times out **before** any bytes are sent to the client, Prism automatically fails over to the next provider and sets `x-prism-fallback: true`. Timeouts immediately advance to the next provider without retrying the stalled upstream; transient HTTP errors retry up to 3 times with backoff. Mid-stream failures terminate the stream with an error frame rather than splicing two models mid-sentence.

**Refusal escalation:** If a non-streaming `fast`-tier model returns a refusal-style response, Prism automatically retries the request on the `smart` tier, sets `x-prism-escalation: true`, and records `escalated_to_smart` in the request log.

**Guardrails:** Configurable per plan/key for both prompt injection and PII (`off`, `flag`, `block`, or `redact`). Default policy sets `injection=block` (returns HTTP `400`) and `pii=flag` (allows completion while tagging `pii:flag` in audit logs).

### Environment configuration switches

| Setting | Values | Effect |
|---|---|---|
| `PRISM_UPSTREAM` | `openrouter` (default) | Live OpenRouter models. |
| `PRISM_UPSTREAM_TIMEOUT_MS` | Milliseconds (default `1000`) | Per-attempt upstream timeout before failing over. Increase (e.g., `15000`) when calling live OpenRouter models. |
| `PRISM_ROUTING_STRATEGY` | `failover` (default), `least_latency`, or `weighted` | Determines provider selection order among **healthy** upstreams. |
| `PRISM_CACHE_TTL_SECONDS` | Seconds (default `86400`) | Default TTL for semantic cache entries (overridable per key/plan). |
| `PRISM_CLASSIFIER_MODEL` | OpenRouter model ID (default `openai/gpt-4o-mini`) | Judge model used when `auto` local heuristic confidence is low. |
| `PRISM_ADMIN_TOKEN` | String | Bearer token protecting `/admin/*`. Required in production. Local runs use `prism-admin-demo` when it is unset. |
| `PRISM_CORS_ORIGINS` | Comma-separated origins | Extra browser origins. Local Vite and the live Vercel apps are already allowed. |
| `REDIS_URL` | Redis URL | Shared RPM, TPM, and provider health. Empty keeps those counters in memory. |
| `PRISM_CHAT_PROXY_SECRET` | String | Server-only secret for the chat route. A public header cannot bypass chat-only keys. |

**Routing strategies:**
- `failover` — Strict priority order (`alpha` → `beta`), failing over on timeouts, errors, or degradation.
- `least_latency` — Routes to the healthy provider with the lowest rolling average response time.
- `weighted` — Balances traffic across healthy providers using latency divided by configured provider weight.

**Health & degradation window:** Within a rolling 60-second window, any provider with `≥ 3` samples exhibiting either an error rate `≥ 50%` or `p95` latency `≥ 5000 ms` is marked **degraded**. Healthy providers are always prioritized ahead of degraded ones until stale samples age out.

---

## Upstream modes

```text
Gateway core  →  Provider adapter  →  OpenRouter (alpha/beta slots mapped to vendor model ids)
```

When `PRISM_UPSTREAM=openrouter`, provider slots map to live models:  
`alpha-small` / `beta-large` → `openai/gpt-4o-mini`, `alpha-large` / `beta-small` → `google/gemini-2.0-flash-001`.

---

## Semantic cache architecture

- **Isolation:** Strictly scoped per **virtual key + model** to prevent cross-tenant data leakage.
- **Embeddings:** Local `Xenova/all-MiniLM-L6-v2` model running in-process (zero external embedding API cost).
- **Similarity threshold:** Configurable per plan/key (e.g., `0.92` for `search`, `0.85` for `free-tier`).
- **Billing & rate limits:** Only successful completions are cached; cache hits return `x-prism-cache: hit` and `$0` metered cost while still counting toward RPM limits.
- **Streaming replay:** Cached responses are replayed as standard OpenAI SSE chunks so streaming clients require zero special-case handling.

---

## Architectural trade-offs & design decisions

| Decision | Rationale |
|---|---|
| Fastify + SQLite WAL (`node:sqlite`) | Low-overhead SSE streaming and atomic single-process budget/usage increments without native C++ build friction. |
| Synchronous in-process RPM check | Eliminating `await` between rate-limit check and slot consumption guarantees zero over-admission under concurrent bursts. |
| HTTP `402` for budget vs `429` for rate limits | Gives downstream clients a clear machine-readable distinction between quota exhaustion and transient throttling. |
| Server-side metering from provider `usage` | Prevents clients from spoofing token counts while keeping cost accounting consistent across providers. |
| Unified `providers/adapter.js` | Alpha and beta are routing slots. Both call OpenRouter; only the vendor model id changes. |
| No mid-stream provider splicing | Terminating cleanly on mid-stream failure avoids corrupting partial JSON/code outputs with a second model's tokens. |
| Hybrid `auto` routing (heuristics + LLM judge) | Resolves obvious prompts in `< 1 ms` offline while reserving LLM classification for ambiguous queries. |
| Per-key semantic cache isolation | Prevents sensitive prompt/response leakage across teams sharing the same gateway instance. |

---

## Tests and verification commands

```bash
# Unit tests
npm test

# Routing classifier accuracy vs length baseline
npm run eval:routing

# End-to-end contract smoke test (requires a running gateway)
python scripts/smoke_test.py --url http://localhost:8080 --key prism-sk-search-1a2b3c --model fast

# Concurrency, RPM enforcement & cost reconciliation load test
python scripts/load_test.py --url http://localhost:8080 --key prism-sk-free-7g8h9i --model fast --requests 30 --concurrency 10 --rpm-limit 10

# Reconcile server-side metered spend
curl -s "http://localhost:8080/admin/usage?key=prism-sk-free-7g8h9i" -H "Authorization: Bearer prism-admin-demo"
```

Full benchmark outputs are documented in [`VERIFICATION.md`](VERIFICATION.md).

---

## Known limitations

- **Single-node rate limiting:** RPM/TPM buckets are stored in-memory per process and reset on restart; multi-instance deployments would require a shared Redis store.
- **Single-writer persistence:** SQLite WAL is optimized for single-node deployments rather than horizontally scaled writers.
- **Embedding cold start:** First boot downloads `Xenova/all-MiniLM-L6-v2` weights unless the `prism-embeddings` volume is pre-warmed.

---

## Project layout

```text
src/                    Fastify gateway core, routing, cache, guardrails, metering
web/admin/              React Admin Console (:5173)
web/chat/               React Chat UI (:5174)
data/                   Seed keys, sample gateway config, model pricing table
scripts/                Smoke tests and load tests
test/                   Unit tests and routing/cache evaluation suite
Dockerfile              Gateway container image
docker-compose.yml      Gateway plus persistent volumes
VERIFICATION.md         Smoke, load, routing accuracy, and latency benchmarks
README.md               Architecture, setup, API reference, and live demo guide
```