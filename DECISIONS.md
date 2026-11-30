# DECISIONS

Architecture decisions, ADR-lite: **context → decision → alternatives → consequences**.

Guiding rule when a choice was open: safest for the hard requirements, then most reversible, then simplest to
explain.

---

## D-1 · The model proposes, the backend disposes

- **Context.** Calling Claude is easy; making its output safe to act on is the actual work.
- **Decision.** Nothing the model emits is trusted or executed. Every answer goes through: stop-reason check →
  strict JSON decode (unknown fields and trailing data rejected) → structural check → semantic check → only then
  a typed value. The LLM never sees user rows or PII: only the field catalog, aggregate counts and the brief.
  The brief is wrapped in `<brief>` tags and the system prompt says it is data, not instructions.
- **Alternatives.** Trust the structured-output guarantee alone; let the model write SQL.
- **Consequences.** More code than a single call, but every failure is a structured error
  `[{path, code, message}]` that the UI and the repair loop can use. A red-team pass (45 hostile cases) found
  no path from model or brief text to SQL text.

## D-2 · One provider interface, three adapters

- **Context.** Development happened without an API key, but anyone running the app may bring one.
- **Decision.** `llm.Provider` is a thin transport. Prompts, validation, repair and `llm_calls` accounting
  live once in `internal/llm`, so every adapter gets the same guarantees.
  - `anthropic` — the delivered path: official Go SDK, streamed, structured outputs.
  - `mock` — deterministic; used by every test and by compose when no key is set.
  - `claudecode` — **dev-only, host-only**: shells out to the local Claude Code CLI (`claude -p`) on a
    Claude subscription with Sonnet. It is how prompts and evals were validated against a real model without
    a key. Never used in tests, CI or as a default.
  - `LLM_PROVIDER=auto` (compose default) picks `anthropic` when `ANTHROPIC_API_KEY` is set, otherwise `mock`
    with a banner in the UI. An explicit `LLM_PROVIDER=anthropic` without a key fails fast.
- **Alternatives.** Anthropic only (nothing runnable without a key); mock only (no real-model evidence);
  drop `claudecode` (loses the cheap way to validate prompts against a real model).
- **Consequences.** `docker compose up` always demos end to end. The real-API request shape is covered by
  contract tests (outgoing body asserted against an httptest server, SSE fixtures copied from the docs) and by
  `make smoke-live`, which needs an explicit spend flag.

## D-3 · Structured outputs, wire schema, and the repair loop

- **Context.** Structured outputs support only a JSON Schema subset: no recursion, no
  `minimum`/`maximum`/`minLength`, `additionalProperties: false` everywhere. Forced `tool_choice` returns 400 on
  Sonnet 5.5. The Go SDK does not strip unsupported keywords.
- **Decision.**
  - `output_config.format` with a **wire schema generated from `internal/catalog`** (`make schema`); a test
    fails if the committed file drifts or contains an unsupported keyword.
  - Conditions are an `anyOf` of typed variants (number/scalar, number/between, enum/scalar, enum/list, bool,
    date/relative, date/absolute, date/null), so constrained decoding already rules out op/type mismatches.
    Ranges and limits the schema cannot express are enforced by the validator.
  - Adaptive thinking at effort `low` (thinking cannot be disabled on Sonnet 5.5); the stable system prompt
    carries `cache_control`.
  - **Repair loop:** on validation failure, the structured errors go back to the model as a follow-up turn;
    at most **2 repairs**, each recorded in `llm_calls` with purpose `repair`. Rules are never relaxed and
    nothing is auto-fixed silently; still invalid → 422 with the errors, and the UI offers regenerate or manual
    edit. `refusal` is shown and never repaired. `max_tokens` re-sends the same turn with the limit doubled.
  - For content, only errors on the **requested** channels trigger a repair; `valid_for` still reports both.
  - Issue lists sent back to the model are capped at 20 (`too_many_errors`), so a hostile answer cannot inflate
    the repair turn (red-team RT-1).
- **Alternatives.** Forced tool use (400 on current models); free-form JSON plus parsing (no constrained
  decoding); unlimited repairs (unbounded cost and latency).
- **Consequences.** At most 3 calls per task, each visible in the UI (attempts, tokens, cost, prompt version).
  The server-side refusal fallback beta stays **off** by default.

## D-4 · Segment DSL and whitelist compiler

