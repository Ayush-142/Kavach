#!/usr/bin/env bash
# Kavach Phase 7 — VM-side setup (deploy/PHASE7_RUNBOOK.md §0b).
#
# Runs ON the VM as the SSH user (uses sudo; does not need to already be
# root). Idempotent — every step checks current state before acting, so
# re-running after a partial failure is safe.
#
# Not meant to be executed by hand on a dev machine. Invoke from local via:
#   gcloud compute scp deploy/02-vm-setup.sh kavach-vm:~/02-vm-setup.sh --zone=asia-south1-a
#   gcloud compute ssh kavach-vm --zone=asia-south1-a --command="chmod +x ~/02-vm-setup.sh && ~/02-vm-setup.sh"
#
# Optional DuckDNS cron updater: export DUCKDNS_TOKEN and DUCKDNS_SUBDOMAIN
# before invoking (e.g. via --command="DUCKDNS_TOKEN=... DUCKDNS_SUBDOMAIN=... ~/02-vm-setup.sh").
# Skipped by default — with a reserved static IP (deploy/01-provision.sh) this
# is belt-and-suspenders, not required.
set -euo pipefail

SWAP_SIZE_GB="${SWAP_SIZE_GB:-2}"

wait_for_apt_lock() {
  local waited=0
  while sudo fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1; do
    if [ "$waited" -ge 300 ]; then
      echo "Timed out waiting for apt/dpkg lock (likely unattended-upgrades on a fresh boot)." >&2
      exit 1
    fi
    echo "waiting for apt/dpkg lock..."
    sleep 5
    waited=$((waited + 5))
  done
}

echo "== Kavach VM setup =="

# --- 1. Swapfile -------------------------------------------------------------
if [ -f /swapfile ] && swapon --show=NAME --noheadings 2>/dev/null | grep -q '^/swapfile$'; then
  echo "[1/4] swapfile already active — skipping."
else
  echo "[1/4] creating ${SWAP_SIZE_GB}G swapfile..."
  if [ ! -f /swapfile ]; then
    sudo fallocate -l "${SWAP_SIZE_GB}G" /swapfile
    sudo chmod 600 /swapfile
    sudo mkswap /swapfile
  fi
  sudo swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

# --- 2. Docker + Compose plugin ----------------------------------------------
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  echo "[2/4] Docker + compose plugin already installed — skipping."
else
  echo "[2/4] installing Docker + compose plugin..."
  wait_for_apt_lock
  sudo DEBIAN_FRONTEND=noninteractive apt-get update
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl gnupg
  sudo install -m 0755 -d /etc/apt/keyrings
  if [ ! -f /etc/apt/keyrings/docker.gpg ]; then
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
    sudo chmod a+r /etc/apt/keyrings/docker.gpg
  fi
  echo \
    "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  wait_for_apt_lock
  sudo DEBIAN_FRONTEND=noninteractive apt-get update
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
    docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  sudo usermod -aG docker "$USER" || true
  echo "      (docker group membership needs a fresh SSH session to take effect — 03-deploy.sh uses sudo, so this isn't blocking)"
fi

# --- 3. Caddy ------------------------------------------------------------------
if command -v caddy >/dev/null 2>&1; then
  echo "[3/4] Caddy already installed — skipping."
else
  echo "[3/4] installing Caddy..."
  wait_for_apt_lock
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  wait_for_apt_lock
  sudo DEBIAN_FRONTEND=noninteractive apt-get update
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y caddy
fi
# 03-deploy.sh overwrites /etc/caddy/Caddyfile with the real routing block and
# reloads — the apt package's placeholder Caddyfile is fine to leave until then.

# --- 4. DuckDNS cron updater (optional) ---------------------------------------
if [ -n "${DUCKDNS_TOKEN:-}" ] && [ -n "${DUCKDNS_SUBDOMAIN:-}" ]; then
  echo "[4/4] installing DuckDNS cron updater for ${DUCKDNS_SUBDOMAIN}..."
  sudo mkdir -p /opt/duckdns
  sudo tee /opt/duckdns/duck.sh >/dev/null <<EOF
#!/usr/bin/env bash
curl -fsS "https://www.duckdns.org/update?domains=${DUCKDNS_SUBDOMAIN}&token=${DUCKDNS_TOKEN}&ip=" -o /var/log/duckdns.log
EOF
  sudo chmod 700 /opt/duckdns/duck.sh
  CRON_LINE="*/15 * * * * /opt/duckdns/duck.sh >/dev/null 2>&1"
  (sudo crontab -l 2>/dev/null | grep -Fv '/opt/duckdns/duck.sh'; echo "$CRON_LINE") | sudo crontab -
else
  echo "[4/4] DUCKDNS_TOKEN/DUCKDNS_SUBDOMAIN not set — skipping optional cron updater (not needed with a reserved static IP)."
fi

echo ""
echo "== Done =="
docker --version
docker compose version
caddy version
free -h
