# corpus-service

Deterministic JSONL corpus-building service. Zero runtime dependencies (plain Node `http` + `crypto`).

## Endpoint

`POST /build-corpus` — accepts and returns `application/json`. See the spec this was built against for full request/response shape and processing rules.

`GET /healthz` — returns `{"status":"ok"}`, used for platform health checks.

## Run locally

```
npm start
```

Listens on `PORT` env var, defaulting to `3000`.

## Test

```
npm test
```

Runs `test.js`, a self-contained assertion suite covering timestamp parsing/normalization, canonicalization, CRC32C, dedup, policy/window checks, bucket assignment, contamination filtering, and digest determinism.
