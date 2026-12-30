#!/usr/bin/env bash
# Disposable Section 0 live test. Creates a complete deployment in an EU
# region, runs infrastructure checks that do not require an IdP, and always
# tears the deployment down. See README.md for scope and cost assumptions.
set -Eeuo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
CDK_DIR="$REPO_ROOT/cdk"

# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"
# shellcheck source=customer-gateway.sh
source "$SCRIPT_DIR/customer-gateway.sh"
# shellcheck source=test-runners.sh
source "$SCRIPT_DIR/test-runners.sh"
# shellcheck source=tests.sh
source "$SCRIPT_DIR/tests.sh"

RUN_ID="s0-$(date -u '+%Y%m%d-%H%M%S')-$RANDOM"
AWS_PROFILE="sandbox"
AWS_REGION="eu-north-1"
TEARDOWN_REQUIRED=false
OIDC_SECRET_VALUE=""
DEPLOY_PID=""
REPORT_WRITTEN=false
# Upper bound for one `cdk deploy --all`. A normal deploy takes 30-45
# minutes; custom resources and ECS waits can otherwise hang for hours.
DEPLOY_TIMEOUT_SECONDS=$((150 * 60))

usage() {
  cat <<'EOF'
Usage: run.sh [--profile sandbox] [--region eu-north-1] [--run-id ID]

The script creates billable AWS resources and always tears them down. It does
not require a working Okta/Entra tenant and does not run inference or load
tests. Use teardown.sh --state <state-file> if the runner is killed.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile) AWS_PROFILE="$2"; shift 2 ;;
    --region) AWS_REGION="$2"; shift 2 ;;
    --run-id) RUN_ID="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown argument: $1" ;;
  esac
done

export AWS_PROFILE AWS_REGION

ARTIFACT_DIR="$REPO_ROOT/artifacts/section0-live/$RUN_ID"
STATE_FILE="$ARTIFACT_DIR/state.env"
RESULTS_FILE="$ARTIFACT_DIR/results.tsv"
mkdir -p "$ARTIFACT_DIR"
chmod 700 "$ARTIFACT_DIR"
: > "$RESULTS_FILE"

# Initialize state variables before the first save.
while IFS= read -r variable; do
  if [[ ! -v "$variable" ]]; then
    printf -v "$variable" '%s' ''
  fi
done < <(state_variables)

OIDC_ISSUER="https://example.okta.com"
OIDC_CLIENT_ID="placeholder"
ON_PREM_CIDR="10.250.0.0/24"
CUSTOMER_ASN=65000
REBUILD_MARKER=""
save_state
ln -sfn "$STATE_FILE" "$REPO_ROOT/artifacts/section0-live/current.state"

teardown_entrypoint() {
  "$SCRIPT_DIR/teardown.sh" --state "$STATE_FILE"
}

# cdk deploy runs in its own process group (see deploy_all). Stop it and
# let CloudFormation finish whatever it was doing before teardown starts;
# otherwise stacks created after cdk destroy passes them are left behind.
stop_background_deploy() {
  [[ -n "$DEPLOY_PID" ]] || return 0
  if kill -0 "$DEPLOY_PID" 2>/dev/null; then
    warn "Stopping the running cdk deploy (process group $DEPLOY_PID)"
    kill -TERM -- "-$DEPLOY_PID" 2>/dev/null || true
    local waited=0
    while kill -0 "$DEPLOY_PID" 2>/dev/null && (( waited < 60 )); do
      sleep 2
      waited=$((waited + 2))
    done
    kill -KILL -- "-$DEPLOY_PID" 2>/dev/null || true
  fi
  wait "$DEPLOY_PID" 2>/dev/null || true
  DEPLOY_PID=""
  wait_for_app_stacks_settled 3600 || warn "Some stacks are still in progress; teardown will wait again"
}

on_exit() {
  local status=$?
  trap - EXIT
  stop_background_deploy
  if [[ "$TEARDOWN_REQUIRED" == true ]]; then
    warn "Running teardown from exit trap"
    if teardown_entrypoint; then
      record_result PASS "Teardown verification"
    else
      record_result FAIL "Teardown verification"
      status=1
    fi
  fi
  if [[ "$REPORT_WRITTEN" != true ]]; then
    generate_report || true
  fi
  exit "$status"
}
trap on_exit EXIT
# Turn Ctrl-C and SIGTERM into a normal exit, so the EXIT trap always
# stops the deploy, tears down, and writes the report.
trap 'exit 130' INT
trap 'exit 143' TERM

