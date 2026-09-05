# AI Trade Bot

_Replace the heading above with the project's name, and this line with one sentence describing what this app does for users._

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 5000)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- Required env: `DATABASE_URL` — Postgres connection string
- Groww data: `MARKET_DATA_PROVIDER=groww` and server-only
  `GROWW_ACCESS_TOKEN`; `GROWW_API_BASE_URL` is an optional test override.
- Demo data is opt-in only with `MARKET_DATA_PROVIDER=demo`.
- Optional model service: `MODEL_SERVICE_URL` and server-only
  `MODEL_SERVICE_TOKEN`; without it, the model is marked `heuristic-demo-v1`.
- Paper controls: `PAPER_INITIAL_BALANCE`, `PAPER_SLIPPAGE_BPS`,
  `PAPER_DAILY_LOSS_LIMIT`, `PAPER_DAILY_PROFIT_CAP`,
  `PAPER_MAX_POSITIONS`, `PAPER_MAX_TRADES`, and `PAPER_RISK_PER_TRADE`.
- Market polling: `NSE_UNIVERSE` (20-25 unique symbols),
  `GROWW_REQUEST_TIMEOUT_MS`, `GROWW_REST_MAX_ATTEMPTS`, and
  `GROWW_POLL_CONCURRENCY`. Streaming is explicitly unavailable.
- `LIVE_EXECUTION_ENABLED` defaults false. No live broker order transport exists.

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

_Populate as you build — short repo map plus pointers to the source-of-truth file for DB schema, API contracts, theme files, etc._

## Architecture decisions

- Groww remains primary market data; unverified streaming protocols are never guessed.
- Database state is authoritative for accounts, runs, sessions, and positions.
- Paper account reset archives and replaces an account, preserving all history.
- Broker execution is hard-blocked; no live order transport is implemented.

## Product

_Describe the high-level user-facing capabilities of this app once they exist._

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

## Gotchas

_Populate as you build — sharp edges, "always run X before Y" rules._

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
