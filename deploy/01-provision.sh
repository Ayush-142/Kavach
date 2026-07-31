#!/usr/bin/env bash
# Kavach Phase 7 — GCP provisioning (deploy/PHASE7_RUNBOOK.md §0a).
#
# Creates, in this project: a reserved static external IP, firewall rules
# allowing inbound tcp:80/tcp:443, and the Ubuntu 24.04 e2-small VM that will
# run Kavach. Idempotent — every resource is checked with `... describe`
# before `... create`, so re-running after a partial failure just fills in
# what's missing. Nothing here opens port 22; SSH goes through
# `gcloud compute ssh`, which rides the project's existing default-allow-ssh
# rule (already present in this project — see the note this script prints).
#
# Does not create app-level state (Docker, Caddy, the running containers) —
# that's deploy/02-vm-setup.sh and deploy/03-deploy.sh, run after this one.
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-kavach-472}"
REGION="${REGION:-asia-south1}"
ZONE="${ZONE:-asia-south1-a}"
INSTANCE_NAME="${INSTANCE_NAME:-kavach-vm}"
MACHINE_TYPE="${MACHINE_TYPE:-e2-medium}"  # running on free credits; right-size to e2-small once mem_limits are measured (§3)
STATIC_IP_NAME="${STATIC_IP_NAME:-kavach-ip}"
NETWORK_TAG="kavach-web"
IMAGE_FAMILY="ubuntu-2404-lts-amd64"
IMAGE_PROJECT="ubuntu-os-cloud"
BOOT_DISK_SIZE="30GB"
BOOT_DISK_TYPE="pd-balanced"

GCLOUD="${GCLOUD_BIN:-gcloud}"
FW_HTTP_NAME="kavach-allow-http"
FW_HTTPS_NAME="kavach-allow-https"

echo "== Kavach GCP provisioning =="
echo "project=$PROJECT_ID region=$REGION zone=$ZONE instance=$INSTANCE_NAME machine=$MACHINE_TYPE"
echo ""

# --- 1. Compute Engine API -------------------------------------------------
if "$GCLOUD" services list --enabled --project="$PROJECT_ID" \
     --filter="config.name:compute.googleapis.com" --format="value(config.name)" | grep -q compute; then
  echo "[1/4] compute.googleapis.com already enabled — skipping."
else
  echo "[1/4] enabling compute.googleapis.com..."
  "$GCLOUD" services enable compute.googleapis.com --project="$PROJECT_ID"
fi

# --- 2. Static external IP --------------------------------------------------
if "$GCLOUD" compute addresses describe "$STATIC_IP_NAME" --region="$REGION" \
     --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "[2/4] static IP '$STATIC_IP_NAME' already reserved — skipping."
else
  echo "[2/4] reserving static external IP '$STATIC_IP_NAME'..."
  "$GCLOUD" compute addresses create "$STATIC_IP_NAME" \
    --region="$REGION" --project="$PROJECT_ID"
fi
STATIC_IP="$("$GCLOUD" compute addresses describe "$STATIC_IP_NAME" \
  --region="$REGION" --project="$PROJECT_ID" --format="value(address)")"

# --- 3. Firewall rules (80/443 only — 22 is deliberately not touched) ------
# This project already has a default-allow-ssh rule (tcp:22, 0.0.0.0/0) from
# GCP's auto-created defaults; `gcloud compute ssh` uses that, so we neither
# need nor add a new SSH rule here.
if "$GCLOUD" compute firewall-rules describe "$FW_HTTP_NAME" --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "[3/4] firewall rule '$FW_HTTP_NAME' already exists — skipping."
else
  echo "[3/4] creating firewall rule '$FW_HTTP_NAME' (tcp:80)..."
  "$GCLOUD" compute firewall-rules create "$FW_HTTP_NAME" \
    --project="$PROJECT_ID" --network=default --direction=INGRESS \
    --action=ALLOW --rules=tcp:80 --source-ranges=0.0.0.0/0 \
    --target-tags="$NETWORK_TAG"
fi
if "$GCLOUD" compute firewall-rules describe "$FW_HTTPS_NAME" --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "      firewall rule '$FW_HTTPS_NAME' already exists — skipping."
else
  echo "      creating firewall rule '$FW_HTTPS_NAME' (tcp:443)..."
  "$GCLOUD" compute firewall-rules create "$FW_HTTPS_NAME" \
    --project="$PROJECT_ID" --network=default --direction=INGRESS \
    --action=ALLOW --rules=tcp:443 --source-ranges=0.0.0.0/0 \
    --target-tags="$NETWORK_TAG"
fi

# --- 4. VM instance ----------------------------------------------------------
if "$GCLOUD" compute instances describe "$INSTANCE_NAME" --zone="$ZONE" \
     --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "[4/4] instance '$INSTANCE_NAME' already exists — skipping create."
else
  echo "[4/4] creating instance '$INSTANCE_NAME'..."
  "$GCLOUD" compute instances create "$INSTANCE_NAME" \
    --project="$PROJECT_ID" --zone="$ZONE" \
    --machine-type="$MACHINE_TYPE" \
    --image-family="$IMAGE_FAMILY" --image-project="$IMAGE_PROJECT" \
    --boot-disk-size="$BOOT_DISK_SIZE" --boot-disk-type="$BOOT_DISK_TYPE" \
    --tags="$NETWORK_TAG" \
    --address="$STATIC_IP"
fi

echo ""
echo "== Done =="
echo "Static external IP: $STATIC_IP"
echo "Point the DuckDNS subdomain at this IP, then run deploy/02-vm-setup.sh."
