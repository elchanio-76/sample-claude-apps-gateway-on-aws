#!/usr/bin/env bash
# Test functions for the Section 0 live suite. Sourced by run.sh after the
# deployment exists. Every function returns non-zero on failure.

network_vpc_id() {
  aws_cli ec2 describe-vpcs \
    --filters "Name=tag:aws:cloudformation:stack-name,Values=ClaudeGatewayNetworkStack" \
    --query 'Vpcs[0].VpcId' --output text
}

service_cluster_arn() {
  aws_cli ecs describe-services --services "$1" \
    --query 'services[0].clusterArn' --output text
}

service_name_from_arn() {
  printf '%s' "${1##*/}"
}

find_service_by_stack() {
  local stack_name="$1"
  local arn
  arn=$(aws_cli resourcegroupstaggingapi get-resources \
    --resource-type-filters ecs:service \
    --tag-filters "Key=aws:cloudformation:stack-name,Values=$stack_name" \
    --query 'ResourceTagMappingList[0].ResourceARN' --output text 2>/dev/null || true)
  if [[ -z "$arn" || "$arn" == "None" ]]; then
    # Express services are tagged with their stack in most regions; fall
    # back to the deterministic service name if tag lookup is unavailable.
    local cluster service_name
    cluster=$(service_cluster_arn "$GATEWAY_SERVICE_ARN")
    service_name=$(printf '%s' "$stack_name" | tr '[:upper:]' '[:lower:]')-console
    arn=$(aws_cli ecs list-services --cluster "$cluster" \
      --query "serviceArns[?contains(@, '$service_name')] | [0]" --output text)
  fi
  printf '%s' "$arn"
}

active_task_definition() {
  local service_arn="$1"
  local task_definition
  # JMESPath's fallback operator is ||; jq's // is a syntax error here.
  task_definition=$(aws_cli ecs describe-services --services "$service_arn" \
    --query 'services[0].taskDefinition || services[0].deployments[0].taskDefinition' \
    --output text 2>/dev/null || true)
  if [[ -z "$task_definition" || "$task_definition" == "None" ]]; then
    return 1
  fi
  printf '%s' "$task_definition"
}

start_readyz_loop() {
  local endpoint="$1"
  ssm_run "$TEST_INSTANCE_ID" "rm -f /tmp/section0-readyz.log /tmp/section0-readyz.pid; nohup bash -c 'while true; do code=\$(curl -sS -o /dev/null -w \"%{http_code}\" --max-time 5 ${endpoint}/readyz 2>/dev/null || true); echo \"\$(date -u +%FT%TZ) \${code:-000}\" >> /tmp/section0-readyz.log; sleep 1; done' >/tmp/section0-readyz.out 2>&1 & echo \$! > /tmp/section0-readyz.pid" 60 >/dev/null
}

stop_readyz_loop() {
  ssm_run "$TEST_INSTANCE_ID" 'if [ -f /tmp/section0-readyz.pid ]; then kill "$(cat /tmp/section0-readyz.pid)" 2>/dev/null || true; fi; sleep 1; samples=$(wc -l < /tmp/section0-readyz.log); bad=$(awk '"'"'$2 != "200" {count++} END {print count+0}'"'"' /tmp/section0-readyz.log); printf "samples=%s\nbad=%s\n" "$samples" "$bad"; printf "first="; head -n 1 /tmp/section0-readyz.log; printf "last="; tail -n 1 /tmp/section0-readyz.log; if [ "$bad" -gt 0 ]; then echo "non200:"; awk '"'"'$2 != "200"'"'"' /tmp/section0-readyz.log | head -n 20; fi' 60
}

assert_readyz_log_clean() {
  local summary_file="$1"
  local label="$2"
  local samples bad
  samples=$(awk -F= '/^samples=/{print $2}' "$summary_file")
  bad=$(awk -F= '/^bad=/{print $2}' "$summary_file")
  assert_not_empty "$samples" "$label samples"
  assert_not_empty "$bad" "$label failed samples"
  [[ "$samples" -ge 20 ]] || { echo "$label produced only $samples readiness samples" >&2; return 1; }
  [[ "$bad" -eq 0 ]] || { printf '%s had non-200 readiness responses:\n' "$label" >&2; cat "$summary_file" >&2; return 1; }
}

