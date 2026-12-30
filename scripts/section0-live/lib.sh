#!/usr/bin/env bash
# Shared helpers for the disposable Section 0 live test. This file is sourced;
# it deliberately does not start a test or touch AWS on its own.
set -Eeuo pipefail

export AWS_PAGER=""
export AWS_DEFAULT_OUTPUT="json"

log() {
  printf '[%s] %s\n' "$(date -u '+%H:%M:%S')" "$*" >&2
}

warn() {
  printf '[%s] WARNING: %s\n' "$(date -u '+%H:%M:%S')" "$*" >&2
}

die() {
  printf '[%s] ERROR: %s\n' "$(date -u '+%H:%M:%S')" "$*" >&2
  exit 1
}

have() {
  command -v "$1" >/dev/null 2>&1
}

aws_cli() {
  aws --profile "${AWS_PROFILE}" --region "${AWS_REGION}" --no-cli-pager "$@"
}

require_commands() {
  local command_name
  for command_name in "$@"; do
    have "$command_name" || die "Required command not found: $command_name"
  done
}

select_node26() {
  if [[ -n "${NODE26_BIN:-}" ]]; then
    export PATH="${NODE26_BIN}:$PATH"
  elif [[ -d "$HOME/.nvm/versions/node" ]]; then
    local candidate
    candidate=$(find "$HOME/.nvm/versions/node" -maxdepth 3 -type f -path '*/v26.*/bin/node' \
      | sort -V | tail -n 1)
    if [[ -n "$candidate" ]]; then
      export PATH="$(dirname "$candidate"):$PATH"
    fi
  fi
  have node || die "Node.js is required"
  local version
  version=$(node --version)
  [[ "$version" == v26.* ]] || die "Node.js 26 is required, found $version (set NODE26_BIN to its bin directory)"
  log "Using Node.js $version"
}

state_variables() {
  cat <<'EOF'
RUN_ID
AWS_PROFILE
AWS_REGION
ACCOUNT_ID
REPO_ROOT
CDK_DIR
ARTIFACT_DIR
STATE_FILE
RESULTS_FILE
OIDC_ISSUER
OIDC_CLIENT_ID
OIDC_SECRET_NAME
OIDC_SECRET_ARN
BOOTSTRAP_CREATED
BOOTSTRAP_BUCKET
BOOTSTRAP_REPOSITORY
BOOTSTRAP_KEY_ARN
TEST_VPC_ID
TEST_SUBNET_ID
TEST_IGW_ID
TEST_ROUTE_TABLE_ID
TEST_SG_ID
TEST_INSTANCE_ID
TEST_EIP_ALLOCATION_ID
TEST_KEY_NAME
TEST_KEY_FILE
TEST_RUNNER_ROLE_NAME
TEST_RUNNER_PROFILE_NAME
TEST_RUNNER_SG_ID
GATEWAY_RUNNER_ID
CONSOLE_RUNNER_ID
BUILD_RUNNER_ID
GATEWAY_ENDPOINT
CONSOLE_ENDPOINT
GATEWAY_SERVICE_ARN
VPN_CONNECTION_ID
CUSTOMER_GATEWAY_IP
ON_PREM_CIDR
CUSTOMER_ASN
REBUILD_MARKER
EOF
}

save_state() {
  [[ -n "${STATE_FILE:-}" ]] || return 0
  mkdir -p "$(dirname "$STATE_FILE")"
  local variable
  : > "${STATE_FILE}.tmp"
  while IFS= read -r variable; do
    printf '%s=%q\n' "$variable" "${!variable-}" >> "${STATE_FILE}.tmp"
  done < <(state_variables)
  mv "${STATE_FILE}.tmp" "$STATE_FILE"
  chmod 600 "$STATE_FILE"
}

load_state() {
  local file="$1"
  [[ -f "$file" ]] || die "State file not found: $file"
  # State files contain only resource IDs, ARNs, paths, and non-secret config.
  # shellcheck disable=SC1090
  source "$file"
}

record_result() {
  local status="$1"
  local name="$2"
  local detail="${3:-}"
  mkdir -p "$(dirname "${RESULTS_FILE}")"
  printf '%s\t%s\t%s\n' "$status" "$name" "$detail" >> "$RESULTS_FILE"
  case "$status" in
    PASS) log "PASS: $name" ;;
    SKIP) log "SKIP: $name${detail:+ ($detail)}" ;;
    *) log "$status: $name${detail:+ ($detail)}" ;;
  esac
}

skip_test() {
  record_result SKIP "$1" "${2:-}"
}

