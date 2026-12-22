# SSH runtime verification

Fast regression suite: `npx vitest run packages/server/test/publish/ssh`.
The Python checks run the actual installed runner module without a daemon. The transport tests
use a local SSH server with real Ed25519 key authentication and pinned host-key verification.

The opt-in `docker_smoke.py` and `mysql_smoke.py` fixtures run **inside a disposable Docker-in-Docker
container**, with `/runner.py` copied from `src/publish/ssh/assets/runner.py`. They do not mount or
use the host Docker socket. Never run these scripts directly on a user's deployment server.
They generate unique target namespaces and intentionally inject invalid backup archives only
inside their own fixture namespace.

Reproduction (Docker Desktop or an equivalent local test daemon):

```sh
fixture="oq-ssh-fixture-$(date +%s)"
docker run --privileged --detach --name "$fixture" docker:29-dind
# Wait until this command succeeds before continuing.
docker exec "$fixture" docker info
docker exec "$fixture" apk add --no-cache python3
docker exec "$fixture" ln -s /usr/local/bin/docker /usr/bin/docker
# This exercises the existing-Docker branch, not apt installation on a real Ubuntu VM.
docker exec "$fixture" sh -c 'printf "ID=ubuntu\nVERSION_ID=24.04\nUBUNTU_CODENAME=noble\n" > /etc/os-release'
docker cp packages/server/src/publish/ssh/assets/runner.py "$fixture":/runner.py
docker cp packages/server/test/publish/ssh/docker_smoke.py "$fixture":/smoke.py
docker cp packages/server/test/publish/ssh/mysql_smoke.py "$fixture":/mysql-smoke.py
docker exec "$fixture" python3 /smoke.py
docker exec "$fixture" python3 /mysql-smoke.py
docker rm --force "$fixture"
```

The app fixture publishes port 80 only inside the disposable container; its own HTTP client
checks the live Caddy response and version marker there. No external IP, domain, DNS, account,
certificate authority or production database is used.

Verified on 2026-10-24:

- 30 TypeScript tests plus 19 Python adversarial checks; server TypeScript check passes.
- PostgreSQL/app fixture: 38 successful operations, two app versions, non-root app with a relative
  persistent path, verified backup, exact restore removes post-backup tables, intentionally invalid
  staging restore preserves the active database, read-only role rejects a view that tries to
  mutate data, app-role writes, app migrations on runner-created tables, and schema changes to app-owned tables succeed.
- Proxy verification, code rollback, and bounded compensation with/without a prior release;
  app removal preserves database and persistent files; repeated mutation receipt executes once.
- MySQL fixture: exact InnoDB table snapshot restore removes a post-backup table; an invalid
  staging import preserves the current database. Views/triggers/routines/events are explicitly
  rejected by this restoration strategy before changing the active database.
- Packaged CLI loads with bundled `ssh2` dependencies and `ssh-runner.py`; version smoke passes.

Live DNS propagation, automatic public HTTPS issuance, a fresh Debian/Ubuntu Docker apt install,
and an external SSH host are separate integration environments and were not claimed by this fixture.