test_private_network() {
  local vpc_id gateway_service console_service cluster_id service_name task_arns enis public_ips
  vpc_id=$(network_vpc_id)
  assert_not_empty "$vpc_id" "VPC ID"

  # Both Express services must use internal load balancers in this VPC.
  local schemes
  schemes=$(aws_cli elbv2 describe-load-balancers \
    --query "LoadBalancers[?VpcId=='$vpc_id'].Scheme" --output json)
  jq -e 'length > 0 and all(. == "internal")' <<< "$schemes" >/dev/null

  gateway_service=$(aws_cli ecs describe-services --services "$GATEWAY_SERVICE_ARN")
  cluster_id=$(jq -r '.services[0].clusterArn' <<< "$gateway_service")
  service_name=$(jq -r '.services[0].serviceName' <<< "$gateway_service")
  task_arns=$(aws_cli ecs list-tasks --cluster "$cluster_id" \
    --service-name "$service_name" --query 'taskArns[]' --output text)
  assert_not_empty "$task_arns" "gateway task ARNs"
  enis=$(aws_cli ecs describe-tasks --cluster "$cluster_id" --tasks $task_arns \
    --query 'tasks[].attachments[].details[?name==`networkInterfaceId`].value[]' --output text)
  assert_not_empty "$enis" "gateway task ENIs"
  public_ips=$(aws_cli ec2 describe-network-interfaces --network-interface-ids $enis \
    --query 'NetworkInterfaces[?Association.PublicIp!=`null`].Association.PublicIp' --output json)
  jq -e 'length == 0' <<< "$public_ips" >/dev/null || {
    echo "Gateway task ENIs have public IPs: $public_ips" >&2; return 1;
  }

  console_service=$(find_service_by_stack ClaudeGatewayAdminConsoleStack)
  assert_not_empty "$console_service" "admin console service ARN"
  local console_cluster console_name console_tasks console_enis
  console_cluster=$(service_cluster_arn "$console_service")
  console_name=$(service_name_from_arn "$console_service")
  console_tasks=$(aws_cli ecs list-tasks --cluster "$console_cluster" \
    --service-name "$console_name" --query 'taskArns[]' --output text)
  assert_not_empty "$console_tasks" "console task ARNs"
  console_enis=$(aws_cli ecs describe-tasks --cluster "$console_cluster" --tasks $console_tasks \
    --query 'tasks[].attachments[].details[?name==`networkInterfaceId`].value[]' --output text)
  public_ips=$(aws_cli ec2 describe-network-interfaces --network-interface-ids $console_enis \
    --query 'NetworkInterfaces[?Association.PublicIp!=`null`].Association.PublicIp' --output json)
  jq -e 'length == 0' <<< "$public_ips" >/dev/null || {
    echo "Console task ENIs have public IPs: $public_ips" >&2; return 1;
  }

  # On-premises health checks traverse the VPN and shared internal ALB.
  local health
  health=$(ssm_run "$TEST_INSTANCE_ID" "printf 'gateway_health='; curl -sS -o /dev/null -w '%{http_code}' --max-time 10 '$GATEWAY_ENDPOINT/healthz'; printf '\\ngateway_ready='; curl -sS -o /dev/null -w '%{http_code}' --max-time 10 '$GATEWAY_ENDPOINT/readyz'; printf '\\nconsole_health='; curl -sS -o /dev/null -w '%{http_code}' --max-time 10 '$CONSOLE_ENDPOINT/healthz'; printf '\\n'" 90)
  printf '%s\n' "$health" > "$ARTIFACT_DIR/private-health.txt"
  assert_contains "$health" "gateway_health=200" "gateway /healthz"
  assert_contains "$health" "gateway_ready=200" "gateway /readyz"
  assert_contains "$health" "console_health=200" "console /healthz"

  # The same hostnames must not be reachable directly from this workstation.
  if curl -sS --noproxy '*' --max-time 8 -o /dev/null "$GATEWAY_ENDPOINT/healthz" 2>/dev/null; then
    echo "Gateway endpoint was reachable from the public workstation" >&2
    return 1
  fi
  if curl -sS --noproxy '*' --max-time 8 -o /dev/null "$CONSOLE_ENDPOINT/healthz" 2>/dev/null; then
    echo "Console endpoint was reachable from the public workstation" >&2
    return 1
  fi
}

test_kms() {
  local platform audit prompt
  platform=$(stack_output ClaudeGatewayKeysStack PlatformKeyArn)
  audit=$(stack_output ClaudeGatewayKeysStack AuditKeyArn)
  prompt=$(stack_output ClaudeGatewayKeysStack PromptDataKeyArn)
  printf '%s\n' "$platform" "$audit" "$prompt" > "$ARTIFACT_DIR/app-key-arns.txt"

  local key enabled
  for key in "$platform" "$audit" "$prompt"; do
    assert_not_empty "$key" "KMS key ARN"
    enabled=$(aws_cli kms get-key-rotation-status --key-id "$key" \
      --query 'KeyRotationEnabled' --output text)
    assert_eq "True" "$enabled" "key rotation for $key"
  done

  local audit_policy prompt_policy
  audit_policy=$(aws_cli kms get-key-policy --key-id "$audit" \
    --policy-name default --query Policy --output text)
  assert_contains "$audit_policy" "/claude-gateway/gateway" "audit key policy"
  assert_contains "$audit_policy" "/claude-gateway/admin-console" "audit key policy"
  assert_contains "$audit_policy" "/aws/rds/cluster/*/postgresql" "audit key policy"

  prompt_policy=$(aws_cli kms get-key-policy --key-id "$prompt" \
    --policy-name default --query Policy --output text)
  assert_not_contains "$prompt_policy" "GatewayTaskRole" "prompt-data key policy"
  assert_not_contains "$prompt_policy" "AdminConsoleTaskRole" "prompt-data key policy"
}

