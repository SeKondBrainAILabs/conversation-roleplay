#!/usr/bin/env bash
# Local only: runs an owned PG fixture and an in-process UCG test app. No secrets from the shell.
set -euo pipefail
umask 077
core=$(cd "${1:?Path to detached Core SDDMiniHands checkout with locked dependencies installed}" && pwd)
python="$core/.venv/bin/python"
test -x "$python"
repo=$(cd -- "$(dirname -- "$0")/../.." && pwd)
dir=$(mktemp -d "${TMPDIR:-/tmp}/ucg-roleplay-smoke.XXXXXXXX")
owner=$(basename "$dir")
printf 'QA evidence directory: %s\n' "$dir"
image="${ROLEPLAY_QA_POSTGRES_IMAGE:-postgres:15.17}"
image_id=$(docker image inspect --format '{{.Id}}' "$image")
cid= pid=
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  if [[ -n "$cid" ]]; then
    actual=$(docker inspect --format '{{index .Config.Labels "roleplay-ucg-fixture"}} {{.Image}}' "$cid" 2>/dev/null || true)
    if [[ "$actual" == "$owner $image_id" ]]; then
      docker stop --time 5 "$cid" >/dev/null || { echo 'Owned Postgres cleanup failed' >&2; return 1; }
    else
      echo 'Owned Postgres identity unresolved; no cleanup attempted' >&2; return 1
    fi
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
pw=$(openssl rand -hex 24)
printf '%s\n' "$image_id" >"$dir/postgres-image"
printf '%s\n' "$owner" >"$dir/postgres-intent"
cid=$(docker run --pull=never --rm -d --name "$owner" --label "roleplay-ucg-fixture=$owner" \
  -e POSTGRES_USER=ucg_qa -e POSTGRES_DB=ucg_qa_fixture -e POSTGRES_PASSWORD="$pw" \
  -p 127.0.0.1::5432 "$image_id")
[[ "$cid" =~ ^[0-9a-f]{64}$ ]]
printf '%s\n' "$cid" >"$dir/postgres-id"
port=$(docker port "$cid" 5432/tcp | sed -n 's/^127\.0\.0\.1://p')
[[ "$port" =~ ^[0-9]+$ ]]
ready=0
for i in {1..60}; do
  if docker exec "$cid" pg_isready -h 127.0.0.1 -U ucg_qa -d ucg_qa_fixture >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
[[ "$ready" == 1 ]]
"$python" - "$dir" "$port" "$pw" <<'PY'
import json, secrets, sys, uuid
from pathlib import Path

root, port, password = sys.argv[1:]
actors = [
    {"id": str(uuid.uuid4()), "world": world, "address": f"+1202555010{i}", "token": secrets.token_urlsafe(40)}
    for i, world in enumerate(("lessons", "lessons", "foreign"), 1)
]
Path(root, "fixture.json").write_text(json.dumps({
    "database_url": f"postgresql+asyncpg://ucg_qa:{password}@127.0.0.1:{port}/ucg_qa_fixture",
    "actors": actors, "listen_port": 0,
}))
PY
unset pw
cd "$repo"
"$python" -B -E -s qa/ucg/runtime.py --core "$core" --fixture "$dir/fixture.json" --migrate-empty >"$dir/migration.log" 2>&1
"$python" -B -E -s qa/ucg/runtime.py --core "$core" --fixture "$dir/fixture.json" \
  --profile "$repo/qa/ucg/lesson_profile.py" >"$dir/server.log" 2>&1 &
pid=$!
for i in {1..45}; do
  [[ -s "$dir/origin" ]] && break
  kill -0 "$pid"
  sleep 1
done
[[ -s "$dir/origin" ]]
node qa/ucg/smoke.mjs "$dir" | tee "$dir/smoke.jsonl"