run_test() {
  local name="$1"
  local function_name="$2"
  local status=0
  log "RUN: $name"
  # Run in a subshell with its own errexit. Calling the function directly in
  # a conditional would make Bash ignore -e inside it and could turn an
  # early assertion failure into a false PASS.
  set +e
  ( set -e; "$function_name" )
  status=$?
  set -e
  if [[ "$status" -eq 0 ]]; then
    record_result PASS "$name"
  else
    record_result FAIL "$name"
  fi
}

assert_eq() {
  local expected="$1"
  local actual="$2"
  local label="${3:-value}"
  if [[ "$actual" != "$expected" ]]; then
    printf 'Expected %s=%q, got %q\n' "$label" "$expected" "$actual" >&2
    return 1
  fi
}

assert_not_empty() {
  local actual="$1"
  local label="${2:-value}"
  if [[ -z "$actual" || "$actual" == "None" || "$actual" == "null" ]]; then
    printf 'Expected %s to be non-empty, got %q\n' "$label" "$actual" >&2
    return 1
  fi
}

assert_contains() {
  local haystack="$1"
  local needle="$2"
  local label="${3:-value}"
  if [[ "$haystack" != *"$needle"* ]]; then
    printf 'Expected %s to contain %q, got %q\n' "$label" "$needle" "$haystack" >&2
    return 1
  fi
}

assert_not_contains() {
  local haystack="$1"
  local needle="$2"
  local label="${3:-value}"
  if [[ "$haystack" == *"$needle"* ]]; then
    printf 'Expected %s not to contain %q\n' "$label" "$needle" >&2
    return 1
  fi
}

assert_match() {
  local pattern="$1"
  local actual="$2"
  local label="${3:-value}"
  if [[ ! "$actual" =~ $pattern ]]; then
    printf 'Expected %s to match %q, got %q\n' "$label" "$pattern" "$actual" >&2
    return 1
  fi
}

# retry <attempts> <delay-seconds> <command...>: rerun a command that can
# fail on eventual consistency (fresh IAM policies or instance profiles,
# security-group ENI release, SSM registration). Returns the last status.
retry() {
  local attempts="$1"
  local delay="$2"
  shift 2
  local attempt=1 status=0
  while true; do
    if "$@"; then
      return 0
    else
      status=$?
    fi
    if (( attempt >= attempts )); then
      return "$status"
    fi
    sleep "$delay"
    attempt=$((attempt + 1))
  done
}

# Every ClaudeGateway* stack that still exists in any state, including
# *_IN_PROGRESS, *_FAILED and REVIEW_IN_PROGRESS. Only DELETE_COMPLETE
# stacks are gone. Prints "name status" lines.
app_stacks_present() {
  aws_cli cloudformation list-stacks \
    --query "StackSummaries[?starts_with(StackName,'ClaudeGateway') && StackStatus!='DELETE_COMPLETE'].[StackName,StackStatus]" \
    --output text
}

# Wait until no ClaudeGateway* stack is in an *_IN_PROGRESS state, for
# example after an interrupted deploy, so teardown does not race it.
wait_for_app_stacks_settled() {
  local timeout_seconds="${1:-3600}"
  local elapsed=0 busy
  while (( elapsed < timeout_seconds )); do
    busy=$(app_stacks_present | awk '$2 ~ /_IN_PROGRESS$/ {print $1}')
    [[ -z "$busy" ]] && return 0
    log "Waiting for in-progress stacks to settle: $(tr '\n' ' ' <<< "$busy")"
    sleep 30
    elapsed=$((elapsed + 30))
  done
  printf 'Stacks still in progress after %ss\n' "$timeout_seconds" >&2
  return 1
}

# The URL fixers start a second rolling deployment right after each
# Express service is created or updated, and CloudFormation does not wait
# for it. Wait for ECS to report the service stable before testing it.
wait_for_service_stable() {
  local service_arn="$1"
  local cluster attempt
  cluster=$(aws_cli ecs describe-services --services "$service_arn" \
    --query 'services[0].clusterArn' --output text)
  for attempt in 1 2 3; do
    # The waiter polls every 15 seconds for up to 10 minutes.
    if aws_cli ecs wait services-stable --cluster "$cluster" --services "$service_arn"; then
      return 0
    fi
    log "Service ${service_arn##*/} not stable yet (attempt $attempt)"
  done
  printf 'Service %s did not become stable\n' "$service_arn" >&2
  return 1
}

