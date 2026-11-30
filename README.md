# Briefcast

**From a one-sentence marketing brief to a delivered SMS and email campaign, with Claude doing the drafting
and the backend doing the trusting.**

A marketer writes what they want in plain language, in Turkish or English:

> *Son 30 günde sepetine ürün ekleyip alışveriş yapmayan İstanbul'daki kullanıcılara %30 indirim
> hatırlatması gönder. Samimi ama kısa olsun.*

Briefcast turns it into a **validated audience rule** with live counts, **streams two copy variants** (A/B)
for SMS and email, lets the marketer edit and approve, then delivers through a **Postgres-backed queue** at
no more than 100 messages per second per channel while a **live dashboard** shows every send, retry and
failure.

![Composer: brief, audience, content and approve steps](docs/screenshots/composer.png)

Go · Vue 3 + TypeScript · PostgreSQL · Claude API (structured outputs, streaming, prompt caching) ·
Server-Sent Events · Docker Compose · GitHub Actions

---

## Highlights

- **The model proposes, the backend disposes.** Claude never writes SQL. It fills a typed segment DSL whose
  JSON schema is generated from the field catalog; the answer is strictly decoded and validated, and only a
  validated rule can be compiled — into parameterized SQL. Consent is not even a field the model can see.
- **Self-repairing LLM calls.** Validation errors go back to Claude as structured feedback (at most two
  repairs). Every call is recorded with tokens, cache reads, cost, latency and prompt version, and shown in the
  UI.
- **Streaming copy, honest limits.** SMS and email variants stream in over SSE. Lengths are checked *after
  worst-case personalization* — the longest real first name and city in that audience — so `{{first_name}}`
  can never push a message over 160 characters.
- **Exactly-once effect over an unreliable provider.** At-least-once delivery + an idempotent receiver:
  `SKIP LOCKED` claims, leases, `Idempotency-Key = message id`, a unique constraint per recipient and channel.
  The provider's own stats prove **0 duplicate deliveries** under chaos tests.
- **A rate limit that holds in every window.** A sliding-window log limiter commits each send's real departure
  time, so the provider measures **≤ 100 requests in any 1-second window** per channel — including after a
  worker crash and takeover.
- **Built for failure.** The mock provider injects latency, 5xx, 429 with `Retry-After`, hangs and invalid
  recipients. Retries use full-jitter backoff; a 429 pauses the whole channel; an outage never burns a
  message's retry budget.
- **More than a happy path:** A/B split by a deterministic hash, scheduled send, manual rule editor, "rewrite
  this variant" instructions, stop sending mid-run, and per-recipient language (Claude *adapts* the copy to
  English or Turkish instead of translating literally).
- **Brief templates and reuse:** start from a template gallery, or reuse any past campaign's brief in one
  click.

| Brief and templates | Validated audience |
|---|---|
| ![Brief step with the template gallery](docs/screenshots/brief.png) | ![Audience step: rule in words, counts per channel, LLM call details](docs/screenshots/audience.png) |

![Live dashboard during delivery](docs/screenshots/dashboard.png)

---

## Quick start

Requirements: Docker with Compose v2.

```bash
git clone https://github.com/OSMANSAKIR/briefcast.git
cd briefcast
docker compose up        # or: make up
```

Open <http://localhost:8080>. Compose runs the migrations, seeds 5000 synthetic users and starts the API, the
worker and the mock provider.

**No API key?** The app falls back to a deterministic **mock LLM** and shows a banner; the whole flow still
works. **With a key**, copy `.env.example` to `.env`, set `ANTHROPIC_API_KEY`, and run `docker compose up`
again. The default model is `claude-sonnet-5-5` (`ANTHROPIC_MODEL` to change it).

| Service | URL |
|---|---|
| Web UI + API | <http://localhost:8080> (`/healthz`, `/readyz`, `/metrics`, `/api/…`) |
| Worker | <http://localhost:9091> or 9092 (`/healthz`, `/readyz`, `/metrics`) |
| Mock provider | <http://localhost:8090> (`/stats`, `/admin/config`) |
| Postgres | `localhost:55432`, user / password / db `briefcast` |

---

## How it works

```mermaid
flowchart LR
    UI["Vue 3 SPA"] -- "REST + SSE" --> API["api (Go)"]
    API -- "structured outputs" --> LLM["Claude API<br/>(or mock)"]
    LLM -- "proposal" --> V{"strict decode<br/>+ validate<br/>+ repair loop"}
    V -- "ValidRule only" --> SQL["whitelist compiler<br/>($n params)"]
    API -- "approve: one transaction<br/>INSERT … SELECT rule AND consent" --> PG[("Postgres<br/>messages = queue")]
    W["worker (Go)<br/>one dispatcher per channel"] -- "claim: SKIP LOCKED + lease<br/>consent re-checked" --> PG
    W -- "≤ 100 / s / channel<br/>Idempotency-Key" --> P["mock SMS / email provider<br/>faults · 429 · hangs"]
    PG -- "progress snapshots" --> API
```

