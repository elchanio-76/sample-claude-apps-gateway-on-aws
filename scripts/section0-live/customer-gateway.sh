#!/usr/bin/env bash
# Disposable strongSwan/FRR far end for the two AWS Site-to-Site VPN tunnels.
# Sourced by run.sh; uses lib.sh helpers.

create_customer_gateway() {
  ON_PREM_CIDR="10.250.0.0/24"
  CUSTOMER_ASN=65000

  local ubuntu_ami
  ubuntu_ami=$(aws_cli ssm get-parameter \
    --name /aws/service/canonical/ubuntu/server/22.04/stable/current/amd64/hvm/ebs-gp2/ami-id \
    --query 'Parameter.Value' --output text)

  TEST_VPC_ID=$(aws_cli ec2 create-vpc \
    --cidr-block "$ON_PREM_CIDR" \
    --tag-specifications "ResourceType=vpc,Tags=[{Key=Name,Value=section0-live-${RUN_ID}-customer},{Key=Section0LiveTest,Value=$RUN_ID}]" \
    --query 'Vpc.VpcId' --output text)
  save_state
  TEST_SUBNET_ID=$(aws_cli ec2 create-subnet \
    --vpc-id "$TEST_VPC_ID" \
    --cidr-block "$ON_PREM_CIDR" \
    --availability-zone "${AWS_REGION}a" \
    --tag-specifications "ResourceType=subnet,Tags=[{Key=Name,Value=section0-live-${RUN_ID}-customer},{Key=Section0LiveTest,Value=$RUN_ID}]" \
    --query 'Subnet.SubnetId' --output text)
  TEST_IGW_ID=$(aws_cli ec2 create-internet-gateway \
    --tag-specifications "ResourceType=internet-gateway,Tags=[{Key=Name,Value=section0-live-${RUN_ID}-customer},{Key=Section0LiveTest,Value=$RUN_ID}]" \
    --query 'InternetGateway.InternetGatewayId' --output text)
  aws_cli ec2 attach-internet-gateway \
    --internet-gateway-id "$TEST_IGW_ID" --vpc-id "$TEST_VPC_ID"
  TEST_ROUTE_TABLE_ID=$(aws_cli ec2 create-route-table \
    --vpc-id "$TEST_VPC_ID" \
    --tag-specifications "ResourceType=route-table,Tags=[{Key=Name,Value=section0-live-${RUN_ID}-customer},{Key=Section0LiveTest,Value=$RUN_ID}]" \
    --query 'RouteTable.RouteTableId' --output text)
  aws_cli ec2 create-route \
    --route-table-id "$TEST_ROUTE_TABLE_ID" \
    --destination-cidr-block 0.0.0.0/0 --gateway-id "$TEST_IGW_ID" >/dev/null
  aws_cli ec2 associate-route-table \
    --route-table-id "$TEST_ROUTE_TABLE_ID" --subnet-id "$TEST_SUBNET_ID" >/dev/null

  TEST_SG_ID=$(aws_cli ec2 create-security-group \
    --group-name "section0-live-${RUN_ID}-customer" \
    --description "Temporary strongSwan customer gateway for Section 0 live test" \
    --vpc-id "$TEST_VPC_ID" \
    --tag-specifications "ResourceType=security-group,Tags=[{Key=Name,Value=section0-live-${RUN_ID}-customer},{Key=Section0LiveTest,Value=$RUN_ID}]" \
    --query 'GroupId' --output text)
  save_state

  TEST_KEY_FILE="$ARTIFACT_DIR/customer-gateway-key"
  TEST_KEY_NAME="section0-live-${RUN_ID}-customer"
  ssh-keygen -q -t ed25519 -N '' -f "$TEST_KEY_FILE"
  aws_cli ec2 import-key-pair \
    --key-name "$TEST_KEY_NAME" \
    --public-key-material "fileb://${TEST_KEY_FILE}.pub" \
    --tag-specifications "ResourceType=key-pair,Tags=[{Key=Section0LiveTest,Value=$RUN_ID}]" >/dev/null
  save_state

  local user_data
  user_data="$ARTIFACT_DIR/customer-gateway-user-data.sh"
  cat > "$user_data" <<'EOF'
#!/bin/bash
set -euxo pipefail
export DEBIAN_FRONTEND=noninteractive
# The instance has no public IP until the runner associates the Elastic
# IP after instance-running, and cloud-init can reach this script first.
# Wait for Internet access instead of failing the first apt-get.
for attempt in $(seq 1 60); do
  if curl -sS --max-time 5 -o /dev/null http://archive.ubuntu.com/ubuntu/; then
    break
  fi
  sleep 10
done
apt-get -o Acquire::Retries=5 update
# awscli and jq are used by the configuration script to fetch the PSKs.
apt-get -o Acquire::Retries=5 install -y strongswan frr jq awscli
systemctl enable strongswan-starter frr
EOF

  TEST_INSTANCE_ID=$(retry 8 10 aws_cli ec2 run-instances \
    --image-id "$ubuntu_ami" \
    --instance-type t3.micro \
    --private-ip-address 10.250.0.10 \
    --subnet-id "$TEST_SUBNET_ID" \
    --security-group-ids "$TEST_SG_ID" \
    --key-name "$TEST_KEY_NAME" \
    --iam-instance-profile "Name=$TEST_RUNNER_PROFILE_NAME" \
    --no-associate-public-ip-address \
    --metadata-options 'HttpTokens=required,HttpEndpoint=enabled' \
    --user-data "file://$user_data" \
    --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeSize=8,VolumeType=gp3,DeleteOnTermination=true}' \
    --tag-specifications \
      "ResourceType=instance,Tags=[{Key=Name,Value=section0-live-${RUN_ID}-customer},{Key=Section0LiveTest,Value=$RUN_ID}]" \
      "ResourceType=volume,Tags=[{Key=Name,Value=section0-live-${RUN_ID}-customer},{Key=Section0LiveTest,Value=$RUN_ID}]" \
    --query 'Instances[0].InstanceId' --output text)

  TEST_EIP_ALLOCATION_ID=$(aws_cli ec2 allocate-address \
    --domain vpc \
    --tag-specifications "ResourceType=elastic-ip,Tags=[{Key=Name,Value=section0-live-${RUN_ID}-customer},{Key=Section0LiveTest,Value=$RUN_ID}]" \
    --query 'AllocationId' --output text)
  save_state
  aws_cli ec2 wait instance-running --instance-ids "$TEST_INSTANCE_ID"
  aws_cli ec2 associate-address \
    --allocation-id "$TEST_EIP_ALLOCATION_ID" \
    --instance-id "$TEST_INSTANCE_ID" >/dev/null
  CUSTOMER_GATEWAY_IP=$(aws_cli ec2 describe-addresses \
    --allocation-ids "$TEST_EIP_ALLOCATION_ID" \
    --query 'Addresses[0].PublicIp' --output text)

  save_state
  wait_for_ssm "$TEST_INSTANCE_ID" 600
  if ! ssm_run "$TEST_INSTANCE_ID" 'cloud-init status --wait' 900 >/dev/null; then
    warn "Customer gateway cloud-init failed; collecting log"
    ssm_run "$TEST_INSTANCE_ID" 'tail -n 200 /var/log/cloud-init-output.log; dpkg -l | grep -E "strongswan|frr" || true' 120 >&2 || true
    return 1
  fi
  ssm_run "$TEST_INSTANCE_ID" 'dpkg -s strongswan frr jq awscli >/dev/null' 60 >/dev/null
  log "Customer gateway fixture ready at $CUSTOMER_GATEWAY_IP"
}