wait_for_ssm() {
  local instance_id="$1"
  local timeout_seconds="${2:-300}"
  local elapsed=0
  while (( elapsed < timeout_seconds )); do
    local status
    status=$(aws_cli ssm describe-instance-information \
      --filters "Key=InstanceIds,Values=$instance_id" \
      --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null || true)
    if [[ "$status" == "Online" ]]; then
      return 0
    fi
    sleep 10
    elapsed=$((elapsed + 10))
  done
  printf 'Instance %s did not register with SSM within %ss\n' "$instance_id" "$timeout_seconds" >&2
  return 1
}

# Run a shell script through SSM. Standard output is returned on stdout;
# diagnostics go to stderr. The script must not contain secrets that cannot
# appear in SSM command history. VPN PSKs are handled separately.
#
# AWS-RunShellScript runs its commands with `sh`, which is dash on the
# Ubuntu customer gateway: `set -o pipefail` and `[[ ]]` fail there. The
# script is therefore shipped base64-encoded and run with bash by a
# POSIX-only wrapper, which also avoids every quoting problem.
ssm_run() {
  local instance_id="$1"
  local script="$2"
  local timeout_seconds="${3:-300}"
  local parameters command_id status elapsed=0 invocation output errors encoded wrapper

  encoded=$(printf '%s\n' "$script" | base64 | tr -d '\n')
  wrapper="f=/tmp/section0-ssm-\$\$.sh; printf '%s' '${encoded}' | base64 -d > \"\$f\" && bash \"\$f\"; rc=\$?; rm -f \"\$f\"; exit \$rc"
  parameters=$(jq -n --arg script "$wrapper" --arg timeout "$timeout_seconds" \
    '{commands: [$script], executionTimeout: [$timeout]}')
  # --timeout-seconds is the delivery timeout (how long SSM waits for the
  # agent to start the command); executionTimeout bounds the run itself.
  command_id=$(retry 6 10 aws_cli ssm send-command \
    --instance-ids "$instance_id" \
    --document-name AWS-RunShellScript \
    --timeout-seconds 120 \
    --parameters "$parameters" \
    --query 'Command.CommandId' --output text)

  while (( elapsed < timeout_seconds + 30 )); do
    invocation=$(aws_cli ssm get-command-invocation \
      --command-id "$command_id" --instance-id "$instance_id" 2>/dev/null || true)
    status=$(jq -r '.Status // empty' <<< "$invocation")
    case "$status" in
      Success)
        jq -r '.StandardOutputContent // ""' <<< "$invocation"
        return 0
        ;;
      Failed|Cancelled|TimedOut)
        output=$(jq -r '.StandardOutputContent // ""' <<< "$invocation")
        errors=$(jq -r '.StandardErrorContent // ""' <<< "$invocation")
        printf 'SSM command %s on %s ended %s\n%s\n%s\n' \
          "$command_id" "$instance_id" "$status" "$output" "$errors" >&2
        return 1
        ;;
    esac
    sleep 5
    elapsed=$((elapsed + 5))
  done
  printf 'SSM command %s on %s timed out\n' "$command_id" "$instance_id" >&2
  return 1
}

wait_for_stack_status() {
  local stack_name="$1"
  local desired="$2"
  local timeout_seconds="${3:-1800}"
  local elapsed=0 status
  while (( elapsed < timeout_seconds )); do
    status=$(aws_cli cloudformation describe-stacks --stack-name "$stack_name" \
      --query 'Stacks[0].StackStatus' --output text 2>/dev/null || true)
    if [[ "$status" == "$desired" ]]; then
      return 0
    fi
    if [[ "$status" == *ROLLBACK* || "$status" == *FAILED* ]]; then
      printf 'Stack %s entered %s\n' "$stack_name" "$status" >&2
      return 1
    fi
    sleep 20
    elapsed=$((elapsed + 20))
  done
  printf 'Stack %s did not reach %s within %ss\n' "$stack_name" "$desired" "$timeout_seconds" >&2
  return 1
}

# Returns success when the supplied IPv4 address belongs to the CIDR.
ip_in_cidr() {
  python3 - "$1" "$2" <<'PY'
import ipaddress
import sys
raise SystemExit(0 if ipaddress.ip_address(sys.argv[1]) in ipaddress.ip_network(sys.argv[2], strict=False) else 1)
PY
}

# Extract the value of one CloudFormation output.
stack_output() {
  local stack_name="$1"
  local output_key="$2"
  aws_cli cloudformation describe-stacks --stack-name "$stack_name" \
    --query "Stacks[0].Outputs[?OutputKey=='$output_key'].OutputValue | [0]" \
    --output text
}