test_vpc_endpoints() {
  local vpc_id cidr endpoints expected service
  vpc_id=$(network_vpc_id)
  cidr=$(aws_cli ec2 describe-vpcs --vpc-ids "$vpc_id" --query 'Vpcs[0].CidrBlock' --output text)
  endpoints=$(aws_cli ec2 describe-vpc-endpoints \
    --filters "Name=vpc-id,Values=$vpc_id" --output json)
  printf '%s\n' "$endpoints" > "$ARTIFACT_DIR/vpc-endpoints.json"

  for service in bedrock bedrock-runtime logs monitoring ecr.api ecr.dkr ecs kms secretsmanager ssm ssmmessages ec2messages sts s3; do
    jq -e --arg service "$service" --arg region "$AWS_REGION" '
      any(.VpcEndpoints[];
        (.ServiceName == ("com.amazonaws." + $region + "." + $service)) and
        (.State == "available"))
    ' <<< "$endpoints" >/dev/null || {
      echo "Missing or unavailable endpoint: $service" >&2; return 1;
    }
  done

  local probe dns_output ecr_host
  ecr_host="${ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
  for probe in "$GATEWAY_RUNNER_ID" "$CONSOLE_RUNNER_ID" "$BUILD_RUNNER_ID"; do
    dns_output=$(ssm_run "$probe" "printf 'sts='; getent ahostsv4 sts.${AWS_REGION}.amazonaws.com | awk 'NR==1{print \$1}'; printf 'ecr='; getent ahostsv4 ${ecr_host} | awk 'NR==1{print \$1}'; printf 'ssmmessages='; getent ahostsv4 ssmmessages.${AWS_REGION}.amazonaws.com | awk 'NR==1{print \$1}'" 90)
    printf '%s\n' "$dns_output" >> "$ARTIFACT_DIR/private-dns.txt"
    local sts_ip ecr_ip ssmmessages_ip
    sts_ip=$(awk -F= '/^sts=/{print $2}' <<< "$dns_output")
    ecr_ip=$(awk -F= '/^ecr=/{print $2}' <<< "$dns_output")
    ssmmessages_ip=$(awk -F= '/^ssmmessages=/{print $2}' <<< "$dns_output")
    assert_not_empty "$sts_ip" "STS private DNS"
    assert_not_empty "$ecr_ip" "ECR private DNS"
    assert_not_empty "$ssmmessages_ip" "SSM Messages private DNS"
    ip_in_cidr "$sts_ip" "$cidr" || { echo "STS resolved outside VPC: $sts_ip" >&2; return 1; }
    ip_in_cidr "$ecr_ip" "$cidr" || { echo "ECR resolved outside VPC: $ecr_ip" >&2; return 1; }
    ip_in_cidr "$ssmmessages_ip" "$cidr" || { echo "SSM Messages resolved outside VPC: $ssmmessages_ip" >&2; return 1; }
  done

  local nat_id metric_sum
  nat_id=$(aws_cli ec2 describe-nat-gateways \
    --filter "Name=vpc-id,Values=$vpc_id" 'Name=state,Values=available' \
    --query 'NatGateways[0].NatGatewayId' --output text)
  assert_not_empty "$nat_id" "NAT gateway"
  metric_sum=$(aws_cli cloudwatch get-metric-statistics \
    --namespace AWS/NATGateway --metric-name BytesOutToDestination \
    --dimensions "Name=NatGatewayId,Value=$nat_id" \
    --start-time "$(date -u -d '6 minutes ago' '+%Y-%m-%dT%H:%M:%SZ')" \
    --end-time "$(date -u -d '1 minute ago' '+%Y-%m-%dT%H:%M:%SZ')" \
    --period 300 --statistics Sum \
    --query 'Datapoints | sort_by(@, &Timestamp)[-1].Sum' --output text)
  if [[ -z "$metric_sum" || "$metric_sum" == "None" ]]; then
    metric_sum=0
  fi
  printf 'Idle NAT BytesOutToDestination: %s\n' "$metric_sum" > "$ARTIFACT_DIR/nat-idle.txt"
  awk -v value="$metric_sum" 'BEGIN { exit !(value <= 1048576) }' || {
    echo "Idle NAT egress exceeded 1 MiB: $metric_sum" >&2; return 1;
  }
}

test_network_firewall() {
  local firewall_name status sync_count
  for firewall_name in claude-gateway-egress claude-gateway-egress-2; do
    status=$(aws_cli network-firewall describe-firewall --firewall-name "$firewall_name" \
      --query 'FirewallStatus.Status' --output text)
    assert_eq "READY" "$status" "$firewall_name status"
    sync_count=$(aws_cli network-firewall describe-firewall --firewall-name "$firewall_name" \
      --query 'FirewallStatus.SyncStates | length(@)' --output text)
    assert_eq "1" "$sync_count" "$firewall_name endpoint count"
  done

  local log_group log_json
  log_json=$(aws_cli logs describe-log-groups \
    --log-group-name-prefix /aws/vendedlogs/claude-gateway/network-firewall)
  log_group=$(jq -r '.logGroups[0].logGroupName // empty' <<< "$log_json")
  assert_eq "/aws/vendedlogs/claude-gateway/network-firewall" "$log_group" "firewall log group"
  assert_eq "400" "$(jq -r '.logGroups[0].retentionInDays' <<< "$log_json")" "firewall retention"
  assert_not_empty "$(jq -r '.logGroups[0].kmsKeyId' <<< "$log_json")" "firewall KMS key"

  local vpc_id subnet_id route_table default_route
  vpc_id=$(network_vpc_id)
  for subnet_id in $(aws_cli ec2 describe-subnets \
      --filters "Name=vpc-id,Values=$vpc_id" \
        'Name=tag:Name,Values=*privateSubnet*,*admin-consoleSubnet*,*buildSubnet*' \
      --query 'Subnets[].SubnetId' --output text); do
    route_table=$(aws_cli ec2 describe-route-tables \
      --filters "Name=association.subnet-id,Values=$subnet_id" \
      --query 'RouteTables[0].RouteTableId' --output text)
    default_route=$(aws_cli ec2 describe-route-tables --route-table-ids "$route_table" \
      --query "RouteTables[0].Routes[?DestinationCidrBlock=='0.0.0.0/0'] | [0]" --output json)
    assert_match '^vpce-' "$(jq -r '.VpcEndpointId // empty' <<< "$default_route")" "$subnet_id default route"
  done
  for subnet_id in $(aws_cli ec2 describe-subnets \
      --filters "Name=vpc-id,Values=$vpc_id" 'Name=tag:Name,Values=*firewallSubnet*' \
      --query 'Subnets[].SubnetId' --output text); do
    route_table=$(aws_cli ec2 describe-route-tables \
      --filters "Name=association.subnet-id,Values=$subnet_id" \
      --query 'RouteTables[0].RouteTableId' --output text)
    default_route=$(aws_cli ec2 describe-route-tables --route-table-ids "$route_table" \
      --query "RouteTables[0].Routes[?DestinationCidrBlock=='0.0.0.0/0'] | [0]" --output json)
    assert_not_empty "$(jq -r '.NatGatewayId // empty' <<< "$default_route")" "$subnet_id NAT route"
  done
  local public_route_tables return_route_count
  public_route_tables=$(aws_cli ec2 describe-route-tables \
    --filters "Name=vpc-id,Values=$vpc_id" 'Name=route.gateway-id,Values=igw-*' \
    --query 'RouteTables[].RouteTableId' --output text)
  return_route_count=$(aws_cli ec2 describe-route-tables --route-table-ids $public_route_tables \
    --query 'RouteTables[].Routes[?VpcEndpointId!=`null`][] | length(@)' --output text)
  [[ "$return_route_count" -ge 1 ]] || { echo "No symmetric firewall return routes found" >&2; return 1; }

  local probe result
  for probe in "$GATEWAY_RUNNER_ID" "$CONSOLE_RUNNER_ID"; do
    result=$(ssm_run "$probe" "if curl -sS --max-time 10 -o /dev/null https://example.com 2>/dev/null; then echo ALLOWED; else echo BLOCKED; fi" 60)
    assert_eq "BLOCKED" "$result" "example.com from $probe"
    result=$(ssm_run "$probe" "if curl -sS --max-time 10 -o /dev/null https://downloads.claude.ai 2>/dev/null; then echo ALLOWED; else echo BLOCKED; fi" 60)
    assert_eq "BLOCKED" "$result" "build-only domain from $probe"
    result=$(ssm_run "$probe" "code=\$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' https://login.microsoftonline.com 2>/dev/null || true); echo \${code:-000}" 60)
    [[ "$result" != "000" ]] || { echo "Allowed IdP was unreachable from $probe" >&2; return 1; }
  done

  # The build subnet has its own source-scoped allowlist.
  local allowed_url allowed_code
  for allowed_url in https://public.ecr.aws/v2/ https://downloads.claude.ai/ https://cdn.amazonlinux.com/; do
    allowed_code=$(ssm_run "$BUILD_RUNNER_ID" "code=\$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' '$allowed_url' 2>/dev/null || true); echo \${code:-000}" 60)
    [[ "$allowed_code" != "000" ]] || {
      echo "Build allowlist did not permit $allowed_url from $BUILD_RUNNER_ID" >&2
      return 1
    }
  done
  result=$(ssm_run "$BUILD_RUNNER_ID" "if curl -sS --max-time 10 -o /dev/null https://example.com 2>/dev/null; then echo ALLOWED; else echo BLOCKED; fi" 60)
  assert_eq "BLOCKED" "$result" "example.com from build probe"
}

