#!/usr/bin/env bash
# Temporary in-VPC probe instances. Sourced by run.sh; uses lib.sh helpers.

create_test_runner_identity() {
  TEST_RUNNER_ROLE_NAME="Section0LiveTest-${RUN_ID}"
  TEST_RUNNER_PROFILE_NAME="$TEST_RUNNER_ROLE_NAME"

  local trust_policy
  trust_policy=$(jq -n '{
    Version: "2012-10-17",
    Statement: [{
      Effect: "Allow",
      Principal: {Service: "ec2.amazonaws.com"},
      Action: "sts:AssumeRole"
    }]
  }')

  aws_cli iam create-role \
    --role-name "$TEST_RUNNER_ROLE_NAME" \
    --assume-role-policy-document "$trust_policy" \
    --tags "Key=Section0LiveTest,Value=$RUN_ID" >/dev/null
  aws_cli iam attach-role-policy \
    --role-name "$TEST_RUNNER_ROLE_NAME" \
    --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
  aws_cli iam create-instance-profile \
    --instance-profile-name "$TEST_RUNNER_PROFILE_NAME" \
    --tags "Key=Section0LiveTest,Value=$RUN_ID" >/dev/null
  aws_cli iam add-role-to-instance-profile \
    --instance-profile-name "$TEST_RUNNER_PROFILE_NAME" \
    --role-name "$TEST_RUNNER_ROLE_NAME"
  aws_cli iam wait instance-profile-exists \
    --instance-profile-name "$TEST_RUNNER_PROFILE_NAME"
  # IAM instance-profile propagation is eventually consistent; the launches
  # retry on the resulting InvalidParameterValue errors.
  save_state
  log "Created test runner identity $TEST_RUNNER_ROLE_NAME"
}

latest_al2023_ami() {
  aws_cli ssm get-parameter \
    --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 \
    --query 'Parameter.Value' --output text
}

launch_probe_instance() {
  local subnet_id="$1"
  local name="$2"
  local ami_id instance_id
  ami_id=$(latest_al2023_ami)
  # The instance profile was created moments ago; RunInstances rejects it
  # until IAM has propagated it, so retry rather than rely on a fixed sleep.
  instance_id=$(retry 8 10 aws_cli ec2 run-instances \
    --image-id "$ami_id" \
    --instance-type t3.micro \
    --subnet-id "$subnet_id" \
    --security-group-ids "$TEST_RUNNER_SG_ID" \
    --iam-instance-profile "Name=$TEST_RUNNER_PROFILE_NAME" \
    --no-associate-public-ip-address \
    --metadata-options 'HttpTokens=required,HttpEndpoint=enabled' \
    --block-device-mappings 'DeviceName=/dev/xvda,Ebs={VolumeSize=8,VolumeType=gp3,DeleteOnTermination=true}' \
    --tag-specifications \
      "ResourceType=instance,Tags=[{Key=Name,Value=$name},{Key=Section0LiveTest,Value=$RUN_ID}]" \
      "ResourceType=volume,Tags=[{Key=Name,Value=$name},{Key=Section0LiveTest,Value=$RUN_ID}]" \
    --query 'Instances[0].InstanceId' --output text)
  aws_cli ec2 wait instance-running --instance-ids "$instance_id"
  wait_for_ssm "$instance_id" 420
  printf '%s' "$instance_id"
}

create_test_runners() {
  local vpc_id gateway_subnet console_subnet
  vpc_id=$(aws_cli ec2 describe-vpcs \
    --filters "Name=tag:aws:cloudformation:stack-name,Values=ClaudeGatewayNetworkStack" \
    --query 'Vpcs[0].VpcId' --output text)
  assert_not_empty "$vpc_id" "network VPC ID"

  TEST_RUNNER_SG_ID=$(aws_cli ec2 create-security-group \
    --group-name "section0-live-${RUN_ID}-probes" \
    --description "Section 0 live test probes; no inbound access" \
    --vpc-id "$vpc_id" \
    --tag-specifications "ResourceType=security-group,Tags=[{Key=Name,Value=section0-live-${RUN_ID}-probes},{Key=Section0LiveTest,Value=$RUN_ID}]" \
    --query 'GroupId' --output text)

  gateway_subnet=$(aws_cli ec2 describe-subnets \
    --filters "Name=vpc-id,Values=$vpc_id" 'Name=tag:Name,Values=*privateSubnet*' \
    --query 'Subnets | sort_by(@, &AvailabilityZone)[0].SubnetId' --output text)
  console_subnet=$(aws_cli ec2 describe-subnets \
    --filters "Name=vpc-id,Values=$vpc_id" 'Name=tag:Name,Values=*admin-consoleSubnet*' \
    --query 'Subnets | sort_by(@, &AvailabilityZone)[0].SubnetId' --output text)
  local build_subnet
  build_subnet=$(aws_cli ec2 describe-subnets \
    --filters "Name=vpc-id,Values=$vpc_id" 'Name=tag:Name,Values=*buildSubnet*' \
    --query 'Subnets | sort_by(@, &AvailabilityZone)[0].SubnetId' --output text)
  assert_not_empty "$gateway_subnet" "gateway probe subnet"
  assert_not_empty "$console_subnet" "console probe subnet"
  assert_not_empty "$build_subnet" "build probe subnet"

  log "Launching gateway-subnet probe in $gateway_subnet"
  GATEWAY_RUNNER_ID=$(launch_probe_instance "$gateway_subnet" "section0-live-${RUN_ID}-gateway-probe")
  log "Launching console-subnet probe in $console_subnet"
  CONSOLE_RUNNER_ID=$(launch_probe_instance "$console_subnet" "section0-live-${RUN_ID}-console-probe")
  log "Launching build-subnet probe in $build_subnet"
  BUILD_RUNNER_ID=$(launch_probe_instance "$build_subnet" "section0-live-${RUN_ID}-build-probe")
  save_state
  log "Probes online: $GATEWAY_RUNNER_ID $CONSOLE_RUNNER_ID $BUILD_RUNNER_ID"
}
