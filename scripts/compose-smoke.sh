#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

readonly API=http://127.0.0.1:3000
readonly PROMETHEUS=http://127.0.0.1:9090
readonly JAEGER=http://127.0.0.1:16686
readonly CURL_LIMIT_SECONDS=5
readonly PROJECT=booking-scheduler-smoke
readonly SEEDED_STAFF_ID=80000000-0000-4000-8000-000000000001
readonly UNKNOWN_STAFF_ID=80000000-0000-4000-8000-0000000000ff
readonly APP_DATABASE_URL=postgresql://app:app@127.0.0.1:5432/app
readonly SMOKE_GROUP_ID=10000000-0000-4000-8000-0000000000ff
readonly INSUFFICIENT_PRIVILEGE=42501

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

psql_in_db() {
  compose exec -T db psql --no-psqlrc --quiet --tuples-only --no-align \
    --set=ON_ERROR_STOP=1 --set=VERBOSITY=verbose "$@" 2>&1
}

as_app() {
  psql_in_db "$APP_DATABASE_URL" "$@"
}

as_owner() {
  psql_in_db --username=owner --dbname=app "$@"
}

expect_refused_as_app() {
  local action=$1 statement=$2 output
  if output=$(as_app --command="$statement"); then
    fail "the app user was allowed to $action"
  fi
  [[ $output == *"ERROR:  $INSUFFICIENT_PRIVILEGE:"* ]] ||
    fail "the app user's $action failed without $INSUFFICIENT_PRIVILEGE: $output"
  pass "the app user is refused $action: $(head -n 1 <<<"$output")"
}

api_sessions_belong_to_app() {
  curl --silent --output /dev/null "$API/ready" || return 1
  local users
  users=$(as_owner --command="
    select string_agg(distinct usename, ',') from pg_stat_activity
    where backend_type = 'client backend' and datname = 'app' and pid <> pg_backend_pid()") ||
    return 1
  [[ $users == app ]]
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

expect_migration_tables_read_only() {
  local when=$1 table readable
  expect_refused_as_app "insert into kysely_migration $when" \
    "insert into kysely_migration (name, timestamp) values ('smoke_intruder', 'now')"
  expect_refused_as_app "update kysely_migration $when" \
    "update kysely_migration set timestamp = timestamp"
  expect_refused_as_app "insert into kysely_migration_lock $when" \
    "insert into kysely_migration_lock (id, is_locked) values ('smoke_intruder', 0)"
  expect_refused_as_app "update kysely_migration_lock $when" \
    "update kysely_migration_lock set is_locked = 1"
  for table in kysely_migration kysely_migration_lock; do
    expect_refused_as_app "delete from $table $when" "delete from $table"
    expect_refused_as_app "truncate $table $when" "truncate table $table"
    readable=$(as_app --command="select count(*) > 0 from $table") ||
      fail "the app user could not read $table $when: $readable"
    [[ $readable == t ]] || fail "the app user read no rows from $table $when"
    pass "the app user reads $table $when"
  done
}

expect_audit_trail_append_only() {
  local when=$1 written
  written=$(as_app --command="
    with recorded as (
      insert into audit_entry
        (dealer_group_id, actor_staff_id, channel, request_id, entity_type, entity_id, action, changes)
      select dealer_group_id, id, 'staff', 'smoke', 'staff_member', id, 'smoke_checked', '{}'
      from staff_member where id = '$SEEDED_STAFF_ID'
      returning id
    )
    select count(*) from recorded" \
    --command="select count(*) > 0 from audit_entry where action = 'smoke_checked'") ||
    fail "the app user could not insert and read an audit entry $when: $written"
  [[ $written == $'1\nt' ]] || fail "the app user's audit entry $when read back $written"
  pass "the app user inserts and reads audit entries $when"
  expect_refused_as_app "update audit_entry $when" "update audit_entry set action = action"
  expect_refused_as_app "update one audit_entry column $when" "update audit_entry set changes = '{}'"
  expect_refused_as_app "delete from audit_entry $when" "delete from audit_entry"
  expect_refused_as_app "truncate audit_entry $when" "truncate table audit_entry"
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

page_headers="$workdir/page-headers"
page=$(curl --silent --show-error --fail --dump-header "$page_headers" "$API/") ||
  fail "$API/ did not answer 200"
grep --quiet --ignore-case '^content-type: text/html' "$page_headers" ||
  fail "$API/ was not served as text/html"
[[ $page == *'<div id="root"></div>'* ]] || fail "$API/ did not carry the web app's root element"
script_path=$(grep --only-matching --max-count=1 '/assets/[^"]*\.js' <<<"$page") ||
  fail "$API/ referenced no script under /assets/"
script_status=$(status_of "$API$script_path")
[[ $script_status == 200 ]] || fail "$API$script_path answered $script_status, expected 200"
pass "$API/ serves the web app page without a staff header and its script $script_path answers 200"

api_env=$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$api_container")
if grep --quiet '^MIGRATION_DATABASE_URL=' <<<"$api_env"; then
  fail "the api container's environment carries MIGRATION_DATABASE_URL"
fi
grep --quiet '^DATABASE_URL=postgres://app:' <<<"$api_env" ||
  fail "the api container's DATABASE_URL does not sign in as the app user"
pass "the api container's environment has DATABASE_URL as the app user and no MIGRATION_DATABASE_URL"

retry_for 10 api_sessions_belong_to_app || fail "the api's database sessions are not all the app user's"
pass "every api database session belongs to the app user"

role=$(as_app --command="select current_user || ' superuser=' || rolsuper from pg_roles where rolname = current_user") ||
  fail "the app user could not sign in: $role"
[[ $role == "app superuser=false" ]] || fail "the app user's role reads $role"
pass "the app user signs in with a password and is not a superuser ($role)"

expect_refused_as_app "create table" "create table smoke_intruder (id int)"
expect_refused_as_app "create temporary table" "create temporary table smoke_intruder (id int)"
expect_refused_as_app "alter table" "alter table dealer_group add column smoke_intruder int"
expect_refused_as_app "delete" "delete from dealer_group"
expect_refused_as_app "truncate" "truncate table dealer_group"
expect_audit_trail_append_only "after the first migrate"
expect_migration_tables_read_only "after the first migrate"

written=$(as_app \
  --command="insert into dealer_group (id, name, region) values ('$SMOKE_GROUP_ID', 'Smoke check', 'uk')" \
  --command="select name from dealer_group where id = '$SMOKE_GROUP_ID'") ||
  fail "the app user could not insert and read back a row: $written"
[[ $written == "Smoke check" ]] || fail "the app user read back $written, expected Smoke check"
pass "the app user inserted a dealer group and read it back ($written)"

compose run --rm --no-deps migrate >/dev/null || fail "a second migrate and seed run failed"
pass "a second migrate and seed run on the seeded database exited 0"
retry_for 10 ready_is_ok || fail "$API/ready did not stay 200 after the second run"
expect_audit_trail_append_only "after the second migrate"
expect_migration_tables_read_only "after the second migrate"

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