test_database() {
  local cluster_json cluster_id platform
  cluster_json=$(aws_cli rds describe-db-clusters \
    --query 'DBClusters[?DatabaseName==`claude_gateway`] | [0]' --output json)
  cluster_id=$(jq -r '.DBClusterIdentifier // empty' <<< "$cluster_json")
  assert_not_empty "$cluster_id" "Aurora cluster ID"
  printf '%s' "$cluster_id" > "$ARTIFACT_DIR/cluster-id"
  platform=$(stack_output ClaudeGatewayKeysStack PlatformKeyArn)

  assert_eq "true" "$(jq -r '.DeletionProtection' <<< "$cluster_json")" "Aurora deletion protection"
  assert_eq "true" "$(jq -r '.StorageEncrypted' <<< "$cluster_json")" "Aurora storage encryption"
  assert_eq "$platform" "$(jq -r '.KmsKeyId' <<< "$cluster_json")" "Aurora KMS key"
  assert_eq "35" "$(jq -r '.BackupRetentionPeriod' <<< "$cluster_json")" "Aurora backup retention"
  assert_eq "0.5" "$(jq -r '.ServerlessV2ScalingConfiguration.MinCapacity' <<< "$cluster_json")" "Aurora min ACU"
  assert_eq "4" "$(jq -r '.ServerlessV2ScalingConfiguration.MaxCapacity' <<< "$cluster_json")" "Aurora max ACU"
  assert_eq "null" "$(jq -r '.ServerlessV2ScalingConfiguration.SecondsUntilAutoPause // "null"' <<< "$cluster_json")" "Aurora auto-pause"
  jq -e '.EnabledCloudwatchLogsExports | index("postgresql") != null' <<< "$cluster_json" >/dev/null
}

test_oidc_secret() {
  local arn
  arn=$(aws_cli secretsmanager describe-secret --secret-id "$OIDC_SECRET_ARN" \
    --query ARN --output text)
  assert_eq "$OIDC_SECRET_ARN" "$arn" "OIDC secret ARN"

  if grep -R -F "$OIDC_SECRET_VALUE" "$CDK_DIR/cdk.out" "$CDK_DIR/cdk.context.json" >/dev/null 2>&1; then
    echo "OIDC placeholder value leaked into CDK output or context" >&2
    return 1
  fi
  if [[ -f "$CDK_DIR/cdk.context.json" ]] && \
      jq -e 'has("oidcClientSecret")' "$CDK_DIR/cdk.context.json" >/dev/null; then
    echo "Legacy plaintext OIDC context key is present" >&2
    return 1
  fi
  # The gateway must reference the pre-created secret by ARN.
  local gateway_td secret_ref
  gateway_td=$(active_task_definition "$GATEWAY_SERVICE_ARN")
  secret_ref=$(aws_cli ecs describe-task-definition --task-definition "$gateway_td" \
    --query "taskDefinition.containerDefinitions[0].secrets[?name=='OIDC_CLIENT_SECRET'].valueFrom | [0]" \
    --output text)
  assert_eq "$OIDC_SECRET_ARN" "$secret_ref" "gateway OIDC_CLIENT_SECRET reference"
}