preflight() {
  require_commands aws jq curl ssh-keygen openssl python3 timeout flock setsid base64 comm
  [[ "$AWS_REGION" == eu-* ]] || die "Section 0 requires an EU region, got $AWS_REGION"
  select_node26

  ACCOUNT_ID=$(aws_cli sts get-caller-identity --query Account --output text)
  assert_not_empty "$ACCOUNT_ID" "AWS account ID"
  log "Target account $ACCOUNT_ID in $AWS_REGION using profile $AWS_PROFILE"

  local existing
  # Any state except DELETE_COMPLETE, including a previous run that is
  # still DELETE_IN_PROGRESS.
  existing=$(app_stacks_present)
  [[ -z "$existing" || "$existing" == "None" ]] || die "Existing ClaudeGateway stacks in $AWS_REGION: $existing"

  local prefix
  for prefix in /claude-gateway/ /aws/vendedlogs/claude-gateway/; do
    existing=$(aws_cli logs describe-log-groups --log-group-name-prefix "$prefix" \
      --query 'logGroups[].logGroupName' --output text)
    [[ -z "$existing" || "$existing" == "None" ]] || die "Existing log groups under $prefix: $existing"
  done

  existing=$(aws_cli rds describe-db-clusters \
    --query 'DBClusters[?DatabaseName==`claude_gateway`].DBClusterIdentifier' --output text)
  [[ -z "$existing" || "$existing" == "None" ]] || die "Existing Aurora cluster uses claude_gateway: $existing"

  local profiles
  profiles=$(aws_cli bedrock list-inference-profiles --type-equals SYSTEM_DEFINED \
    --query 'inferenceProfileSummaries[].inferenceProfileId' --output json)
  local required_profile
  for required_profile in \
    eu.anthropic.claude-opus-4-8 \
    eu.anthropic.claude-sonnet-4-6 \
    eu.anthropic.claude-haiku-4-5-20251001-v1:0; do
    jq -e --arg profile "$required_profile" 'index($profile) != null' <<< "$profiles" >/dev/null \
      || die "Required EU inference profile is unavailable in $AWS_REGION: $required_profile"
  done

  log "Running offline CDK checks"
  (cd "$CDK_DIR" && npm ci && npm test -- --runInBand && npx tsc --noEmit)

  local placeholder_arn
  placeholder_arn="arn:aws:secretsmanager:${AWS_REGION}:${ACCOUNT_ID}:secret:section0-placeholder-AbCdEf"
  (cd "$CDK_DIR" && npx cdk synth --quiet \
    -c region="$AWS_REGION" \
    -c oidcIssuer="$OIDC_ISSUER" \
    -c oidcClientId="$OIDC_CLIENT_ID" \
    -c oidcClientSecretArn="$placeholder_arn" \
    -c connectivity=none)
  (cd "$CDK_DIR" && npx cdk synth --quiet \
    -c region="$AWS_REGION" \
    -c oidcIssuer="$OIDC_ISSUER" \
    -c oidcClientId="$OIDC_CLIENT_ID" \
    -c oidcClientSecretArn="$placeholder_arn" \
    -c connectivity=s2s-vpn \
    -c customerGatewayIp=203.0.113.10 \
    -c customerGatewayAsn=65000 \
    -c onPremCidrs="$ON_PREM_CIDR" \
    -c gatewayHighAvailability=true \
    -c egressFirewall=true)
  record_result PASS "Offline tests, type check, and synth"
}

bootstrap_if_needed() {
  if aws_cli cloudformation describe-stacks --stack-name CDKToolkit >/dev/null 2>&1; then
    BOOTSTRAP_CREATED=false
    log "Using existing CDK bootstrap stack"
  else
    BOOTSTRAP_CREATED=true
    save_state
    log "Bootstrapping CDK in $AWS_REGION"
    (cd "$CDK_DIR" && npx cdk bootstrap "aws://${ACCOUNT_ID}/${AWS_REGION}" \
      --tags "Section0LiveTest=$RUN_ID" \
      -c region="$AWS_REGION" \
      -c oidcIssuer="$OIDC_ISSUER" \
      -c oidcClientId="$OIDC_CLIENT_ID" \
      -c oidcClientSecretArn="arn:aws:secretsmanager:${AWS_REGION}:${ACCOUNT_ID}:secret:section0-placeholder-AbCdEf" \
      -c connectivity=none)
  fi

  if [[ "$BOOTSTRAP_CREATED" == true ]]; then
    BOOTSTRAP_BUCKET=$(aws_cli cloudformation describe-stack-resources \
      --stack-name CDKToolkit \
      --query "StackResources[?ResourceType=='AWS::S3::Bucket'].PhysicalResourceId | [0]" \
      --output text)
    BOOTSTRAP_REPOSITORY=$(aws_cli cloudformation describe-stack-resources \
      --stack-name CDKToolkit \
      --query "StackResources[?ResourceType=='AWS::ECR::Repository'].PhysicalResourceId | [0]" \
      --output text)
    local bootstrap_key_id
    bootstrap_key_id=$(aws_cli cloudformation describe-stack-resources \
      --stack-name CDKToolkit \
      --query "StackResources[?ResourceType=='AWS::KMS::Key'].PhysicalResourceId | [0]" \
      --output text)
    if [[ -n "$bootstrap_key_id" && "$bootstrap_key_id" != "None" ]]; then
      BOOTSTRAP_KEY_ARN=$(aws_cli kms describe-key --key-id "$bootstrap_key_id" \
        --query 'KeyMetadata.Arn' --output text)
    fi
  fi
  save_state
}

