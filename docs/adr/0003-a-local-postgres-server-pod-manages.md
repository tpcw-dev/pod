# 0003. A local Postgres server Pod manages

## Context

Pod keeps its ledger and configuration in Postgres, reached through the connection string the host profile names in `db.url_env`. Until this decision every install needed a database someone else ran, usually a hosted one. A hosted database is a service to depend on: an account, a quota, a network path, and an outage that is not the operator's to fix. One host running one Pod does not need any of that.

## Decision

Pod can run a Postgres server it manages on one host. `pod db start`, `pod db status`, and `pod db stop` drive the platform's Postgres binaries, `initdb`, `pg_ctl`, and `postgres`, from the platform package Pod depends on directly (macOS arm64 and Linux x64). The server's files live under the host profile's `db.dir`, default `<POD_HOME>/db`: the cluster, its log, and a connection file with the port and a generated password, all owner-only. The server binds `127.0.0.1` only and uses `scram-sha-256`.

`pg_ctl start -w` starts the server, so it keeps running after the verb exits. Pod keeps no lock or pid file of its own: Postgres's `postmaster.pid` decides which of two concurrent starts runs the server, and Postgres clears a stale one after a crash.

## Rejected

SQLite. It would be a second SQL dialect beside Postgres, with the ledger's triggers and row locks rewritten for it and a second set of migrations kept in step with the first.

Loading the `embedded-postgres` module in the CLI. Its main module registers a process exit hook that stops its server and forces exit code 0, so a verb could neither leave the server running nor report a failure. Pod calls the platform binaries itself, and the module stays a dev dependency of the test harness.

## Consequences

- ADR 0001 stands. Drizzle, the migrations, and the `postgres` driver are unchanged, and nothing is superseded.
- Other verbs still connect through `db.url_env`. Pointing them at the managed server, and starting it on demand, is a later change.
- The platform packages are optional dependencies. On another platform they are not installed, and `pod db start` refuses `usage`.
- The packages ship no `pg_dump`, `pg_restore`, or `psql`, so backup and restore need their own design.
