# YatriDSL — Declarative Mobility DSL & Pure Functional Ride-Booking Engine

A NammaDSL-inspired **YAML-to-Code DSL compiler** and **pure functional ride-booking engine** built in strict **TypeScript (FP)** on **Node.js 24 (`node:sqlite` + Redis KV Caching Layer)** with **Beckn / ONDC (`ONDC:TRV10`)** open mobility protocol compatibility.

## Architecture
- `spec/mobility.dsl.yaml` — Declarative specification for mobility enums, SQL entities/indexes, and cached/idempotent endpoints.
- `src/dsl/yamlParser.ts` & `src/dsl/compiler.ts` — Dependency-free DSL compiler generating `src/generated/domain.ts`, `src/generated/schema.sql`, and `src/generated/routes.ts`.
- `src/fp/result.ts` & `src/fp/types.ts` — Algebraic Data Types (`Result<T, E>`, `Option<T>`, exhaustive state & error unions).
- `src/domain/bookingStateMachine.ts` — Pure zero-mutation booking lifecycle state machine (`REQUESTED -> DRIVER_ASSIGNED -> ARRIVING -> IN_PROGRESS -> COMPLETED | CANCELLED`).
- `src/domain/fareEngine.ts` — Pure functional fare engine supporting **OneWay**, **Rentals** (`1h–12h` packages + overages), **Intercity**, utility surge caps, and nearest-best driver matching.
- `src/domain/becknMapper.ts` — Bidirectional Beckn / ONDC `search` / `on_search` mappers.
- `src/infra/kvCache.ts` & `src/infra/repository.ts` — Redis-semantics Read-Aside / Write-Through KV layer fronting SQLite/PostgreSQL with idempotency deduplication.

## Quick Start
```bash
npm run generate   # Compile spec/mobility.dsl.yaml -> src/generated/*
npm test           # Run unit + integration + HTTP lifecycle tests
npm run benchmark  # Benchmark Redis KV read-aside DB load reduction & p99 latency
npm start          # Start HTTP server on :8080
```