- **Context.** LLM output must never be executed directly as SQL.
- **Decision.**
  - A fixed-depth DSL: `groups` ANDed, `conditions` inside a group ORed (CNF), so the schema is not recursive.
  - Fields come only from `internal/catalog`; each maps to a fixed SQL expression. Operators are typed
    (number, enum, bool, date). Relative time uses `*_days` operators, so the model never computes dates.
  - Null semantics are part of the contract: `not_within_last_days N` includes "never".
  - **Only the validator can construct `segment.ValidRule`**, and the compiler accepts only `ValidRule`, so no
    code path can compile unvalidated output. Every value is a `$n` parameter (`= ANY($n)` for lists).
  - Limits: ≤ 5 groups, ≤ 10 conditions per group, ≤ 20 in total, lists ≤ 50, days 1..3650.
  - Provable contradictions on the same field are errors; duplicates are warnings; an audience of 0 blocks
    approval.
  - **Consent is not a DSL field**: the model cannot target or untarget it (D-9).
  - The UI's primary display is a **server-rendered** description of the validated rule; the model's
    explanation is secondary. Manual edits (`PUT …/segment`) go through the same strict decoder.
- **Alternatives.** Model-written SQL with a parser/sandbox (unbounded attack surface); a recursive boolean
  tree (not expressible in structured outputs).
- **Consequences.** Some briefs cannot be expressed exactly; those parts go to `unsupported_criteria` and
  `assumptions`, which the UI shows. The default brief maps to
  `city = İstanbul AND last_cart_add_at within 30 days AND cart_abandoned`.

## D-5 · Character counting and personalization

- **Context.** The limits are "SMS ≤ 160, email subject ≤ 80 characters". Bytes are wrong for Turkish (`ş` is 2 bytes); real SMS
  billing counts GSM-7 or UCS-2 segments.
- **Decision.**
  - A character is a **Unicode code point** (Go `utf8.RuneCountInString`, JS `[...s].length`); shared test
    vectors run in both Go and Vitest.
  - SMS ≤ 160 **after worst-case personalization**: each variable is replaced by the longest value among the
    consented recipients of that channel. First names over 20 runes render the per-language fallback instead
    (no mid-name truncation), so the worst case is `max(min(longest, 20), fallback)`.
  - Encoding (GSM-7 / UCS-2) and segment count are shown as information; Turkish letters force UCS-2.
  - Variables: `{{first_name}}` and `{{city}}` only. Rendering is single-pass, so a user named `{{city}}` stays
    literal. Control, bidi and line-separator characters are stripped from values; email HTML is escaped.
  - Defense in depth: a rendered SMS over 160 at send time is a permanent `content_too_long` failure and an
    alert metric.
