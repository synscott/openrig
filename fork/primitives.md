# Primitives catalog

The building blocks of OpenRig and of the fork's own tooling: what each one is, where its code lives, which map to
read, and which fork decisions (adrs) constrain changing it. Read this before adding or changing a building block, and
reuse what exists.

Derived from `ARCHITECTURE.md` and `docs/as-built/` at fork commit `84bc8403d`. Like them, it is a map: where it
disagrees with the code, the code is right; fix the entry in the same pull request. Every entry is upstream's code
unless it says "fork", so 0001 ("a new file over an upstream edit") applies to all of them.

## OpenRig (upstream)

| Primitive | What it is | Code | Read first | adrs |
|---|---|---|---|---|
| Daemon routes | One Hono router per area; thin handlers over domain services | `packages/daemon/src/routes/`, mounted in `server.ts` | `ARCHITECTURE.md` "A daemon route"; `docs/as-built/architecture/daemon-core.md` | 0001 |
| Domain services | Repositories, orchestrators and the event bus the routes call | `packages/daemon/src/domain/` | `docs/as-built/architecture/architecture-rules-and-event-system.md` | 0001 |
| Migrations | Numbered SQL steps; every install applies new ones on its next start, against real data | `packages/daemon/src/db/migrations/` | `ARCHITECTURE.md` "A database migration"; `docs/as-built/arteries.md` | 0001; fork/runbooks/rollback.md (a migration is what makes a rollback hard) |
| Queue rows | Durable routed work between seats and people; friction and cleanup cards are rows too | `packages/daemon/src/domain/queue-repository.ts`, `rig queue` | `docs/as-built/architecture/coordination-primitive.md` | 0001, 0004 |
| Runtime adapters | Launch, project skills into and check readiness of Claude Code, Codex, Pi, OMP, terminal and stub seats | `packages/daemon/src/adapters/*-adapter.ts` | `ARCHITECTURE.md` "A runtime adapter"; `docs/as-built/architecture/adapters-and-runtimes.md` | 0001 |
| Message delivery and transcripts | `rig send`, capture, the terminal as the wire | `packages/daemon/src/domain/session-transport.ts` | `docs/as-built/architecture/transport-and-transcripts.md`; `arteries.md` | 0001 |
| Snapshot and restore | Bringing seats back after a stop, compaction or crash | `packages/daemon/src/domain/restore-*.ts`, `rig restore-check` | `docs/as-built/architecture/lifecycle-snapshot-restore.md` | 0001 |
| Rig and agent specs | Declared topology and seat startup | `packages/daemon/src/domain/rigspec-*.ts`, `packages/daemon/specs/` | `docs/as-built/architecture/agent-spec-and-startup.md`; `docs/reference/` | 0001 |
| Workspace, missions and slices | Project intent and durable work structure | `packages/daemon/src/domain/workspace/` | `docs/as-built/architecture/workspace-primitive.md` | 0001 |
| Workflows | Multi-step work as queue packets with exits | `packages/daemon/src/builtins/workflow-specs/`, `rig workflow` | `docs/as-built/architecture/workflow-runtime.md` | 0001 |
| Mission Control | Operator actions, approvals and asks | `packages/daemon/src/domain/mission-control/` | `docs/as-built/architecture/mission-control.md` | 0001, 0003 |
| Shipped skills | Skills that ship with OpenRig, in three mirrored copies | `packages/daemon/specs/agents/shared/skills/`, `packages/daemon/assets/plugins/openrig-core/skills/`, `skills/_canonical/` | `ARCHITECTURE.md` "A shipped skill" (edit the home, run `npm run mirror-skills`) | 0001 |
| Context packs | Reference and onboarding text delivered to seats | `packages/daemon/context-packs-src/` | `ARCHITECTURE.md` "A context pack"; `docs/as-built/architecture/plugin-agent-image-context-pack.md` | 0001 |
| CLI commands | The `rig` command and the MCP server | `packages/cli/src/commands/`, registered in `packages/cli/src/index.ts` | `ARCHITECTURE.md` "A CLI command"; `docs/as-built/cli-reference.md` | 0001 |
| TUI | The terminal UI and its control socket | `packages/tui/src/` | `docs/as-built/architecture/content-surfaces.md` | 0001 |
| Web UI | React UI, in maintenance mode: no new features | `packages/ui/` | `docs/as-built/ui.md` | 0001 |
| Packaging | Assembling `@openrig/cli` from every package | `scripts/build-package.sh`, `scripts/pack-release.mjs` | `docs/as-built/architecture/packaging-bootstrap-bundles.md` | 0001 (no publish) |
| Stub scenarios | Real CLI, daemon, tmux and SQLite with scripted agents: the fork's stand-in for previews | `packages/test-system/scenarios/` | `ARCHITECTURE.md` "A scenario"; `docs/as-built/test-layers.md` | 0003 |
| Gate lane | Typecheck plus the full suite, one per machine, verdict bound to a commit | `scripts/gate-lane*.mjs`, `npm run gate` (via `scripts/gate-clean-env.sh`) | `AGENTS.md` "Verify"; known red tests in `fork/gate-known-failures.json` | 0002 |

## The fork's own

| Primitive | What it is | Code | Read first | adrs |
|---|---|---|---|---|
| Ship loop (fork) | Risk tier, gate, seat review, ship-pr tick, hand-off to operator-agent@kernel | `.agents/skills/ship-pr/`, `.github/ship-pr.json`, `scripts/ship-pr-state.mjs` | the `ship-pr` skill | 0001, 0002, 0003, 0005, 0006 |
| Publish check (fork) | Stops a `gh` post or a push that holds the Windows user name or a real Windows profile path | `scripts/publish-check.mjs`, `.githooks/pre-push` | the `ship-pr` skill, step 3 | 0001 |
| Running-version check (fork) | Whether the running `rig` contains a commit | `scripts/check-running-version.mjs` | fork/runbooks/rollback.md | 0001 |
| Backup and restore test (fork) | Live-safe backup of `~/.openrig` and a restore into a temporary home | `scripts/backup-openrig.mjs`, `scripts/restore-test.mjs` | fork/runbooks/backup-restore.md | 0001 |
| Friction and cleanup cards (fork) | Queue rows filed after work, triaged P0 to P3 | `.agents/skills/friction-log/` | the `friction-log` skill | 0004 |
| Fork decisions and runbooks (fork) | This folder | `fork/` | fork/decisions/README.md | all |