1. **Brief → audience.** Claude returns a rule in a small DSL (groups ANDed, conditions ORed). The server
   validates it, renders it back in words ("Şehir: İstanbul · Son 30 günde sepete ürün ekledi · Sepeti terk
   edilmiş") and counts the audience per channel with consent. The marketer can edit the rule in a
   catalog-driven editor; edits go through the same validator.
2. **Audience → content.** One streamed call returns two variants. Each is validated (SMS ≤ 160 code points
   after worst-case personalization, subject ≤ 80, only allowed variables); invalid answers are repaired.
3. **Approve.** Choose channels, Send A / Send B / A/B 50-50, now or scheduled. Approval is idempotent and
   enqueues every message in a single transaction — no dual write between a database and a broker.
4. **Deliver.** The worker holds an advisory lock per channel, claims batches, rate-limits, retries by policy
   and records every attempt. The dashboard streams progress, throughput, ETA and errors by kind.

Why each piece was chosen, with the alternatives that were rejected, is in [`DECISIONS.md`](DECISIONS.md).
API, SSE, DSL, provider and metric contracts are in [`docs/contracts/`](docs/contracts/).

| Path | What lives there |
|---|---|
| `cmd/api`, `internal/api`, `internal/campaign` | HTTP API, campaign state machine, approve transaction, dashboard hub |
| `internal/llm` (+ `anthropic`, `mock`, `claudecode`, `prompts`, `eval`) | LLM service: prompts, validation pipeline, repair loop, call accounting |
| `internal/segment`, `internal/catalog` | Segment DSL: strict parse, validate, whitelist compile, render, count |
| `internal/content` | Character counting, variables, worst-case personalization, HTML rendering |
| `cmd/worker`, `internal/delivery` | Dispatcher, limiter, retry policy, leases, scheduler, graceful shutdown |
| `cmd/mockprovider`, `internal/mockprovider` | The fault-injecting SMS/email provider |
| `internal/store` | Embedded migrations, per-test databases |
| `web/` | Vue app, Vitest unit tests, Playwright end-to-end tests |

---

## Tests and evidence

| Command | What it runs |
|---|---|
| `make test` | `go vet`, `go test -race` for every package and Vitest — in containers, on a network without internet, no API key |
| `make e2e` | Playwright against the full stack: brief → audience → streamed variants → edit → approve → dashboard |
| `make acceptance` | 14 end-to-end scenarios through the HTTP API (prompt injection, consent bypass, A/B split, cancel mid-send, scheduled send, double approve, per-language send…) → [`docs/acceptance/`](docs/acceptance/) |
| `make stress` | Delivery chaos with real worker processes, and API load → [`docs/stress/`](docs/stress/) |
| `make eval PROVIDER=mock\|anthropic` | 17-brief golden set; audiences compared as user-id sets → [`docs/eval/`](docs/eval/) |
| `make lint` | golangci-lint + vue-tsc |

CI runs lint, unit tests, end-to-end and acceptance tests on every push, all with the mock LLM.

What the numbers say:

- **Rate limit:** 5000 users, 7542 messages — the provider measured at most **100** requests in any 1 s
  window per channel, 0 duplicate deliveries, approve in 0.16 s, done in 72 s.
- **Chaos:** 25 000 users / 49 463 messages with a worker killed mid-run, plus provider and database outages:
  no duplicates, no delivery without consent, every message reaches a final state.
- **API load:** a 5000-user approve returns in a median 128 ms; of 100 racing approves of one campaign exactly
  one wins; segment previews at 100 000 users: p95 40 ms.
- **Real model:** 17-brief eval with Claude Sonnet 5.5 — 16/16 segments valid on the first try, 14/14 exact
  audiences, 16/16 contents valid, $0.12 for the whole run. The acceptance suite passes 13/13 against the real
  API for $0.16.
- **Red team:** 45 hostile briefs and model answers run in `make test`; no path from model text to SQL text.

---

## Configuration

Everything is optional; [`.env.example`](.env.example) lists every variable with its default.

| Variable | Default | Meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | empty | Empty → mock LLM with a banner |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-5` | Model for the Claude adapter |
| `LLM_PROVIDER` | `auto` | `auto`, `anthropic`, `mock`, `claudecode` (dev only, uses a local Claude Code CLI) |
| `RATE_LIMIT_PER_CHANNEL` | `100` | Max sends per channel in any 1 s window |
| `SEED_USERS` | `5000` | Synthetic users (deterministic, idempotent seed) |
| `PROVIDER_ERROR_RATE`, `PROVIDER_429_RATE`, `PROVIDER_HANG_RATE`, `PROVIDER_LATENCY_*` | small | Mock-provider faults; also changeable at runtime from the dashboard |

Paid API calls are guarded: `make up`, `test`, `e2e` and `stress` always force the mock, and the targets that
can reach the real API (`smoke-live`, `eval PROVIDER=anthropic`, `acceptance PROVIDER=anthropic`) refuse to
run without `CONFIRM_SPEND=yes`.

---

## Known limits and next steps

- **Rate-bound assumption:** the guarantee holds while one-way network delay plus provider decode stays under
  25 ms (sub-millisecond on the compose network). An assumption-free variant is a one-line switch at ~84/s
  (DECISIONS D-7). After a worker starts or takes over a channel it waits ~4 s so it cannot overlap the
  previous holder's last window.
- **Characters are code points.** A 93-character Turkish SMS is valid but costs two UCS-2 segments; the UI
  shows encoding and segment count.
- **A/B without engagement data:** the mock provider has no opens or clicks, so the dashboard compares
  delivery per variant, not conversion.
- **Language adaptation** is checked for variables, links, phone numbers, length and language, not meaning.
  Next step: a cheap second LLM call that flags a changed offer or an added claim as a warning.
- **Dashboard polling:** one aggregate query per running campaign every 500 ms; LISTEN/NOTIFY is the next step
  for many concurrent campaigns.
- No authentication or multi-tenancy: a single-marketer application with synthetic data only.

## License

[MIT](LICENSE)