test_log_retention() {
  local audit all_groups expected name retention kms
  audit=$(stack_output ClaudeGatewayKeysStack AuditKeyArn)
  all_groups="$ARTIFACT_DIR/log-groups.json"
  aws_cli logs describe-log-groups --log-group-name-prefix /claude-gateway/ \
    --query 'logGroups[]' > "$all_groups"
  aws_cli logs describe-log-groups --log-group-name-prefix /aws/vendedlogs/claude-gateway/ \
    --query 'logGroups[]' > "$ARTIFACT_DIR/vended-log-groups.json"
  jq -s 'add' "$all_groups" "$ARTIFACT_DIR/vended-log-groups.json" > "$all_groups.tmp"
  mv "$all_groups.tmp" "$all_groups"

  local cluster_id rds_group
  cluster_id=$(cat "$ARTIFACT_DIR/cluster-id")
  rds_group=$(aws_cli logs describe-log-groups \
    --log-group-name-prefix "/aws/rds/cluster/$cluster_id/postgresql" \
    --query 'logGroups[0]' --output json)
  jq --argjson rds "$rds_group" '. + [$rds]' "$all_groups" > "$all_groups.tmp"
  mv "$all_groups.tmp" "$all_groups"

  expected="$ARTIFACT_DIR/expected-log-groups.txt"
  cat > "$expected" <<'EOF'
/claude-gateway/gateway 400
/claude-gateway/admin-console 400
/claude-gateway/lambda/gateway-url-fixer 90
/claude-gateway/lambda/gateway-url-fixer-provider 90
/claude-gateway/lambda/admin-console-url-fixer 90
/claude-gateway/lambda/admin-console-url-fixer-provider 90
/claude-gateway/lambda/image-builder 90
/claude-gateway/lambda/image-builder-provider 90
/claude-gateway/lambda/postgres-url-combiner 90
/claude-gateway/lambda/postgres-url-combiner-provider 90
/claude-gateway/lambda/vpn-tunnel-telemetry 90
/claude-gateway/lambda/rds-log-settings 90
/aws/vendedlogs/claude-gateway/site-to-site-vpn 400
/aws/vendedlogs/claude-gateway/network-firewall 400
EOF
  printf '/aws/rds/cluster/%s/postgresql 400\n' "$cluster_id" >> "$expected"

  while read -r name retention; do
    local group
    group=$(jq -c --arg name "$name" '.[] | select(.logGroupName == $name)' "$all_groups")
    assert_not_empty "$group" "log group $name"
    assert_eq "$retention" "$(jq -r '.retentionInDays' <<< "$group")" "$name retention"
    assert_eq "$audit" "$(jq -r '.kmsKeyId' <<< "$group")" "$name KMS key"
  done < "$expected"

  jq -e 'all(.[]; .retentionInDays != null and .kmsKeyId != null)' "$all_groups" >/dev/null
}

test_ecr() {
  local repo_names repo images
  repo_names=$(aws_cli cloudformation describe-stack-resources \
    --stack-name ClaudeGatewayBuildMachineStack \
    --query 'StackResources[?ResourceType==`AWS::ECR::Repository`].PhysicalResourceId' \
    --output text)
  assert_not_empty "$repo_names" "ECR repositories"
  printf '%s\n' "$repo_names" > "$ARTIFACT_DIR/ecr-repositories.txt"
  images=$(aws_cli ecr describe-repositories --repository-names $repo_names --output json)
  jq -e '(.repositories | length == 2) and all(.repositories[]; .imageScanningConfiguration.scanOnPush == true and .imageTagMutability == "IMMUTABLE")' \
    <<< "$images" >/dev/null

  local gateway_image console_image gateway_td console_td gateway_td_image console_td_image console_service
  gateway_image=$(stack_output ClaudeGatewayBuildMachineStack GatewayImageUri)
  console_image=$(stack_output ClaudeGatewayBuildMachineStack AdminConsoleImageUri)
  assert_match '@sha256:[a-f0-9]{64}$' "$gateway_image" "gateway image URI"
  assert_match '@sha256:[a-f0-9]{64}$' "$console_image" "console image URI"

  gateway_td=$(active_task_definition "$GATEWAY_SERVICE_ARN")
  gateway_td_image=$(aws_cli ecs describe-task-definition --task-definition "$gateway_td" \
    --query 'taskDefinition.containerDefinitions[0].image' --output text)
  assert_eq "$gateway_image" "$gateway_td_image" "gateway running image"

  console_service=$(find_service_by_stack ClaudeGatewayAdminConsoleStack)
  console_td=$(active_task_definition "$console_service")
  console_td_image=$(aws_cli ecs describe-task-definition --task-definition "$console_td" \
    --query 'taskDefinition.containerDefinitions[0].image' --output text)
  assert_eq "$console_image" "$console_td_image" "console running image"
}

