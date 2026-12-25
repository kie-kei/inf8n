# inf8n

Personal OS knowledge and memory server (`TypeScript` + `Node 24` + `SQLite` + `QuickJS/WASM` Code Mode).

## Architecture

Follow [ADR 0001](docs/adr/0001-modular-monolith.md) and the [dependency map](docs/modular-monolith.md).
Import other modules only through their named exports in `src/modules/<name>/index.ts`, including types. Keep worker entry points out of re-exports. Avoid cycles between groups.
Run `node --test test/architecture.test.ts` for the fast check (also part of `npm test`). Update the map and its test together when changing permitted dependencies.

## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues for `kie-kei/inf8n` via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-label triage vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at repo root, created lazily). See `docs/agents/domain.md`.
