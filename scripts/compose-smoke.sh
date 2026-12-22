#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

readonly API=http://127.0.0.1:3000
readonly PROMETHEUS=http://127.0.0.1:9090
readonly JAEGER=http://127.0.0.1:16686
readonly CURL_LIMIT_SECONDS=5
readonly PROJECT=booking-scheduler-smoke

workdir=$(mktemp -d)
readonly workdir
readonly health_headers="$workdir/health-headers"

compose() {
  docker compose --project-name "$PROJECT" "$@" &
  wait "$!"
}

curl() {
  command curl --max-time "$CURL_LIMIT_SECONDS" "$@"
}

stop_background_jobs() {
  local pid
  for pid in $(jobs -p); do
    kill "$pid" 2>/dev/null || true
  done
}

show_containers() {
  compose ps --all >&2 || true
  compose logs --timestamps --tail 200 >&2 || true
}

teardown() {
  local status=$?
  trap '' INT TERM
  ((status == 0)) || show_containers
  stop_background_jobs
  compose down -v
  rm -rf "$workdir"
}
trap teardown EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

fail() {
  echo "FAIL: $*" >&2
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

trace_is_stored() {
  [[ $(status_of "$JAEGER/api/v3/traces/$1") == 200 ]]
}

compose up --build --detach

retry_for 60 health_is_ok || fail "$API/health did not answer 200 within 60 s"
pass "$API/health answered 200"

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