create_oidc_secret() {
  OIDC_SECRET_VALUE=$(openssl rand -hex 32)
  OIDC_SECRET_NAME="section0-live-${RUN_ID}-oidc"
  OIDC_SECRET_ARN=$(aws_cli secretsmanager create-secret \
    --name "$OIDC_SECRET_NAME" \
    --description "Disposable OIDC placeholder for Section 0 live test" \
    --secret-string "$OIDC_SECRET_VALUE" \
    --tags "Key=Section0LiveTest,Value=$RUN_ID" \
    --query ARN --output text)
  save_state
  log "Created disposable OIDC placeholder secret"
}

deploy_all() {
  local log_file="$1"
  local -a context=(
    -c region="$AWS_REGION"
    -c oidcIssuer="$OIDC_ISSUER"
    -c oidcClientId="$OIDC_CLIENT_ID"
    -c oidcClientSecretArn="$OIDC_SECRET_ARN"
    -c adminOktaGroupName=claude-gateway-admins
    -c connectivity=s2s-vpn
    -c customerGatewayIp="$CUSTOMER_GATEWAY_IP"
    -c customerGatewayAsn="$CUSTOMER_ASN"
    -c onPremCidrs="$ON_PREM_CIDR"
    -c gatewayHighAvailability=true
    -c egressFirewall=true
  )

  log "Starting CDK deploy; log: $log_file"
  # setsid puts cdk and its children in their own process group, so an
  # interrupt or timeout can stop all of them (see stop_background_deploy).
  # Background jobs in a non-interactive shell otherwise ignore SIGINT.
  (cd "$CDK_DIR" && exec setsid npx cdk deploy --all --require-approval never \
    --tags "Section0LiveTest=$RUN_ID" "${context[@]}") > "$log_file" 2>&1 &
  DEPLOY_PID=$!
  local deploy_pid=$DEPLOY_PID
  local deploy_started=$SECONDS
  local observation_file="$ARTIFACT_DIR/build-instance-observations.jsonl"
  touch "$observation_file"

  while kill -0 "$deploy_pid" 2>/dev/null; do
    if (( SECONDS - deploy_started > DEPLOY_TIMEOUT_SECONDS )); then
      warn "cdk deploy exceeded $((DEPLOY_TIMEOUT_SECONDS / 60)) minutes"
      tail -n 100 "$log_file" >&2 || true
      stop_background_deploy
      return 1
    fi
    local observed
    observed=$(aws_cli ec2 describe-instances \
      --filters 'Name=tag:claude-gateway-build-machine,Values=ClaudeGatewayBuildMachineStack' \
        'Name=instance-state-name,Values=pending,running' \
      --query 'Reservations[].Instances[].{InstanceId:InstanceId,SubnetId:SubnetId,VpcId:VpcId,PublicIpAddress:PublicIpAddress,State:State.Name}' \
      --output json 2>/dev/null || echo '[]')
    if [[ $(jq 'length' <<< "$observed") -gt 0 ]]; then
      jq -c '.[]' <<< "$observed" >> "$observation_file"
    fi
    sleep 20
  done

  local deploy_status=0
  wait "$deploy_pid" || deploy_status=$?
  DEPLOY_PID=""
  if [[ "$deploy_status" -ne 0 ]]; then
    tail -n 100 "$log_file" >&2 || true
    return 1
  fi
  log "CDK deploy completed"
}

# The URL fixers start a second rolling deployment of each Express service
# that CloudFormation does not wait for. Test only stable services.
wait_for_application_services() {
  local console_service
  console_service=$(find_service_by_stack ClaudeGatewayAdminConsoleStack)
  assert_not_empty "$console_service" "admin console service ARN"
  log "Waiting for the gateway and admin console services to be stable"
  wait_for_service_stable "$GATEWAY_SERVICE_ARN"
  wait_for_service_stable "$console_service"
}