# The URL fixers update each Express service right after creation. They
# must keep awsLogsConfiguration, or the services would log to a default
# group without the audit key or 400-day retention (PLAN 0.12).
test_service_log_configuration() {
  local console_service service expected td group
  console_service=$(find_service_by_stack ClaudeGatewayAdminConsoleStack)
  assert_not_empty "$console_service" "admin console service ARN"
  for pair in "$GATEWAY_SERVICE_ARN|/claude-gateway/gateway" "$console_service|/claude-gateway/admin-console"; do
    service=${pair%%|*}
    expected=${pair##*|}
    td=$(active_task_definition "$service")
    group=$(aws_cli ecs describe-task-definition --task-definition "$td" \
      --query 'taskDefinition.containerDefinitions[0].logConfiguration.options."awslogs-group"' \
      --output text)
    assert_eq "$expected" "$group" "${service##*/} log group"
  done
  # The fixer must also have replaced the placeholder URL.
  local env_url
  td=$(active_task_definition "$GATEWAY_SERVICE_ARN")
  env_url=$(aws_cli ecs describe-task-definition --task-definition "$td" \
    --query "taskDefinition.containerDefinitions[0].environment[?name=='GATEWAY_PUBLIC_URL'].value | [0]" \
    --output text)
  assert_eq "$GATEWAY_ENDPOINT" "$env_url" "GATEWAY_PUBLIC_URL"
}

decision_for() {
  jq -r --arg arn "$2" '.EvaluationResults[] | select(.EvalResourceName == $arn) | .EvalDecision' <<< "$1"
}

test_eu_residency() {
  local profiles required
  profiles=$(aws_cli bedrock list-inference-profiles --type-equals SYSTEM_DEFINED \
    --query 'inferenceProfileSummaries[].inferenceProfileId' --output json)
  for required in eu.anthropic.claude-opus-4-8 eu.anthropic.claude-sonnet-4-6 eu.anthropic.claude-haiku-4-5-20251001-v1:0; do
    jq -e --arg profile "$required" 'index($profile) != null' <<< "$profiles" >/dev/null
  done

  local gateway_td task_role
  gateway_td=$(active_task_definition "$GATEWAY_SERVICE_ARN")
  task_role=$(aws_cli ecs describe-task-definition --task-definition "$gateway_td" \
    --query 'taskDefinition.taskRoleArn' --output text)
  assert_not_empty "$task_role" "gateway task role"

  local home_profile non_eu_profile eu_fm non_eu_fm
  home_profile="arn:aws:bedrock:${AWS_REGION}:${ACCOUNT_ID}:inference-profile/eu.anthropic.claude-sonnet-4-6"
  non_eu_profile="arn:aws:bedrock:us-east-1:${ACCOUNT_ID}:inference-profile/us.anthropic.claude-sonnet-4-6"
  eu_fm="arn:aws:bedrock:eu-west-1::foundation-model/anthropic.claude-sonnet-4-6"
  non_eu_fm="arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-4-6"

  local result
  result=$(aws_cli iam simulate-principal-policy --policy-source-arn "$task_role" \
    --action-names bedrock:InvokeModel \
    --resource-arns "$home_profile" "$eu_fm" --output json)
  assert_eq "allowed" "$(decision_for "$result" "$home_profile")" "EU profile simulation"
  assert_eq "allowed" "$(decision_for "$result" "$eu_fm")" "EU foundation model simulation"

  result=$(aws_cli iam simulate-principal-policy --policy-source-arn "$task_role" \
    --action-names bedrock:InvokeModel \
    --resource-arns "$non_eu_profile" "$non_eu_fm" --output json)
  assert_eq "explicitDeny" "$(decision_for "$result" "$non_eu_profile")" "US profile simulation"
  assert_eq "explicitDeny" "$(decision_for "$result" "$non_eu_fm")" "US foundation model simulation"

  if [[ -n "${BOOTSTRAP_BUCKET:-}" ]]; then
    local location
    location=$(aws_cli s3api get-bucket-location --bucket "$BOOTSTRAP_BUCKET" \
      --query 'LocationConstraint' --output text)
    assert_eq "$AWS_REGION" "$location" "bootstrap bucket region"
  fi
}

# Poll a CloudWatch alarm until it reaches the wanted state. With a
# since-epoch argument, the state change must also be newer than that
# moment, so an alarm that was already in that state cannot satisfy it.
wait_for_alarm_state() {
  local alarm_name="$1"
  local wanted="$2"
  local timeout_seconds="$3"
  local since_epoch="${4:-0}"
  local elapsed=0 alarm state updated updated_epoch
  while (( elapsed < timeout_seconds )); do
    alarm=$(aws_cli cloudwatch describe-alarms --alarm-names "$alarm_name" \
      --query 'MetricAlarms[0].[StateValue,StateUpdatedTimestamp]' --output text)
    state=$(awk '{print $1}' <<< "$alarm")
    updated=$(awk '{print $2}' <<< "$alarm")
    updated_epoch=$(date -u -d "$updated" +%s 2>/dev/null || echo 0)
    if [[ "$state" == "$wanted" && "$updated_epoch" -ge "$since_epoch" ]]; then
      return 0
    fi
    sleep 30
    elapsed=$((elapsed + 30))
  done
  printf 'Alarm %s did not reach %s after %s (last state %s at %s)\n' \
    "$alarm_name" "$wanted" "$since_epoch" "$state" "$updated" >&2
  return 1
}

wait_for_both_tunnels_up() {
  local timeout_seconds="${1:-600}"
  local elapsed=0 vpn_json
  while (( elapsed < timeout_seconds )); do
    vpn_json=$(aws_cli ec2 describe-vpn-connections --vpn-connection-ids "$VPN_CONNECTION_ID")
    if jq -e 'all(.VpnConnections[0].VgwTelemetry[]; .Status == "UP" and .AcceptedRouteCount >= 1)' \
        <<< "$vpn_json" >/dev/null; then
      return 0
    fi
    sleep 15
    elapsed=$((elapsed + 15))
  done
  echo "Both VPN tunnels did not return to UP with BGP routes" >&2
  return 1
}

test_vpn() {
  local vpn_json
  vpn_json=$(aws_cli ec2 describe-vpn-connections --vpn-connection-ids "$VPN_CONNECTION_ID")
  printf '%s\n' "$vpn_json" > "$ARTIFACT_DIR/vpn-connection.json"
  # IKEv2 only: the version list must be exactly ["ikev2"], not merely
  # contain it.
  jq -e 'all(.VpnConnections[0].Options.TunnelOptions[]; (.IkeVersions | map(.Value)) == ["ikev2"])' <<< "$vpn_json" >/dev/null
  jq -e 'all(.VpnConnections[0].VgwTelemetry[]; .Status == "UP" and .AcceptedRouteCount >= 1)' <<< "$vpn_json" >/dev/null

  local streams
  streams=$(aws_cli logs describe-log-streams \
    --log-group-name /aws/vendedlogs/claude-gateway/site-to-site-vpn \
    --order-by LastEventTime --descending --limit 3 \
    --query 'logStreams | length(@)' --output text)
  [[ "$streams" -ge 1 ]] || { echo "No VPN tunnel log streams found" >&2; return 1; }

  local alarms
  alarms=$(aws_cli cloudwatch describe-alarms \
    --query 'MetricAlarms[?Namespace==`AWS/VPN` && MetricName==`TunnelState`]')
  jq -e --arg vpn "$VPN_CONNECTION_ID" '
    [.[] | select(any(.Dimensions[]; .Name == "VpnId" and .Value == $vpn))] | length == 2
  ' <<< "$alarms" >/dev/null

  # The strongSwan conn aws-tunnel-2 was configured from TunnelOptions[1]
  # (configure_customer_gateway). Use that same outside IP for the alarm;
  # VgwTelemetry is not guaranteed to be in the same order.
  local outside2 alarm_name
  outside2=$(jq -r '.VpnConnections[0].Options.TunnelOptions[1].OutsideIpAddress' <<< "$vpn_json")
  assert_not_empty "$outside2" "tunnel 2 outside IP"
  alarm_name=$(jq -r --arg ip "$outside2" '
    .[] | select(any(.Dimensions[]; .Name == "TunnelIpAddress" and .Value == $ip)) | .AlarmName
  ' <<< "$alarms" | head -n 1)
  assert_not_empty "$alarm_name" "tunnel 2 alarm"

  # The alarm treats missing data as breaching and was in ALARM while the
  # tunnels were down during the deploy. Wait for OK first so that a stale
  # ALARM cannot pass the test.
  log "Waiting for the tunnel 2 alarm to be OK before the failover test"
  wait_for_alarm_state "$alarm_name" OK 1500

  # startupAction=start and DPD restart make AWS re-initiate a tunnel that
  # is only taken down with `ipsec down`. Drop all traffic to and from the
  # tunnel 2 endpoint so it stays down for the alarm's 3 x 5-minute window.
  local hold_down release down_at
  hold_down="iptables -I INPUT -s ${outside2} -j DROP && iptables -I OUTPUT -d ${outside2} -j DROP && (ipsec down aws-tunnel-2 || true)"
  release="iptables -D INPUT -s ${outside2} -j DROP || true; iptables -D OUTPUT -d ${outside2} -j DROP || true; ipsec up aws-tunnel-2 || true"
  start_readyz_loop "$GATEWAY_ENDPOINT"
  down_at=$(date -u +%s)
  log "Holding customer tunnel 2 ($outside2) down for the failover test"
  ssm_run "$TEST_INSTANCE_ID" "$hold_down" 60 >/dev/null

  if ! wait_for_alarm_state "$alarm_name" ALARM 2400 "$down_at"; then
    ssm_run "$TEST_INSTANCE_ID" "$release" 90 >/dev/null || true
    stop_readyz_loop >/dev/null || true
    return 1
  fi

  log "Restoring customer tunnel 2"
  local restored_at
  restored_at=$(date -u +%s)
  ssm_run "$TEST_INSTANCE_ID" "$release" 90 >/dev/null
  wait_for_both_tunnels_up 900

  local readyz_log
  readyz_log=$(stop_readyz_loop)
  printf '%s\n' "$readyz_log" > "$ARTIFACT_DIR/vpn-failover-readyz.txt"
  assert_readyz_log_clean "$ARTIFACT_DIR/vpn-failover-readyz.txt" "VPN failover"

  # The alarm must recover after the tunnel returns.
  wait_for_alarm_state "$alarm_name" OK 1200 "$restored_at"
}

test_ha_failover() {
  local service cluster service_name tasks task_count az_count
  service=$(aws_cli ecs describe-services --services "$GATEWAY_SERVICE_ARN")
  assert_eq "2" "$(jq -r '.services[0].desiredCount' <<< "$service")" "HA desired count"
  assert_eq "2" "$(jq -r '.services[0].runningCount' <<< "$service")" "HA running count"
  cluster=$(jq -r '.services[0].clusterArn' <<< "$service")
  service_name=$(jq -r '.services[0].serviceName' <<< "$service")
  tasks=$(aws_cli ecs list-tasks --cluster "$cluster" --service-name "$service_name" \
    --query 'taskArns[]' --output text)
  task_count=$(wc -w <<< "$tasks" | tr -d ' ')
  assert_eq "2" "$task_count" "HA task count"
  az_count=$(aws_cli ecs describe-tasks --cluster "$cluster" --tasks $tasks \
    --query 'tasks[].availabilityZone' --output text | tr '\t' '\n' | sort -u | wc -l | tr -d ' ')
  assert_eq "2" "$az_count" "HA AZ spread"

  start_readyz_loop "$GATEWAY_ENDPOINT"
  local victim
  victim=$(awk '{print $1}' <<< "$tasks")
  aws_cli ecs stop-task --cluster "$cluster" --task "$victim" \
    --reason "Section 0 live failover test" >/dev/null

  local elapsed=0 new_tasks new_count new_az_count running_count
  while (( elapsed < 600 )); do
    new_tasks=$(aws_cli ecs list-tasks --cluster "$cluster" --service-name "$service_name" \
      --desired-status RUNNING --query 'taskArns[]' --output text)
    new_count=$(wc -w <<< "$new_tasks" | tr -d ' ')
    running_count=0
    if [[ "$new_count" -eq 2 && "$new_tasks" != *"$victim"* ]]; then
      # A listed replacement may still be PROVISIONING; require both tasks
      # to be RUNNING before ending the readiness sampling.
      # shellcheck disable=SC2086
      running_count=$(aws_cli ecs describe-tasks --cluster "$cluster" --tasks $new_tasks \
        --query "length(tasks[?lastStatus=='RUNNING'])" --output text)
      [[ "$running_count" -eq 2 ]] && break
    fi
    sleep 15
    elapsed=$((elapsed + 15))
  done
  [[ "$running_count" -eq 2 && "$new_tasks" != *"$victim"* ]] || {
    echo "ECS did not replace the stopped task with a running one" >&2; return 1;
  }
  # Keep sampling while the ALB registers the replacement and passes its
  # health checks, so a gap during target registration is caught.
  sleep 60
  new_az_count=$(aws_cli ecs describe-tasks --cluster "$cluster" --tasks $new_tasks \
    --query 'tasks[].availabilityZone' --output text | tr '\t' '\n' | sort -u | wc -l | tr -d ' ')
  assert_eq "2" "$new_az_count" "replacement AZ spread"

  local readyz_log
  readyz_log=$(stop_readyz_loop)
  printf '%s\n' "$readyz_log" > "$ARTIFACT_DIR/ha-failover-readyz.txt"
  assert_readyz_log_clean "$ARTIFACT_DIR/ha-failover-readyz.txt" "HA task failover"
}

test_private_build_machine() {
  local observations="$ARTIFACT_DIR/build-instance-observations.jsonl"
  [[ -s "$observations" ]] || { echo "Build instance was not observed during deploy" >&2; return 1; }
  local vpc_id build_subnets
  vpc_id=$(network_vpc_id)
  build_subnets=$(aws_cli ec2 describe-subnets \
    --filters "Name=vpc-id,Values=$vpc_id" 'Name=tag:Name,Values=*buildSubnet*' \
    --query 'Subnets[].SubnetId' --output json)
  while read -r instance_id subnet_id public_ip; do
    assert_not_empty "$instance_id" "build instance ID"
    jq -e --arg subnet "$subnet_id" 'index($subnet) != null' <<< "$build_subnets" >/dev/null || {
      echo "Build instance $instance_id used non-build subnet $subnet_id" >&2; return 1;
    }
    [[ -z "$public_ip" || "$public_ip" == "None" ]] || {
      echo "Build instance $instance_id had public IP $public_ip" >&2; return 1;
    }
  done < <(jq -r '[.InstanceId, .SubnetId, (.PublicIpAddress // "None")] | @tsv' "$observations" | sort -u)

  local instance_id state
  local describe_error
  while read -r instance_id; do
    if state=$(aws_cli ec2 describe-instances --instance-ids "$instance_id" \
        --query 'Reservations[0].Instances[0].State.Name' --output text 2>"$ARTIFACT_DIR/describe-build.err"); then
      :
    else
      describe_error=$(cat "$ARTIFACT_DIR/describe-build.err")
      # Terminated instances drop out of DescribeInstances after about an
      # hour; NotFound therefore means terminated, not a failure.
      if [[ "$describe_error" == *InvalidInstanceID.NotFound* ]]; then
        state=terminated
      else
        echo "Could not describe build instance $instance_id: $describe_error" >&2
        return 1
      fi
    fi
    [[ "$state" == "terminated" || "$state" == "shutting-down" ]] || {
      echo "Build instance $instance_id was not terminated (state=$state)" >&2; return 1;
    }
  done < <(jq -r '.InstanceId' "$observations" | sort -u)

  local long_lived
  long_lived=$(aws_cli cloudformation describe-stack-resources \
    --stack-name ClaudeGatewayBuildMachineStack \
    --query 'StackResources[?ResourceType==`AWS::EC2::Instance`].PhysicalResourceId' --output text)
  [[ -z "$long_lived" || "$long_lived" == "None" ]] || {
    echo "BuildMachineStack contains a long-lived EC2 instance: $long_lived" >&2; return 1;
  }
}

test_post_rebuild() {
  # trigger_rebuild records the gateway image URI and the build instances
  # observed before the redeploy. The rebuild marker changes the gateway
  # source hash, so a real rebuild must produce a new digest on a new
  # build instance.
  local before_image after_image new_instances
  before_image=$(cat "$ARTIFACT_DIR/pre-rebuild-gateway-image.txt")
  after_image=$(stack_output ClaudeGatewayBuildMachineStack GatewayImageUri)
  assert_not_empty "$before_image" "pre-rebuild gateway image"
  [[ "$after_image" != "$before_image" ]] || {
    echo "Gateway image digest did not change after the rebuild: $after_image" >&2; return 1;
  }
  new_instances=$(comm -13 "$ARTIFACT_DIR/pre-rebuild-build-instances.txt" \
    <(jq -r '.InstanceId' "$ARTIFACT_DIR/build-instance-observations.jsonl" | sort -u))
  assert_not_empty "$new_instances" "build instance launched by the rebuild"

  local health
  health=$(ssm_run "$TEST_INSTANCE_ID" "printf 'gateway_ready='; curl -sS -o /dev/null -w '%{http_code}' --max-time 10 '$GATEWAY_ENDPOINT/readyz'; printf '\\nconsole_health='; curl -sS -o /dev/null -w '%{http_code}' --max-time 10 '$CONSOLE_ENDPOINT/healthz'; printf '\\n'" 90)
  assert_contains "$health" "gateway_ready=200" "post-rebuild gateway"
  assert_contains "$health" "console_health=200" "post-rebuild console"
  test_ecr
  test_private_build_machine
  [[ -z "${REBUILD_MARKER:-}" || ! -e "$REBUILD_MARKER" ]] || {
    echo "Temporary rebuild marker still exists: $REBUILD_MARKER" >&2; return 1;
  }
}
