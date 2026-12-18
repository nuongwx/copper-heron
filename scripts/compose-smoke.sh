#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

readonly API=http://127.0.0.1:3000
readonly PROMETHEUS=http://127.0.0.1:9090
readonly JAEGER=http://127.0.0.1:16686
readonly PROJECT=booking-scheduler-smoke
readonly SEEDED_STAFF_ID=80000000-0000-4000-8000-000000000001
readonly UNKNOWN_STAFF_ID=80000000-0000-4000-8000-0000000000ff

workdir=$(mktemp -d)
readonly workdir
readonly health_headers="$workdir/health-headers"

compose() {
  docker compose --project-name "$PROJECT" "$@"
}

teardown() {
  compose down -v
  rm -rf "$workdir"
}
trap teardown EXIT

fail() {
  echo "FAIL: $*" >&2
  compose ps >&2 || true
  compose logs --tail 40 >&2 || true
  exit 1
}

pass() {
  echo "PASS: $*"
}

retry_for() {
  local seconds=$1
  shift
  local deadline=$((SECONDS + seconds))
  until "$@"; do
    if ((SECONDS >= deadline)); then
      return 1
    fi
    sleep 1
  done
}

status_of() {
  curl --silent --output /dev/null --write-out '%{http_code}' "$@" || true
}

health_is_ok() {
  [[ $(status_of --dump-header "$health_headers" "$API/health") == 200 ]]
}

api_target_is_up() {
  curl --silent --fail "$PROMETHEUS/api/v1/targets" 2>/dev/null |
    node --input-type=module --eval '
      const body = JSON.parse(await new Response(process.stdin).text());
      const up = body.data.activeTargets.some(
        (target) => target.labels.job === "api" && target.health === "up",
      );
      process.exit(up ? 0 : 1);
    '
}

ready_is_ok() {
  [[ $(status_of "$API/ready") == 200 ]]
}

trace_is_stored() {
  [[ $(status_of "$JAEGER/api/v3/traces/$1") == 200 ]]
}

compose up --build --detach

retry_for 60 health_is_ok || fail "$API/health did not answer 200 within 60 s"
pass "$API/health answered 200"

migrate_container=$(compose ps --all --quiet migrate)
api_container=$(compose ps --quiet api)
migrate_exit=$(docker inspect --format '{{.State.ExitCode}}' "$migrate_container")
[[ $migrate_exit == 0 ]] || fail "migrate one-shot exited with $migrate_exit"
migrate_finished=$(docker inspect --format '{{.State.FinishedAt}}' "$migrate_container")
api_started=$(docker inspect --format '{{.State.StartedAt}}' "$api_container")
[[ $migrate_finished < $api_started ]] ||
  fail "migrate finished at $migrate_finished, not before the api started at $api_started"
pass "migrate one-shot exited 0 at $migrate_finished, before the api started at $api_started"

retry_for 30 ready_is_ok || fail "$API/ready did not answer 200 within 30 s"
pass "$API/ready answered 200"

seeded_status=$(status_of --header "x-dev-staff-id: $SEEDED_STAFF_ID" "$API/api/nothing")
[[ $seeded_status == 404 ]] || fail "seeded staff on an unknown api path answered $seeded_status, expected 404"
unknown_status=$(status_of --header "x-dev-staff-id: $UNKNOWN_STAFF_ID" "$API/api/nothing")
[[ $unknown_status == 401 ]] || fail "unknown staff answered $unknown_status, expected 401"
pass "the api finds seeded staff in the database (404 past the gate) and refuses unknown staff (401)"

compose run --rm --no-deps migrate >/dev/null || fail "a second migrate and seed run failed"
pass "a second migrate and seed run on the seeded database exited 0"
retry_for 10 ready_is_ok || fail "$API/ready did not stay 200 after the second run"

metrics_status=$(status_of "$API/metrics")
[[ $metrics_status == 404 ]] || fail "$API/metrics answered $metrics_status, expected 404"
pass "$API/metrics answered 404 on the public port"

retry_for 30 api_target_is_up || fail "Prometheus did not report the api target up within 30 s"
pass "Prometheus reports the api target up"

request_id=$(awk 'tolower($1) == "x-request-id:" { gsub("\r", "", $2); print $2 }' "$health_headers")
[[ -n $request_id ]] || fail "/health response carried no x-request-id"
retry_for 15 trace_is_stored "$request_id" ||
  fail "Jaeger did not return trace $request_id within 15 s"
pass "Jaeger returned trace $request_id for the /health x-request-id"

echo "compose smoke passed"