collect_deployment_outputs() {
  GATEWAY_ENDPOINT=$(stack_output ClaudeGatewayStack GatewayEndpoint)
  CONSOLE_ENDPOINT=$(stack_output ClaudeGatewayAdminConsoleStack AdminConsoleEndpoint)
  GATEWAY_SERVICE_ARN=$(stack_output ClaudeGatewayStack GatewayServiceArn)
  VPN_CONNECTION_ID=$(stack_output ClaudeGatewayConnectivityStack VpnConnectionId)
  save_state
  log "Gateway endpoint: $GATEWAY_ENDPOINT"
  log "Admin console endpoint: $CONSOLE_ENDPOINT"
}

trigger_rebuild() {
  REBUILD_MARKER="$REPO_ROOT/gateway/.section0-live-rebuild-${RUN_ID}"
  printf 'Disposable Section 0 rebuild marker for %s\n' "$RUN_ID" > "$REBUILD_MARKER"
  save_state
  # Evidence for test_post_rebuild: the image and build instances before.
  stack_output ClaudeGatewayBuildMachineStack GatewayImageUri \
    > "$ARTIFACT_DIR/pre-rebuild-gateway-image.txt"
  jq -r '.InstanceId' "$ARTIFACT_DIR/build-instance-observations.jsonl" | sort -u \
    > "$ARTIFACT_DIR/pre-rebuild-build-instances.txt"
  log "Triggering a fresh image build under the egress firewall"
  deploy_all "$ARTIFACT_DIR/redeploy.log"
  wait_for_application_services
  rm -f "$REBUILD_MARKER"
  REBUILD_MARKER=""
  save_state
}

generate_report() {
  local report="$ARTIFACT_DIR/report.md"
  {
    echo "# Section 0 live test report"
    echo
    echo "- Run ID: \`$RUN_ID\`"
    echo "- Region: \`$AWS_REGION\`"
    echo "- Account: \`$ACCOUNT_ID\`"
    echo "- Gateway: \`$GATEWAY_ENDPOINT\`"
    echo "- Console: \`$CONSOLE_ENDPOINT\`"
    echo
    echo "| Result | Check | Detail |"
    echo "|---|---|---|"
    while IFS=$'\t' read -r status name detail; do
      printf '| %s | %s | %s |\n' "$status" "$name" "${detail//|/\\|}"
    done < "$RESULTS_FILE"
    echo
    echo "## Deferred checks"
    echo
    echo "- Okta/Entra device-flow and admin-console sign-in"
    echo "- Authenticated spend-limit/model administration and CLI inference"
    echo "- CloudTrail Bedrock inferenceRegion evidence"
    echo "- 0.10 approximately 100-session streaming load test"
    echo "- Local migration upgrade/rollback test (already completed separately)"
  } > "$report"
  REPORT_WRITTEN=true
  log "Report written to $report"
}

main() {
  preflight
  TEARDOWN_REQUIRED=true
  bootstrap_if_needed
  create_oidc_secret
  create_test_runner_identity
  create_customer_gateway
  deploy_all "$ARTIFACT_DIR/deploy.log"
  collect_deployment_outputs
  wait_for_application_services
  create_test_runners
  configure_customer_gateway

  run_test "Private network and service health" test_private_network
  run_test "KMS keys and rotation" test_kms
  run_test "VPC endpoints and private DNS" test_vpc_endpoints
  run_test "Network Firewall routes and data plane" test_network_firewall
  run_test "Aurora hardening" test_database
  run_test "OIDC client secret handling" test_oidc_secret
  run_test "Log retention and encryption" test_log_retention
  run_test "Services keep audit log groups after the URL fix" test_service_log_configuration
  run_test "ECR immutability and digest deployment" test_ecr
  run_test "EU-only Bedrock IAM and profile inventory" test_eu_residency
  run_test "Site-to-Site VPN and tunnel failover" test_vpn
  run_test "HA task placement and task-stop failover" test_ha_failover
  run_test "Private build machine and firewall build allowlist" test_private_build_machine

  skip_test "Okta/Entra device-flow and admin sign-in" "No working IdP"
  skip_test "Authenticated admin and inference checks" "No working IdP"
  skip_test "CloudTrail Bedrock inferenceRegion evidence" "No inference calls"
  skip_test "0.10 multi-user load test" "Explicitly out of scope"

  trigger_rebuild
  run_test "Post-rebuild health and digest deployment" test_post_rebuild

  log "Running teardown"
  if teardown_entrypoint; then
    TEARDOWN_REQUIRED=false
    record_result PASS "Teardown verification"
  else
    TEARDOWN_REQUIRED=false
    record_result FAIL "Teardown verification"
  fi
  generate_report

  local failures
  failures=$(awk -F '\t' '$1 == "FAIL" {count++} END {print count+0}' "$RESULTS_FILE")
  if [[ "$failures" -gt 0 ]]; then
    die "$failures check(s) failed; report: $ARTIFACT_DIR/report.md"
  fi
  log "All checks passed; report: $ARTIFACT_DIR/report.md"
}

main "$@"