configure_customer_gateway() {
  [[ -n "${VPN_CONNECTION_ID:-}" ]] || die "VPN_CONNECTION_ID is not set"

  local vpn_json tunnel1 tunnel2 outside1 outside2 inside1 inside2 psk1 psk2
  vpn_json=$(aws_cli ec2 describe-vpn-connections --vpn-connection-ids "$VPN_CONNECTION_ID")
  tunnel1=$(jq -c '.VpnConnections[0].Options.TunnelOptions[0]' <<< "$vpn_json")
  tunnel2=$(jq -c '.VpnConnections[0].Options.TunnelOptions[1]' <<< "$vpn_json")
  outside1=$(jq -r '.OutsideIpAddress' <<< "$tunnel1")
  outside2=$(jq -r '.OutsideIpAddress' <<< "$tunnel2")
  inside1=$(jq -r '.TunnelInsideCidr' <<< "$tunnel1")
  inside2=$(jq -r '.TunnelInsideCidr' <<< "$tunnel2")

  # TunnelInsideCidr is a /30. AWS (the virtual private gateway) takes the
  # first usable address and the customer gateway the second, as in the
  # VPN's downloadable configuration. Swapping them keeps BGP from ever
  # establishing.
  local cidr1_base cidr2_base local_inside1 local_inside2 peer_inside1 peer_inside2
  cidr1_base=${inside1%/*}
  cidr2_base=${inside2%/*}
  local_inside1=$(python3 - "$cidr1_base" <<'PY'
import ipaddress, sys
print(ipaddress.ip_network(sys.argv[1] + '/30')[2])
PY
)
  peer_inside1=$(python3 - "$cidr1_base" <<'PY'
import ipaddress, sys
print(ipaddress.ip_network(sys.argv[1] + '/30')[1])
PY
)
  local_inside2=$(python3 - "$cidr2_base" <<'PY'
import ipaddress, sys
print(ipaddress.ip_network(sys.argv[1] + '/30')[2])
PY
)
  peer_inside2=$(python3 - "$cidr2_base" <<'PY'
import ipaddress, sys
print(ipaddress.ip_network(sys.argv[1] + '/30')[1])
PY
)

  local psk_arn1 psk_arn2 platform_key psk_policy
  psk_arn1=$(stack_output ClaudeGatewayConnectivityStack Tunnel1PreSharedKeySecretArn)
  psk_arn2=$(stack_output ClaudeGatewayConnectivityStack Tunnel2PreSharedKeySecretArn)
  platform_key=$(stack_output ClaudeGatewayKeysStack PlatformKeyArn)
  assert_not_empty "$psk_arn1" "tunnel 1 PSK secret ARN"
  assert_not_empty "$psk_arn2" "tunnel 2 PSK secret ARN"
  psk_policy=$(jq -n --arg psk1 "$psk_arn1" --arg psk2 "$psk_arn2" --arg key "$platform_key" '{
    Version: "2012-10-17",
    Statement: [
      {Effect: "Allow", Action: "secretsmanager:GetSecretValue", Resource: [$psk1, $psk2]},
      {Effect: "Allow", Action: "kms:Decrypt", Resource: $key},
      {Effect: "Allow", Action: "ec2:DescribeVpnConnections", Resource: "*"}
    ]
  }')
  aws_cli iam put-role-policy \
    --role-name "$TEST_RUNNER_ROLE_NAME" \
    --policy-name "Section0LivePskRead-${RUN_ID}" \
    --policy-document "$psk_policy"

  # Open IKE/NAT-T only to the two AWS tunnel outside addresses. The fixture
  # starts closed; the addresses are not known until the VPN exists.
  local aws_ip
  for aws_ip in "$outside1" "$outside2"; do
    aws_cli ec2 authorize-security-group-ingress \
      --group-id "$TEST_SG_ID" --protocol udp --port 500 \
      --cidr "$aws_ip/32" >/dev/null 2>&1 || true
    aws_cli ec2 authorize-security-group-ingress \
      --group-id "$TEST_SG_ID" --protocol udp --port 4500 \
      --cidr "$aws_ip/32" >/dev/null 2>&1 || true
  done

  # The command is sent directly to SSM. It contains only the PSK secret ARNs;
  # the instance retrieves the values at runtime, so the PSKs themselves are
  # not stored in SSM command history. The temporary IAM policy is removed
  # after configuration.
  local remote_config
  remote_config=$(cat <<EOF
set -euo pipefail
# Ubuntu's strongswan-starter reads /etc/ipsec.conf and /etc/ipsec.secrets.
cat > /etc/ipsec.conf <<'IPSEC'
config setup
  charondebug="ike 1, knl 1, cfg 1"

conn %default
  keyexchange=ikev2
  ike=aes256gcm16-sha384-ecp384!
  esp=aes256gcm16-sha384-ecp384!
  authby=psk
  mobike=no
  dpdaction=restart
  dpddelay=30s
  keyingtries=%forever
  left=%defaultroute
  leftid=${CUSTOMER_GATEWAY_IP}
  leftsubnet=0.0.0.0/0
  rightsubnet=0.0.0.0/0
  auto=start

conn aws-tunnel-1
  right=${outside1}
  rightid=${outside1}
  mark=1
  leftupdown=/etc/ipsec.d/vti1-updown.sh

conn aws-tunnel-2
  right=${outside2}
  rightid=${outside2}
  mark=2
  leftupdown=/etc/ipsec.d/vti2-updown.sh
IPSEC
# With 0.0.0.0/0 traffic selectors, strongSwan's default install_routes
# puts a default route in table 220, which is consulted before the main
# table and would send all traffic (SSM included) into the tunnels. The
# VTI interfaces and FRR own the routing instead.
cat > /etc/strongswan.d/charon-section0.conf <<'CHARON'
charon {
  install_routes = no
}
CHARON

# The inline PSK-read policy was attached moments ago; retry while IAM
# propagates.
fetch_secret() {
  local arn="\$1" value="" attempt
  for attempt in \$(seq 1 12); do
    if value=\$(aws secretsmanager get-secret-value --region ${AWS_REGION} --secret-id "\$arn" \
        --query SecretString --output text 2>/dev/null | jq -r '.preSharedKey'); then
      if [[ -n "\$value" && "\$value" != "null" ]]; then
        printf '%s' "\$value"
        return 0
      fi
    fi
    sleep 10
  done
  return 1
}
S1=\$(fetch_secret '${psk_arn1}') || { echo "Failed to read tunnel 1 PSK secret" >&2; exit 1; }
S2=\$(fetch_secret '${psk_arn2}') || { echo "Failed to read tunnel 2 PSK secret" >&2; exit 1; }
# The Tunnel1/Tunnel2 secrets follow the template's tunnel order, which is
# not guaranteed to match DescribeVpnConnections' TunnelOptions order.
# Match each secret to the outside IP whose deployed PSK it equals; this
# also proves the operator copies match what the VPN uses.
VPN_JSON=\$(aws ec2 describe-vpn-connections --region ${AWS_REGION} --vpn-connection-ids ${VPN_CONNECTION_ID} --output json)
WANT1=\$(jq -r --arg ip '${outside1}' '.VpnConnections[0].Options.TunnelOptions[] | select(.OutsideIpAddress == \$ip) | .PreSharedKey // empty' <<< "\$VPN_JSON")
WANT2=\$(jq -r --arg ip '${outside2}' '.VpnConnections[0].Options.TunnelOptions[] | select(.OutsideIpAddress == \$ip) | .PreSharedKey // empty' <<< "\$VPN_JSON")
unset VPN_JSON
if [[ -z "\$WANT1" || -z "\$WANT2" ]]; then
  echo "DescribeVpnConnections did not return tunnel PSKs; using template order" >&2
  PSK1="\$S1"; PSK2="\$S2"
elif [[ "\$S1" == "\$WANT1" && "\$S2" == "\$WANT2" ]]; then
  PSK1="\$S1"; PSK2="\$S2"
elif [[ "\$S1" == "\$WANT2" && "\$S2" == "\$WANT1" ]]; then
  PSK1="\$S2"; PSK2="\$S1"
else
  echo "The PSK secrets do not match the deployed VPN tunnels" >&2
  exit 1
fi
unset S1 S2 WANT1 WANT2
cat > /etc/ipsec.secrets <<SECRETS
${CUSTOMER_GATEWAY_IP} ${outside1} : PSK "\${PSK1}"
${CUSTOMER_GATEWAY_IP} ${outside2} : PSK "\${PSK2}"
SECRETS
chmod 600 /etc/ipsec.secrets
unset PSK1 PSK2
cat > /etc/ipsec.d/vti1-updown.sh <<'VTI1'
#!/bin/bash
case "\$PLUTO_VERB" in
  up-client|up-host)
    ip tunnel del vti1 2>/dev/null || true
    ip tunnel add vti1 mode vti local 10.250.0.10 remote ${outside1} key 1
    ip addr replace ${local_inside1}/30 dev vti1
    ip link set vti1 up
    sysctl -qw net.ipv4.conf.vti1.disable_policy=1
    sysctl -qw net.ipv4.conf.vti1.rp_filter=0
    ip route replace ${peer_inside1}/32 dev vti1
    ;;
  down-client|down-host)
    ip link del vti1 2>/dev/null || true
    ;;
esac
VTI1
cat > /etc/ipsec.d/vti2-updown.sh <<'VTI2'
#!/bin/bash
case "\$PLUTO_VERB" in
  up-client|up-host)
    ip tunnel del vti2 2>/dev/null || true
    ip tunnel add vti2 mode vti local 10.250.0.10 remote ${outside2} key 2
    ip addr replace ${local_inside2}/30 dev vti2
    ip link set vti2 up
    sysctl -qw net.ipv4.conf.vti2.disable_policy=1
    sysctl -qw net.ipv4.conf.vti2.rp_filter=0
    ip route replace ${peer_inside2}/32 dev vti2
    ;;
  down-client|down-host)
    ip link del vti2 2>/dev/null || true
    ;;
esac
VTI2
chmod +x /etc/ipsec.d/vti1-updown.sh /etc/ipsec.d/vti2-updown.sh
sysctl -qw net.ipv4.ip_forward=1
sed -i 's/^bgpd=no/bgpd=yes/; s/^zebra=no/zebra=yes/' /etc/frr/daemons
# Routes learned over BGP point at the VTI interfaces, so without a source
# hint the kernel would source probe traffic from the 169.254.x.x tunnel
# address. The VPC has no route back to it, and the security groups and
# NACLs only allow ${ON_PREM_CIDR}. Install BGP routes with src
# 10.250.0.10 instead. Only ${ON_PREM_CIDR} is advertised: redistributing
# connected routes would also announce the tunnel /30s.
cat > /etc/frr/frr.conf <<'FRR'
frr defaults traditional
hostname section0-customer-gateway
log stdout
service integrated-vtysh-config
route-map SECTION0-SRC permit 10
 set src 10.250.0.10
exit
ip protocol bgp route-map SECTION0-SRC
router bgp ${CUSTOMER_ASN}
 bgp router-id 10.250.0.10
 no bgp ebgp-requires-policy
 neighbor ${peer_inside1} remote-as 64512
 neighbor ${peer_inside1} update-source vti1
 neighbor ${peer_inside2} remote-as 64512
 neighbor ${peer_inside2} update-source vti2
 address-family ipv4 unicast
  network ${ON_PREM_CIDR}
  neighbor ${peer_inside1} activate
  neighbor ${peer_inside2} activate
 exit-address-family
FRR
chown frr:frr /etc/frr/frr.conf
systemctl enable strongswan-starter frr
systemctl restart strongswan-starter
sleep 5
systemctl restart frr
EOF
)
  ssm_run "$TEST_INSTANCE_ID" "$remote_config" 300 >/dev/null
  aws_cli iam delete-role-policy \
    --role-name "$TEST_RUNNER_ROLE_NAME" \
    --policy-name "Section0LivePskRead-${RUN_ID}" >/dev/null 2>&1 || true
  unset remote_config

  log "Waiting for both VPN tunnels and BGP routes"
  local elapsed=0 status routes
  while (( elapsed < 900 )); do
    status=$(aws_cli ec2 describe-vpn-connections --vpn-connection-ids "$VPN_CONNECTION_ID" \
      --query 'VpnConnections[0].VgwTelemetry[].Status' --output text)
    routes=$(aws_cli ec2 describe-vpn-connections --vpn-connection-ids "$VPN_CONNECTION_ID" \
      --query 'VpnConnections[0].VgwTelemetry[].AcceptedRouteCount' --output text)
    if [[ "$status" == $'UP\tUP' && "$routes" != *$'0\t0'* ]]; then
      local route1 route2
      route1=$(awk '{print $1}' <<< "$routes")
      route2=$(awk '{print $2}' <<< "$routes")
      if [[ "$route1" -ge 1 && "$route2" -ge 1 ]]; then
        log "Both VPN tunnels are UP with BGP routes"
        return 0
      fi
    fi
    sleep 15
    elapsed=$((elapsed + 15))
  done

  warn "VPN did not become ready; collecting diagnostics"
  ssm_run "$TEST_INSTANCE_ID" 'ipsec statusall; vtysh -c "show bgp summary"; ip route' 120 >&2 || true
  return 1
}