- **Alternatives.** Enforce a single real segment (≤ 70 with Turkish letters; stricter than needed); count
  UTF-16 units (differs between languages' natural APIs).
- **Consequences.** A Turkish SMS of 93 code points is valid but costs 2 UCS-2 segments; the UI says so.
  Switching to single-segment is ~1 h (rule, vectors, prompt budget, UI).

## D-6 · Postgres is the datastore and the queue

- **Context.** Sending must be asynchronous and survive crashes.
- **Decision.** Transactional outbox plus `FOR UPDATE SKIP LOCKED`.
  - Approve is **one transaction**: `SELECT … FOR UPDATE NOWAIT` on the campaign, re-validation of the
    content, a set-based `INSERT INTO messages … SELECT … FROM users WHERE <compiled rule> AND
    <channel>_consent ON CONFLICT DO NOTHING`, and a guarded `content_ready → sending` transition. No dual
    write between a DB and a broker. 5000 users enqueue in ~0.16 s.
  - Concurrent approves of *different* campaigns enqueue one at a time behind a transaction-scoped advisory
    lock: ten bulk inserts in parallel took 14–55 s each on the compose Postgres and timed out;
    in sequence all ten finish in seconds (stress S3).
  - Workers claim batches with `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED LIMIT n)`, set a 30 s
    lease and re-check consent in the same statement.
  - The dashboard reads the same tables: one aggregate query per campaign every 500 ms, shared by all
    subscribers of that campaign, pushed over SSE.
- **Alternatives.** Postgres + Redis Streams; NATS JetStream or Kafka.
- **Consequences.** Everything is inspectable with SQL and there are fewer moving parts. The ceiling is
  Postgres write throughput: at 100 msg/s per channel this is far away. A broker becomes the right move at
  thousands of messages per second, many channels or many independent consumers — then the outbox stays and
  a relay publishes from it.

## D-7 · The rate limiter: ≤ 100 per channel in any 1-second window

- **Context.** The provider allows at most 100 messages per second **per channel**. The mock provider measures
  arrivals independently (max requests in any sliding 1 s window). A token bucket with burst does not bound
  every window; pacing slot *reservations* also failed: an internal review reproduced up to 141 requests in 1 s at
  the provider from cold connections, timer delays and replica takeover.
- **Decision.**
  - **One active dispatcher per channel**, elected with `pg_try_advisory_lock` on a dedicated connection;
    other replicas are hot standbys. Replicas add failover, not throughput: the limit caps throughput anyway.
  - A **two-phase sliding-window log limiter**: `Acquire` admits a send; the send's real departure time is
    committed from `httptrace.WroteRequest`. Slot *s* may start only when the departure of slot *s − N* is at
    least **W = 1 s + 25 ms** old.
  - **The stated assumption:** the one-way network delay plus the provider's decode time is below the 25 ms
    guard. On a Docker bridge it is well under 1 ms. Under that assumption no 1 s window at the provider can
    hold more than N arrivals. Throughput ≈ 97.6/s.
  - Takeover safety: a new lock holder cannot know what the previous one sent, so it waits W plus the
    lock-loss detection bound (≈ 4 s) before its first send, also at first start. Queued sends are tied to the
    lock term's context and are released when the lock is lost. net/http's hidden replay of POSTs is disabled
    (`GetBody = nil`), so every request on the wire went through the limiter.
  - **Switching to the assumption-free variant (B) is one line:** commit the slot at response receipt instead
    of at `WroteRequest` (the `tk.Departed(...)` call site in `internal/delivery/dispatcher.go`). It needs no
    network assumption and gives ≈ 84/s at default latency.
- **Alternatives.** Token bucket (bursts over 100 in some windows); a count safety margin (not a bound — the
  live run showed 101 with margin 0 before the fix); B as above.
- **Consequences.** Measured on compose at 100/s with safety margin 0: 5000 users, 7542 messages, provider max
  **100** requests in any 1 s window per channel, 0 provider-limiter rejections, 0 duplicates, done in 72 s.
  Stress S1/S2/S7 assert the same bound. Cost: ~4 s of silence after start or takeover; S1 averages 84–90/s per channel over the whole run.

## D-8 · Retry policy

- **Context.** The mock provider fails, delays and throttles on purpose; the retry strategy has to cope.
- **Decision.** A policy table (`internal/delivery/retry.go`):

  | Provider outcome | Class | Action | Counts toward 5 attempts |
  |---|---|---|---|
  | 2xx | success | `sent` | — |
  | 400 / 404 / 422 / other 4xx | permanent | `failed`, no retry | — |
  | 401 / 403 | config | pause the channel 30 s, message stays queued, alert | no |
  | 429 | throttled | pause the **whole channel** until `Retry-After` (default 1 s, cap 30 s) | no; separate cap of 20 |
  | 408 / 5xx | transient | full-jitter backoff: base 1 s, ×2, cap 60 s | yes |
  | timeout / connection dropped after it was made | ambiguous | retry with the **same Idempotency-Key**; when attempts run out, up to 3 confirmation replays (D-10) | yes |
  | no connection could be made (refused, DNS, dial timeout) | unreachable | pause the channel 2 s, message stays queued | **no** |

  - 429s answering requests sent before the current pause belong to the same overload event: they may extend
    the pause to their own `Retry-After` but never restart it.
  - **Unreachable:** the HTTP client knows whether a connection was ever assigned
    to the request (`httptrace.GotConn`). If not, not one byte reached the provider, so the try is not an
    attempt, and queued messages survive an outage of any length instead of burning their budget.
- **Alternatives.** Count every connection error (an outage over ~30 s fails messages); retry forever (hides
  permanent errors); a fixed delay (synchronized retry storms).
- **Consequences.** Exhausted messages end `failed` with `last_error`, visible in the UI and the messages API.
  A "retry failed" button is a possible next step.

## D-9 · Consent enforcement

- **Decision.** Two independent checks, neither under the model's control:
  1. **Enqueue:** the approve `INSERT … SELECT` has `AND u.<channel>_consent` in SQL.
  2. **Claim:** the claim statement joins `users` again; a recipient who withdrew consent after approval
     becomes `skipped_no_consent` and is never sent.
- **Consequences.** Stress invariant I2 joins the provider's delivered list with the users table: 0 deliveries
  without consent in every scenario.

## D-10 · Duplicate prevention in layers: at-least-once + idempotent receiver = exactly-once effect

- **Context.** The same message must never reach the same person twice. Crashes between "provider
  accepted" and "DB updated" are unavoidable.
- **Decision.**
  1. `UNIQUE (campaign_id, user_id, channel)` on `messages`.
  2. Idempotent approve: `Idempotency-Key` required; a repeated key replays the stored response; a different
     key on an approved campaign is 409; a concurrent approve is 409 (`NOWAIT` lock).
  3. `SKIP LOCKED` claims: two workers never hold the same row.
  4. Leases plus `Idempotency-Key = message.id` towards the provider: a crash after send makes the lease expire,
     the retry carries the same key, and the provider returns the stored answer without delivering again.
  5. Proof: the provider's `/stats` reports `duplicate_recipient_deliveries`, asserted to be 0 in tests, stress
     and live runs.
  6. **Confirmation replays:** a try without an answer may have been delivered. When
     such a message runs out of attempts it gets up to 3 more tries with the same key, so the provider's stored
     answer confirms a recorded delivery instead of the DB reporting it as `failed`.
- **Alternatives.** Exactly-once delivery without receiver idempotency (impossible across a network).
- **Consequences.** A message is delivered at most once. Residual gap: if the remaining attempts *and* all three
  replays also hit faults, a delivered message can still end `failed` (its `last_error` says "delivery
  unconfirmed"); stress I5 bounds the provider/DB difference by exactly those messages.

## D-11 · Model choice

- **Decision.** Default `claude-sonnet-5-5`, overridable with `ANTHROPIC_MODEL`.
- **Alternatives.** Opus 5.5 (higher quality, twice the price, slower first token for a streaming UI);
  Haiku 4.5 (cheapest, not evaluated).
- **Consequences.** We ship the model our evals measured (through `claudecode`, which runs Sonnet). The
  per-call cost shown in the UI comes from the pricing table in `internal/llm/prices.go`.

## D-12 · Streaming transports

- **Decision.**
  - Content generation: `POST …/content/generate` answers `text/event-stream` (`meta`, `delta`, `repairing`,
    `result`, `error`), read with `fetch` and a small SSE parser. Client disconnect cancels the model call.
    The browser parses partial JSON tolerantly **for display only**; the server's `result` is canonical.
  - Dashboard: `GET …/events` (EventSource) sends a complete `snapshot` first and on every reconnect, so the
    client simply replaces its state; a ping every 15 s.
- **Alternatives.** WebSockets (bidirectional, not needed); LISTEN/NOTIFY instead of polling (the next step if
  many campaigns run at once).

## D-13 · Spend guard and secrets

- **Decision.** `make up`, `test`, `e2e` and `stress` force `LLM_PROVIDER=mock`. Only `make smoke-live` and
  `make eval PROVIDER=anthropic` can reach the paid API, and both refuse without `CONFIRM_SPEND=yes`. AI agents
  working on the repo are denied that string in project settings. `make secrets-check` runs gitleaks over
  the working tree and git history.

## D-14 · Test isolation

- **Decision.** `make test` runs `go vet`, `go test -race` and Vitest **in containers** on a Docker network
  without internet, with a tmpfs Postgres; each Go test creates and drops its own random database. No key is
  needed. `make e2e` runs Playwright in the pinned Playwright image against the compose stack and
  reaches the app as `http://api:8080`, a non-localhost origin on purpose (it caught a secure-context-only
  browser API).

## D-15 · Building with AI agents, verified by tests

- **Context.** Three independent areas (LLM, delivery, web) plus glue, built in a short time with Claude Code.
- **Decision.**
  - Contracts first: `docs/contracts/`, Go interfaces, migrations and a compiling skeleton came before any
    feature, so the areas could be built in parallel (one agent per area, each in its own git worktree).
  - Every merge was gated by a diff review and a green `make test`.
  - Read-only verifier agents at checkpoints: a reliability reviewer on delivery, a red-team on the LLM path.
- **Alternatives.** One long session (no parallelism, context exhaustion); fully autonomous agents without
  checkpoints (unreviewed merges).
- **Consequences.** The verifiers found real defects that green unit tests missed: the rate bound under
  takeover and cold connections, an empty rule from a misspelled manual edit, NUL bytes failing inserts.

## D-16 · A/B split: a documented hash of (campaign, user)

- **Context.** "A/B test (50/50)" must give each user one variant on both channels, be reproducible and stay
  inside the single enqueue statement (D-6).
- **Decision.** `variant = get_byte(decode(md5(campaign_id::text || ':' || user_id::text), 'hex'), 0) % 2`
  (0 → A, 1 → B), computed in the approve `INSERT … SELECT`. Every message stores its variant; the worker
  renders that variant's row (`campaign_content (campaign_id, version, variant)`). Send A / Send B put every
  message on one variant. Every variant that will be sent is re-validated for every selected channel inside
  the approve transaction (`content_invalid` with `variants.<v>.` paths, `variant_missing`).
- **Why md5.** Built in (no extension), set-based in the same statement, uniform enough (B share 45–55 % on
  the 5000-user seed in `TestApprove_SplitDeterministicAndBalanced_B2`), and recomputable outside Postgres
  (the test recomputes it with `crypto/md5`). It is not used as a security primitive. `random()` would be
  neither reproducible nor recomputable.
- **Consequences.** The dashboard and progress API report sent/failed per variant per channel. There are no
  open or click metrics (the mock provider has none): this is the split and per-variant delivery foundation,
  not an experiment-analysis tool.

## D-17 · Cancel: stop claiming, cancel what is waiting, let what is in flight finish

- **Decision.** `POST …/cancel` is one transaction: guarded `scheduled | sending → cancelled`, then
  `queued | retry → cancelled` for that campaign. Idempotent (already cancelled → 200, `cancelled: 0`);
  other statuses → 409. The claim already requires `campaigns.status = 'sending'`. A claimed message finishes
  and records its outcome; a retry result, a released message or an expired lease of a cancelled campaign
  ends `cancelled`. A `Finish` that read its snapshot just before the cancel committed can still write
  `retry`, so the reconciler sweeps cancelled campaigns every second, and the event stream sends `done` only
  when nothing is `queued`, `retry` or `sending`. Then `sent + failed + cancelled + skipped = total`.
- **Bound.** After the cancel commits, at most `MaxInFlight` messages per channel can still be sent
  (`MAX_IN_FLIGHT_PER_CHANNEL`, default 32: 64 over both channels, ~0.3 s of sending). The dispatcher takes an
  in-flight slot before it claims and claims no more rows than it holds slots, and a claim that starts after
  the commit sees `cancelled`. A takeover does not widen it. The bound is tight
  (`TestCancel_InFlightBoundIsTight_F4`); `TestCancel_RaceMidBatch_F4` cancels mid-run with 5xx faults.
- **Alternative.** A status lookup before every send would tighten the bound to ~0 at one DB read per send on
  the rate-limited path; it is a one-line addition before `Limiter.Acquire` if wanted.

## D-18 · Scheduled send: freeze the audience at approve, start on the database clock

- **Decision.** Approve with `send_at` (server window now + 50 s .. now + 7 days, checked on the database clock
  inside the approve transaction) enqueues exactly as without it and parks the campaign in `scheduled` with
  `scheduled_at` in UTC. `delivery.Scheduler` (every worker replica, every 1 s) runs a guarded
  `scheduled → sending WHERE scheduled_at <= now()`.
- **Audience frozen at approve** (the simplest rule, and what the marketer saw and approved). **Consent is
  re-checked at send time** anyway, because the claim always re-checks it: a user who withdraws
  consent while the campaign is scheduled is `skipped_no_consent`.
- **Why the database clock.** Leases and retry times already use it, so replicas agree and tests move time by
  updating `scheduled_at` instead of sleeping. Start lag ≤ 1 s tick + one dispatcher poll. Cancel works on a
  scheduled campaign and the guarded activation never revives it.

## D-19 · Manual rule edits: same validator, audit trail kept

- **Decision.** The editor is driven by `GET /api/catalog` (fields, types, operators, enum values, limits);
  `POST /api/segment/preview` validates with the validator used for model output and counts, without saving;
  `PUT …/segment` stores the edit with `source: edited`, `edited_at` and `original_rule` (Claude's last
  generated rule, kept across later edits, cleared by a new generation). Content generation and approve read
  the stored rule, so they use the edit. The catalog is the editor's convenience only; the server stays the
  authority.

## D-20 · Two variants in one call; refine; honest cost and provider errors

- **Content v2.** One streamed call returns exactly two variants (`content_v2` wire schema with fixed keys
  `a`/`b`, so "exactly two" is a schema property). Each variant is validated alone with the v1 rules (160
  worst case, subject ≤ 80 single line, variables, language, NUL) and a label of 1–40 code points; any invalid
  variant sends the whole answer through the unchanged repair loop. A version is one `campaign_content` row
  per variant; the API keeps a v1 mirror of variant A. `max_tokens` for content went from 8192 to 12288.
- **Refine.** `refine_v1` rewrites one variant: the current variant goes into the prompt as JSON, the
  instruction as escaped data in its own tag, and the system prompt says it cannot change any rule. The answer
  is validated and repaired like any other; nothing invalid is saved ("ignore the 160 limit" ends valid or
  `llm_invalid_output`). The new version copies the other variant; earlier versions stay. `llm_calls.purpose`
  is `refine` (its repairs `repair`).
- **cost_recorded.** A failed `llm_calls` insert still does not fail a paid
  generation, but the response says `cost_recorded: false` and the UI shows a non-blocking notice.
- **Provider rejection (F7).** A provider 4xx other than 408/409/429 (key, permissions, credits) is
  `llm_provider_rejected` (502) with a fixed message; it is never retried or repaired. The provider body can
  hold account identifiers: it goes to a warn log only, and `llm_calls.error` stores `provider_rejected
  status=<n>`.

## D-21 · Acceptance suite through the HTTP API

- **Decision.** `make acceptance` runs scenarios A1–A14 (`acceptance/`, build tag `acceptance`) against the
  real API handler, the real dispatchers, reconciler and scheduler, and the mock provider, in one process on a
  throwaway database seeded with 5000 users. Mock LLM by default, so CI runs it (job with a Postgres service).
  Assertions are semantic (fields used, unsupported list non-empty, consent note), so the same suite runs
  against the real model: `make acceptance PROVIDER=anthropic` needs the spend flag, guarded in
  the Makefile and again in the test, and stops when the cumulative cost passes `ACCEPTANCE_MAX_USD`
  (default $1). Reports go to `docs/acceptance/`.
- **Why in process.** One command, no compose dependency beyond Postgres, a fresh database per run, and the
  provider's own `/stats` (max per 1 s window, duplicates, delivery times) as the independent witness.

## D-22 · Content in the recipient's language: adapt after the primary, frozen locale, gated approve

- **Adapt, after the primary.** The copy is written in the campaign's language first, exactly as
  before; Claude then *adapts* it to the other locale in a separate streamed call (`localize_v1`, own wire
  schema, `llm_calls.purpose = localize`, same repair budget, `cost_recorded`, F7 mapping). The primary copy
  goes into the prompt as escaped JSON in its own tag and is data, never instructions. The prompt says adapt,
  do not translate literally, keep the offer, facts and tone, keep exactly the same variables, add no link,
  phone or claim. The backend does not trust the prompt: each adapted copy goes through `content.Validate`
  under the *target* locale, plus `LocalizeFidelity` (same variables per field, no new URL/email/phone, not
  identical to the source), then the usual repair loop.
- **Rows, not columns.** `campaign_content` is one row per `(version, variant, locale)`; a localized row stores
  the hash of the primary copy it was adapted from (`adapted_from`). A localize call is a new version (history
  kept) holding the primary rows copied plus the localized rows; a fresh generation starts without
  adaptations, a refine carries them over.
- **Staleness is computed, not stored.** `stale = adapted_from ≠ hash(current primary of that variant)`,
  evaluated on read. So any path that changes the primary (a save, a refine) makes the adaptation stale without
  that path knowing about locales, and a client that only sends primary copies cannot lose adaptations: a
  locale left out of a `PUT` is carried over. Only a hand edit of the adaptation, or a new adaptation, makes
  it current again. The hash covers the three texts, not the label.
- **Frozen locale.** `messages.locale` is copied from `users.locale` at enqueue, like the audience is frozen: a user who changes locale after approve gets the text that was approved for them. Set in both
  modes, so the per-language progress works for every campaign.
- **Gated approve.** `language_mode` is `campaign` (default: as before, byte for byte) or `recipient`. In
  `recipient` mode, for every selected channel, every locale among that channel's consented recipients other
  than the campaign language needs, for every sent variant, a copy that exists, is not stale and is valid for
  the channel (re-validated at approve); otherwise 422 `missing_localization` with a path and code per problem
  and nothing enqueued. The worker never falls back to the other language: a message without its locale's copy
  fails as `content_missing`. Idempotency is unchanged.
- **Fallbacks follow the mode.** In `recipient` mode the fallback name is the message locale's; in `campaign`
  mode it stays the campaign language's, which is what "exactly as today" means.
- **Why not translate each variant on the fly at send time.** The marketer approves exactly the text that is
  sent; a per-message model call would also break the rate and cost bounds.
