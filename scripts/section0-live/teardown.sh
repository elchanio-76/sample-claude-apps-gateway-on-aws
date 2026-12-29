#!/usr/bin/env bash
# Repeatable teardown for a disposable Section 0 live-test run. It only acts
# on resources recorded in the run's state file or carrying the run's tag.
set -uo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

STATE_FILE_ARG=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --state) STATE_FILE_ARG="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: teardown.sh --state <artifact-dir/state.env>"
      exit 0
      ;;
    *) die "Unknown argument: $1" ;;
  esac
done

[[ -n "$STATE_FILE_ARG" ]] || die "Missing --state"
load_state "$STATE_FILE_ARG"
export AWS_PROFILE AWS_REGION
export AWS_PAGER=""
: "${ARTIFACT_DIR:=$(dirname "$STATE_FILE_ARG")}"
: "${RUN_ID:=unknown}"
: "${REPO_ROOT:=}"
: "${CDK_DIR:=}"
: "${ACCOUNT_ID:=}"
: "${BOOTSTRAP_CREATED:=false}"
: "${OIDC_SECRET_NAME:=section0-live-${RUN_ID}-oidc}"
: "${OIDC_SECRET_ARN:=}"
: "${TEST_RUNNER_ROLE_NAME:=Section0LiveTest-${RUN_ID}}"
: "${TEST_RUNNER_PROFILE_NAME:=$TEST_RUNNER_ROLE_NAME}"
: "${REBUILD_MARKER:=}"

TEARDOWN_ERRORS=0
mkdir -p "$ARTIFACT_DIR"
exec 9>"$ARTIFACT_DIR/teardown.lock"
if ! flock -n 9; then
  log "Another teardown is already running for $RUN_ID"
  exit 0
fi

log "Starting teardown for $RUN_ID"
run_step() {
  local name="$1"
  local function_name="$2"
  local status=0
  log "TEARDOWN: $name"
  set +e
  ( set -e; "$function_name" )
  status=$?
  set -e
  if [[ "$status" -eq 0 ]]; then
    log "TEARDOWN PASS: $name"
  else
    warn "TEARDOWN FAILED: $name"
    TEARDOWN_ERRORS=$((TEARDOWN_ERRORS + 1))
  fi
}

discover_tagged_fixtures() {
  if [[ -z "${TEST_VPC_ID:-}" ]]; then
    TEST_VPC_ID=$(aws_cli ec2 describe-vpcs \
      --filters "Name=tag:Section0LiveTest,Values=$RUN_ID" \
      --query 'Vpcs[0].VpcId' --output text 2>/dev/null || true)
    [[ "$TEST_VPC_ID" == "None" ]] && TEST_VPC_ID=""
  fi
  if [[ -z "${TEST_SUBNET_ID:-}" ]]; then
    TEST_SUBNET_ID=$(aws_cli ec2 describe-subnets \
      --filters "Name=tag:Section0LiveTest,Values=$RUN_ID" \
      --query 'Subnets[0].SubnetId' --output text 2>/dev/null || true)
    [[ "$TEST_SUBNET_ID" == "None" ]] && TEST_SUBNET_ID=""
  fi
  if [[ -z "${TEST_IGW_ID:-}" ]]; then
    TEST_IGW_ID=$(aws_cli ec2 describe-internet-gateways \
      --filters "Name=tag:Section0LiveTest,Values=$RUN_ID" \
      --query 'InternetGateways[0].InternetGatewayId' --output text 2>/dev/null || true)
    [[ "$TEST_IGW_ID" == "None" ]] && TEST_IGW_ID=""
  fi
  if [[ -z "${TEST_ROUTE_TABLE_ID:-}" ]]; then
    TEST_ROUTE_TABLE_ID=$(aws_cli ec2 describe-route-tables \
      --filters "Name=tag:Section0LiveTest,Values=$RUN_ID" \
      --query 'RouteTables[0].RouteTableId' --output text 2>/dev/null || true)
    [[ "$TEST_ROUTE_TABLE_ID" == "None" ]] && TEST_ROUTE_TABLE_ID=""
  fi
  if [[ -z "${TEST_EIP_ALLOCATION_ID:-}" ]]; then
    TEST_EIP_ALLOCATION_ID=$(aws_cli ec2 describe-addresses \
      --filters "Name=tag:Section0LiveTest,Values=$RUN_ID" \
      --query 'Addresses[0].AllocationId' --output text 2>/dev/null || true)
    [[ "$TEST_EIP_ALLOCATION_ID" == "None" ]] && TEST_EIP_ALLOCATION_ID=""
  fi
  if [[ -z "${TEST_KEY_NAME:-}" ]]; then
    TEST_KEY_NAME=$(aws_cli ec2 describe-key-pairs \
      --filters "Name=tag:Section0LiveTest,Values=$RUN_ID" \
      --query 'KeyPairs[0].KeyName' --output text 2>/dev/null || true)
    [[ "$TEST_KEY_NAME" == "None" ]] && TEST_KEY_NAME=""
  fi
  if [[ -z "${TEST_SG_ID:-}" ]]; then
    TEST_SG_ID=$(aws_cli ec2 describe-security-groups \
      --filters "Name=tag:Section0LiveTest,Values=$RUN_ID" \
        "Name=tag:Name,Values=section0-live-${RUN_ID}-customer" \
      --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null || true)
    [[ "$TEST_SG_ID" == "None" ]] && TEST_SG_ID=""
  fi

  if [[ "$BOOTSTRAP_CREATED" != true ]] && \
      aws_cli cloudformation describe-stacks --stack-name CDKToolkit >/dev/null 2>&1; then
    local bootstrap_run
    bootstrap_run=$(aws_cli cloudformation describe-stacks --stack-name CDKToolkit \
      --query "Stacks[0].Tags[?Key=='Section0LiveTest'].Value | [0]" --output text 2>/dev/null || true)
    if [[ "$bootstrap_run" == "$RUN_ID" ]]; then
      BOOTSTRAP_CREATED=true
    fi
  fi
}

capture_resources() {
  discover_tagged_fixtures
  if [[ -z "$ACCOUNT_ID" ]]; then
    ACCOUNT_ID=$(aws_cli sts get-caller-identity --query Account --output text)
  fi
  if aws_cli cloudformation describe-stacks --stack-name ClaudeGatewayKeysStack >/dev/null 2>&1; then
    if ! aws_cli cloudformation describe-stacks --stack-name ClaudeGatewayKeysStack \
      --query 'Stacks[0].Outputs[?contains(OutputKey,`KeyArn`)].OutputValue' \
      --output text | tr '\t' '\n' | sed '/^$/d' | sort -u > "$ARTIFACT_DIR/app-key-arns.txt.tmp"; then
      return 1
    fi
    mv "$ARTIFACT_DIR/app-key-arns.txt.tmp" "$ARTIFACT_DIR/app-key-arns.txt"
    if [[ ! -s "$ARTIFACT_DIR/app-key-arns.txt" ]]; then
      return 1
    fi
  fi
  local tagged_keys
  tagged_keys=$(aws_cli resourcegroupstaggingapi get-resources \
    --resource-type-filters kms:key \
    --tag-filters "Key=Section0LiveTest,Values=$RUN_ID" \
    --query 'ResourceTagMappingList[].ResourceARN' --output text 2>/dev/null || true)
  if [[ -n "$tagged_keys" && "$tagged_keys" != "None" ]]; then
    tr '\t' '\n' <<< "$tagged_keys" | sed '/^$/d' >> "$ARTIFACT_DIR/app-key-arns.txt"
    sort -u "$ARTIFACT_DIR/app-key-arns.txt" -o "$ARTIFACT_DIR/app-key-arns.txt"
  fi

  local cluster_id=""
  if aws_cli cloudformation describe-stacks --stack-name ClaudeGatewayDatabaseStack >/dev/null 2>&1; then
    cluster_id=$(aws_cli cloudformation describe-stack-resources \
      --stack-name ClaudeGatewayDatabaseStack \
      --query "StackResources[?ResourceType=='AWS::RDS::DBCluster'].PhysicalResourceId | [0]" \
      --output text)
  else
    cluster_id=$(aws_cli rds describe-db-clusters \
      --query 'DBClusters[].{id:DBClusterIdentifier,tags:TagList}' --output json \
      | jq -r --arg run "$RUN_ID" '
          .[] | select(any(.tags[]?; .Key == "Section0LiveTest" and .Value == $run)) | .id
        ' | head -n 1)
  fi
  if [[ -n "$cluster_id" && "$cluster_id" != "None" ]]; then
    printf '%s' "$cluster_id" > "$ARTIFACT_DIR/cluster-id"
  fi

  if aws_cli cloudformation describe-stacks --stack-name ClaudeGatewayBuildMachineStack >/dev/null 2>&1; then
    aws_cli cloudformation describe-stack-resources \
      --stack-name ClaudeGatewayBuildMachineStack \
      --query 'StackResources[?ResourceType==`AWS::ECR::Repository`].PhysicalResourceId' \
      --output text | tr '\t' '\n' | sed '/^$/d' > "$ARTIFACT_DIR/ecr-repositories.txt"
  fi

  if [[ "$BOOTSTRAP_CREATED" == true ]]; then
    if [[ -z "${BOOTSTRAP_BUCKET:-}" ]]; then
      BOOTSTRAP_BUCKET=$(aws_cli cloudformation describe-stack-resources \
        --stack-name CDKToolkit \
        --query "StackResources[?ResourceType=='AWS::S3::Bucket'].PhysicalResourceId | [0]" \
        --output text 2>/dev/null || true)
    fi
    if [[ -z "${BOOTSTRAP_REPOSITORY:-}" ]]; then
      BOOTSTRAP_REPOSITORY=$(aws_cli cloudformation describe-stack-resources \
        --stack-name CDKToolkit \
        --query "StackResources[?ResourceType=='AWS::ECR::Repository'].PhysicalResourceId | [0]" \
        --output text 2>/dev/null || true)
    fi
    if [[ -z "${BOOTSTRAP_KEY_ARN:-}" ]]; then
      local key_id
      key_id=$(aws_cli cloudformation describe-stack-resources \
        --stack-name CDKToolkit \
        --query "StackResources[?ResourceType=='AWS::KMS::Key'].PhysicalResourceId | [0]" \
        --output text 2>/dev/null || true)
      if [[ -n "$key_id" && "$key_id" != "None" ]]; then
        BOOTSTRAP_KEY_ARN=$(aws_cli kms describe-key --key-id "$key_id" \
          --query 'KeyMetadata.Arn' --output text 2>/dev/null || true)
      fi
    fi
  fi
  save_state
}

remove_rebuild_marker() {
  if [[ -n "$REBUILD_MARKER" && -f "$REBUILD_MARKER" ]]; then
    rm -f "$REBUILD_MARKER"
  fi
  if [[ -n "$REPO_ROOT" ]]; then
    find "$REPO_ROOT/gateway" -maxdepth 1 -type f \
      -name ".section0-live-rebuild-${RUN_ID}" -delete 2>/dev/null || true
  fi
}

terminate_tagged_instances() {
  local instance_ids
  instance_ids=$(aws_cli ec2 describe-instances \
    --filters "Name=tag:Section0LiveTest,Values=$RUN_ID" \
      'Name=instance-state-name,Values=pending,running,stopping,stopped' \
    --query 'Reservations[].Instances[].InstanceId' --output text)
  if [[ -n "$instance_ids" && "$instance_ids" != "None" ]]; then
    log "Terminating test instances: $instance_ids"
    aws_cli ec2 terminate-instances --instance-ids $instance_ids >/dev/null
    aws_cli ec2 wait instance-terminated --instance-ids $instance_ids
  fi
}

delete_tagged_security_groups() {
  local group_ids group_id
  group_ids=$(aws_cli ec2 describe-security-groups \
    --filters "Name=tag:Section0LiveTest,Values=$RUN_ID" \
    --query 'SecurityGroups[].GroupId' --output text)
  for group_id in $group_ids; do
    [[ -z "$group_id" || "$group_id" == "None" ]] && continue
    aws_cli ec2 delete-security-group --group-id "$group_id" >/dev/null 2>&1 || true
  done
}

delete_test_runner_identity() {
  if [[ -n "$TEST_RUNNER_PROFILE_NAME" ]]; then
    aws_cli iam remove-role-from-instance-profile \
      --instance-profile-name "$TEST_RUNNER_PROFILE_NAME" \
      --role-name "$TEST_RUNNER_ROLE_NAME" >/dev/null 2>&1 || true
    aws_cli iam delete-instance-profile \
      --instance-profile-name "$TEST_RUNNER_PROFILE_NAME" >/dev/null 2>&1 || true
  fi
  if [[ -n "$TEST_RUNNER_ROLE_NAME" ]]; then
    aws_cli iam detach-role-policy \
      --role-name "$TEST_RUNNER_ROLE_NAME" \
      --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore >/dev/null 2>&1 || true
    aws_cli iam delete-role --role-name "$TEST_RUNNER_ROLE_NAME" >/dev/null 2>&1 || true
  fi
}

disable_aurora_deletion_protection() {
  [[ -s "$ARTIFACT_DIR/cluster-id" ]] || return 0
  local cluster_id
  cluster_id=$(cat "$ARTIFACT_DIR/cluster-id")
  aws_cli rds modify-db-cluster --db-cluster-identifier "$cluster_id" \
    --no-deletion-protection >/dev/null
}

destroy_application_stacks() {
  [[ -n "$CDK_DIR" && -d "$CDK_DIR" ]] || return 0
  select_node26
  local secret_arn customer_ip
  secret_arn="${OIDC_SECRET_ARN:-arn:aws:secretsmanager:${AWS_REGION}:${ACCOUNT_ID}:secret:section0-placeholder-AbCdEf}"
  customer_ip="${CUSTOMER_GATEWAY_IP:-203.0.113.10}"
  (cd "$CDK_DIR" && npx cdk destroy --all --force \
    -c region="$AWS_REGION" \
    -c oidcIssuer="${OIDC_ISSUER:-https://example.okta.com}" \
    -c oidcClientId="${OIDC_CLIENT_ID:-placeholder}" \
    -c oidcClientSecretArn="$secret_arn" \
    -c adminOktaGroupName=claude-gateway-admins \
    -c connectivity=s2s-vpn \
    -c customerGatewayIp="$customer_ip" \
    -c customerGatewayAsn="${CUSTOMER_ASN:-65000}" \
    -c onPremCidrs="${ON_PREM_CIDR:-10.250.0.0/24}" \
    -c gatewayHighAvailability=true \
    -c egressFirewall=true) > "$ARTIFACT_DIR/cdk-destroy.log" 2>&1
}

fallback_delete_stacks() {
  local stack_name
  for stack_name in \
    ClaudeGatewayEgressFirewallStack \
    ClaudeGatewayAdminConsoleStack \
    ClaudeGatewayStack \
    ClaudeGatewayBuildMachineStack \
    ClaudeGatewaySecretsStack \
    ClaudeGatewayDatabaseStack \
    ClaudeGatewayConnectivityStack \
    ClaudeGatewayKeysStack \
    ClaudeGatewayNetworkStack; do
    if aws_cli cloudformation describe-stacks --stack-name "$stack_name" >/dev/null 2>&1; then
      aws_cli cloudformation delete-stack --stack-name "$stack_name" || true
    fi
  done
  for stack_name in \
    ClaudeGatewayEgressFirewallStack \
    ClaudeGatewayAdminConsoleStack \
    ClaudeGatewayStack \
    ClaudeGatewayBuildMachineStack \
    ClaudeGatewaySecretsStack \
    ClaudeGatewayDatabaseStack \
    ClaudeGatewayConnectivityStack \
    ClaudeGatewayKeysStack \
    ClaudeGatewayNetworkStack; do
    if aws_cli cloudformation describe-stacks --stack-name "$stack_name" >/dev/null 2>&1; then
      aws_cli cloudformation wait stack-delete-complete --stack-name "$stack_name" || true
    fi
  done
}

delete_retained_log_groups() {
  local prefix group cluster_id
  for prefix in /claude-gateway /aws/vendedlogs/claude-gateway; do
    for group in $(aws_cli logs describe-log-groups --log-group-name-prefix "$prefix" \
        --query 'logGroups[].logGroupName' --output text); do
      [[ -z "$group" || "$group" == "None" ]] && continue
      aws_cli logs delete-log-group --log-group-name "$group" >/dev/null 2>&1 || true
    done
  done
  if [[ -s "$ARTIFACT_DIR/cluster-id" ]]; then
    cluster_id=$(cat "$ARTIFACT_DIR/cluster-id")
    aws_cli logs delete-log-group \
      --log-group-name "/aws/rds/cluster/$cluster_id/postgresql" >/dev/null 2>&1 || true
  fi
}

delete_aurora_snapshots() {
  [[ -s "$ARTIFACT_DIR/cluster-id" ]] || return 0
  local cluster_id snapshot
  cluster_id=$(cat "$ARTIFACT_DIR/cluster-id")
  for snapshot in $(aws_cli rds describe-db-cluster-snapshots --snapshot-type manual \
      --query "DBClusterSnapshots[?DBClusterIdentifier=='$cluster_id'].DBClusterSnapshotIdentifier" \
      --output text); do
    [[ -z "$snapshot" || "$snapshot" == "None" ]] && continue
    aws_cli rds delete-db-cluster-snapshot \
      --db-cluster-snapshot-identifier "$snapshot" >/dev/null
  done
}

delete_application_ecr_repositories() {
  [[ -s "$ARTIFACT_DIR/ecr-repositories.txt" ]] || return 0
  local repo
  while read -r repo; do
    [[ -z "$repo" ]] && continue
    aws_cli ecr delete-repository --repository-name "$repo" --force >/dev/null 2>&1 || true
  done < "$ARTIFACT_DIR/ecr-repositories.txt"
}

delete_test_secret() {
  if [[ -n "$OIDC_SECRET_ARN" ]]; then
    aws_cli secretsmanager delete-secret --secret-id "$OIDC_SECRET_ARN" \
      --force-delete-without-recovery >/dev/null 2>&1 || true
  elif [[ -n "$OIDC_SECRET_NAME" ]]; then
    aws_cli secretsmanager delete-secret --secret-id "$OIDC_SECRET_NAME" \
      --force-delete-without-recovery >/dev/null 2>&1 || true
  fi
}

delete_customer_gateway_network() {
  local eip_id="${TEST_EIP_ALLOCATION_ID:-}"
  if [[ -n "$eip_id" ]]; then
    aws_cli ec2 release-address --allocation-id "$eip_id" >/dev/null 2>&1 || true
  fi
  if [[ -n "${TEST_KEY_NAME:-}" ]]; then
    aws_cli ec2 delete-key-pair --key-name "$TEST_KEY_NAME" >/dev/null 2>&1 || true
  fi
  if [[ -n "${TEST_KEY_FILE:-}" ]]; then
    rm -f "$TEST_KEY_FILE" "${TEST_KEY_FILE}.pub"
  fi
  if [[ -n "${TEST_SG_ID:-}" ]]; then
    aws_cli ec2 delete-security-group --group-id "$TEST_SG_ID" >/dev/null 2>&1 || true
  fi
  if [[ -n "${TEST_SUBNET_ID:-}" ]]; then
    aws_cli ec2 delete-subnet --subnet-id "$TEST_SUBNET_ID" >/dev/null 2>&1 || true
  fi
  if [[ -n "${TEST_ROUTE_TABLE_ID:-}" ]]; then
    aws_cli ec2 delete-route-table --route-table-id "$TEST_ROUTE_TABLE_ID" >/dev/null 2>&1 || true
  fi
  if [[ -n "${TEST_IGW_ID:-}" && -n "${TEST_VPC_ID:-}" ]]; then
    aws_cli ec2 detach-internet-gateway --internet-gateway-id "$TEST_IGW_ID" \
      --vpc-id "$TEST_VPC_ID" >/dev/null 2>&1 || true
    aws_cli ec2 delete-internet-gateway --internet-gateway-id "$TEST_IGW_ID" >/dev/null 2>&1 || true
  fi
  if [[ -n "${TEST_VPC_ID:-}" ]]; then
    aws_cli ec2 delete-vpc --vpc-id "$TEST_VPC_ID" >/dev/null 2>&1 || true
  fi
}

empty_versioned_bucket() {
  local bucket="$1"
  [[ -n "$bucket" && "$bucket" != "None" ]] || return 0
  aws_cli s3api head-bucket --bucket "$bucket" >/dev/null 2>&1 || return 0

  local versions delete_payload count errors
  while true; do
    versions=$(aws_cli s3api list-object-versions --bucket "$bucket" --output json) || return 1
    delete_payload=$(jq -c '{
      Objects: ([(.Versions // [])[], (.DeleteMarkers // [])[]]
        | map({Key: .Key, VersionId: .VersionId}) | .[0:1000]),
      Quiet: true
    }' <<< "$versions")
    count=$(jq '.Objects | length' <<< "$delete_payload")
    [[ "$count" -gt 0 ]] || break
    errors=$(aws_cli s3api delete-objects --bucket "$bucket" --delete "$delete_payload" \
      --query 'Errors' --output json) || return 1
    if [[ -n "$errors" && "$errors" != "null" && "$errors" != "[]" ]]; then
      printf 'Failed to delete object versions from %s: %s\n' "$bucket" "$errors" >&2
      return 1
    fi
  done
  aws_cli s3api delete-bucket --bucket "$bucket" >/dev/null
}

cleanup_bootstrap() {
  [[ "$BOOTSTRAP_CREATED" == true ]] || return 0
  if [[ -n "${BOOTSTRAP_REPOSITORY:-}" ]]; then
    aws_cli ecr delete-repository --repository-name "$BOOTSTRAP_REPOSITORY" --force >/dev/null 2>&1 || true
  fi
  if aws_cli cloudformation describe-stacks --stack-name CDKToolkit >/dev/null 2>&1; then
    aws_cli cloudformation delete-stack --stack-name CDKToolkit
    aws_cli cloudformation wait stack-delete-complete --stack-name CDKToolkit || true
  fi
  if [[ -n "${BOOTSTRAP_BUCKET:-}" ]]; then
    empty_versioned_bucket "$BOOTSTRAP_BUCKET"
  fi
}

schedule_test_keys() {
  local key state
  if [[ -s "$ARTIFACT_DIR/app-key-arns.txt" ]]; then
    while read -r key; do
      [[ -z "$key" ]] && continue
      state=$(aws_cli kms describe-key --key-id "$key" \
        --query 'KeyMetadata.KeyState' --output text 2>/dev/null || true)
      if [[ "$state" == "Enabled" ]]; then
        aws_cli kms schedule-key-deletion --key-id "$key" \
          --pending-window-in-days 7 >/dev/null
      fi
      state=$(aws_cli kms describe-key --key-id "$key" \
        --query 'KeyMetadata.KeyState' --output text 2>/dev/null || true)
      [[ "$state" == "PendingDeletion" ]] || {
        echo "Key $key is not pending deletion (state=$state)" >&2; return 1;
      }
    done < "$ARTIFACT_DIR/app-key-arns.txt"
  fi

  if [[ "$BOOTSTRAP_CREATED" == true && -n "${BOOTSTRAP_KEY_ARN:-}" ]]; then
    state=$(aws_cli kms describe-key --key-id "$BOOTSTRAP_KEY_ARN" \
      --query 'KeyMetadata.KeyState' --output text 2>/dev/null || true)
    if [[ "$state" == "Enabled" ]]; then
      aws_cli kms schedule-key-deletion --key-id "$BOOTSTRAP_KEY_ARN" \
        --pending-window-in-days 7 >/dev/null
    fi
    if [[ "$state" != "PendingDeletion" ]]; then
      state=$(aws_cli kms describe-key --key-id "$BOOTSTRAP_KEY_ARN" \
        --query 'KeyMetadata.KeyState' --output text 2>/dev/null || true)
    fi
    [[ "$state" == "PendingDeletion" ]] || {
      echo "Bootstrap key $BOOTSTRAP_KEY_ARN is not pending deletion (state=$state)" >&2
      return 1
    }
  fi
}

verify_cleanup() {
  local remaining
  remaining=$(aws_cli cloudformation list-stacks \
    --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE UPDATE_ROLLBACK_COMPLETE \
      DELETE_FAILED ROLLBACK_COMPLETE ROLLBACK_FAILED \
    --query "StackSummaries[?starts_with(StackName,'ClaudeGateway')].StackName" --output text)
  [[ -z "$remaining" || "$remaining" == "None" ]] || {
    echo "Application stacks remain: $remaining" >&2; return 1;
  }

  remaining=$(aws_cli ec2 describe-instances \
    --filters "Name=tag:Section0LiveTest,Values=$RUN_ID" \
      'Name=instance-state-name,Values=pending,running,stopping,stopped' \
    --query 'Reservations[].Instances[].InstanceId' --output text)
  [[ -z "$remaining" || "$remaining" == "None" ]] || {
    echo "Test instances remain: $remaining" >&2; return 1;
  }

  local prefix group_count
  for prefix in /claude-gateway /aws/vendedlogs/claude-gateway; do
    group_count=$(aws_cli logs describe-log-groups --log-group-name-prefix "$prefix" \
      --query 'logGroups | length(@)' --output text)
    [[ "$group_count" == "0" ]] || {
      echo "Log groups remain under $prefix" >&2; return 1;
    }
  done

  if [[ -s "$ARTIFACT_DIR/cluster-id" ]]; then
    local cluster_id snapshot_count
    cluster_id=$(cat "$ARTIFACT_DIR/cluster-id")
    snapshot_count=$(aws_cli rds describe-db-cluster-snapshots --snapshot-type manual \
      --query "DBClusterSnapshots[?DBClusterIdentifier=='$cluster_id' && SnapshotStatus!='deleting'] | length(@)" --output text)
    [[ "$snapshot_count" == "0" ]] || {
      echo "Aurora snapshots remain for $cluster_id" >&2; return 1;
    }
    local rds_log_count
    rds_log_count=$(aws_cli logs describe-log-groups \
      --log-group-name-prefix "/aws/rds/cluster/$cluster_id/postgresql" \
      --query 'logGroups | length(@)' --output text)
    [[ "$rds_log_count" == "0" ]] || {
      echo "RDS log group remains for $cluster_id" >&2; return 1;
    }
  fi

  if [[ -n "${TEST_VPC_ID:-}" ]]; then
    remaining=$(aws_cli ec2 describe-vpcs --filters "Name=vpc-id,Values=$TEST_VPC_ID" \
      --query 'Vpcs[].VpcId' --output text)
    [[ -z "$remaining" || "$remaining" == "None" ]] || {
      echo "Customer-gateway VPC remains: $remaining" >&2; return 1;
    }
  fi
  if [[ -n "${TEST_SUBNET_ID:-}" ]]; then
    remaining=$(aws_cli ec2 describe-subnets --filters "Name=subnet-id,Values=$TEST_SUBNET_ID" \
      --query 'Subnets[].SubnetId' --output text)
    [[ -z "$remaining" || "$remaining" == "None" ]] || {
      echo "Customer-gateway subnet remains: $remaining" >&2; return 1;
    }
  fi
  if [[ -n "${TEST_IGW_ID:-}" ]]; then
    remaining=$(aws_cli ec2 describe-internet-gateways \
      --filters "Name=internet-gateway-id,Values=$TEST_IGW_ID" \
      --query 'InternetGateways[].InternetGatewayId' --output text)
    [[ -z "$remaining" || "$remaining" == "None" ]] || {
      echo "Customer-gateway internet gateway remains: $remaining" >&2; return 1;
    }
  fi
  if [[ -n "${TEST_ROUTE_TABLE_ID:-}" ]]; then
    remaining=$(aws_cli ec2 describe-route-tables \
      --filters "Name=route-table-id,Values=$TEST_ROUTE_TABLE_ID" \
      --query 'RouteTables[].RouteTableId' --output text)
    [[ -z "$remaining" || "$remaining" == "None" ]] || {
      echo "Customer-gateway route table remains: $remaining" >&2; return 1;
    }
  fi
  if [[ -n "${TEST_EIP_ALLOCATION_ID:-}" ]]; then
    remaining=$(aws_cli ec2 describe-addresses \
      --filters "Name=allocation-id,Values=$TEST_EIP_ALLOCATION_ID" \
      --query 'Addresses[].AllocationId' --output text)
    [[ -z "$remaining" || "$remaining" == "None" ]] || {
      echo "Customer-gateway EIP remains: $remaining" >&2; return 1;
    }
  fi
  if [[ -n "${TEST_KEY_NAME:-}" ]]; then
    remaining=$(aws_cli ec2 describe-key-pairs \
      --filters "Name=key-name,Values=$TEST_KEY_NAME" \
      --query 'KeyPairs[].KeyName' --output text)
    [[ -z "$remaining" || "$remaining" == "None" ]] || {
      echo "Customer-gateway key pair remains: $remaining" >&2; return 1;
    }
  fi
  if [[ -n "$TEST_RUNNER_ROLE_NAME" ]]; then
    if aws_cli iam get-role --role-name "$TEST_RUNNER_ROLE_NAME" >/dev/null 2>&1; then
      echo "Test runner IAM role remains: $TEST_RUNNER_ROLE_NAME" >&2
      return 1
    fi
  fi
  if [[ -n "$TEST_RUNNER_PROFILE_NAME" ]]; then
    if aws_cli iam get-instance-profile --instance-profile-name "$TEST_RUNNER_PROFILE_NAME" >/dev/null 2>&1; then
      echo "Test runner instance profile remains: $TEST_RUNNER_PROFILE_NAME" >&2
      return 1
    fi
  fi

  local secret_error
  if [[ -n "$OIDC_SECRET_ARN" ]]; then
    if secret_error=$(aws_cli secretsmanager describe-secret --secret-id "$OIDC_SECRET_ARN" 2>&1); then
      echo "OIDC test secret remains: $OIDC_SECRET_ARN" >&2
      return 1
    elif [[ "$secret_error" != *ResourceNotFoundException* ]]; then
      echo "Could not verify OIDC test secret deletion: $secret_error" >&2
      return 1
    fi
  fi
  if [[ "$BOOTSTRAP_CREATED" == true && -n "${BOOTSTRAP_BUCKET:-}" ]]; then
    local bucket_error
    if bucket_error=$(aws_cli s3api head-bucket --bucket "$BOOTSTRAP_BUCKET" 2>&1); then
      echo "Bootstrap bucket remains: $BOOTSTRAP_BUCKET" >&2
      return 1
    elif [[ "$bucket_error" != *404* && "$bucket_error" != *"Not Found"* && "$bucket_error" != *NoSuchBucket* ]]; then
      echo "Could not verify bootstrap bucket deletion: $bucket_error" >&2
      return 1
    fi
  fi
  if [[ "$BOOTSTRAP_CREATED" == true ]]; then
    if aws_cli cloudformation describe-stacks --stack-name CDKToolkit >/dev/null 2>&1; then
      echo "CDKToolkit stack remains" >&2
      return 1
    fi
  fi
  if [[ -s "$ARTIFACT_DIR/ecr-repositories.txt" ]]; then
    local repo
    while read -r repo; do
      [[ -z "$repo" ]] && continue
      if aws_cli ecr describe-repositories --repository-names "$repo" >/dev/null 2>&1; then
        echo "ECR repository remains: $repo" >&2
        return 1
      fi
    done < "$ARTIFACT_DIR/ecr-repositories.txt"
  fi
}

run_step "Capture exact resource identifiers" capture_resources
run_step "Remove local rebuild marker" remove_rebuild_marker
run_step "Terminate probe and customer-gateway instances" terminate_tagged_instances
run_step "Delete test security groups" delete_tagged_security_groups
run_step "Delete test runner IAM identity" delete_test_runner_identity
run_step "Disable Aurora deletion protection" disable_aurora_deletion_protection
TEARDOWN_DESTROY_STATUS=0
set +e
( set -e; destroy_application_stacks )
TEARDOWN_DESTROY_STATUS=$?
set -e
if [[ "$TEARDOWN_DESTROY_STATUS" -ne 0 ]]; then
  warn "CDK destroy failed; attempting direct CloudFormation deletion"
  run_step "Direct CloudFormation fallback" fallback_delete_stacks
fi
run_step "Delete retained application log groups" delete_retained_log_groups
run_step "Delete Aurora final snapshot" delete_aurora_snapshots
run_step "Delete application ECR repositories" delete_application_ecr_repositories
run_step "Delete disposable OIDC secret" delete_test_secret
run_step "Delete customer-gateway network and keys" delete_customer_gateway_network
run_step "Delete test-created CDK bootstrap resources" cleanup_bootstrap
run_step "Schedule test-created KMS keys for deletion" schedule_test_keys
run_step "Verify ephemeral teardown" verify_cleanup

if [[ "$TEARDOWN_ERRORS" -gt 0 ]]; then
  warn "Teardown completed with $TEARDOWN_ERRORS failed step(s); inspect $ARTIFACT_DIR"
  exit 1
fi
log "Teardown completed successfully"
