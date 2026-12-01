#!/usr/bin/env bash
# Publish the tester demo. Images are built on this machine for linux/amd64 and loaded
# on the VM. The VM does not build them.
# Dammam (me-central2) is not enabled on this billing account, so the VM lives in Qatar.
#   pnpm deploy:demo
# Overrides: GCP_PROJECT, GCP_ACCOUNT, GCP_ZONE, GCP_INSTANCE, GCP_MACHINE, PUBLIC_ORIGIN, PUBLIC_DOMAIN (https via Caddy)
#   PUBLIC_DOMAIN=acc.trenaza.com pnpm deploy:demo
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT="${GCP_PROJECT:-pacioli-495618}"
ACCOUNT="${GCP_ACCOUNT:-caspperofficial@gmail.com}"
ZONE="${GCP_ZONE:-me-central1-a}"
INSTANCE="${GCP_INSTANCE:-daftar-demo}"
MACHINE="${GCP_MACHINE:-e2-medium}"

g() { gcloud --project="$PROJECT" --account="$ACCOUNT" --quiet "$@"; }

if ! g compute firewall-rules describe daftar-demo-http >/dev/null 2>&1; then
  g compute firewall-rules create daftar-demo-http \
    --network=default --direction=INGRESS --action=ALLOW \
    --rules=tcp:80 --source-ranges=0.0.0.0/0 \
    --target-tags=daftar-web \
    --description="Public HTTP for the daftar demo"
fi

if ! g compute instances describe "$INSTANCE" --zone="$ZONE" >/dev/null 2>&1; then
  startup=$(mktemp)
  cat >"$startup" << 'EOF'
#!/bin/bash
set -eux
apt-get update
apt-get install -y docker.io docker-compose-v2
systemctl enable --now docker
EOF
  g compute instances create "$INSTANCE" \
    --zone="$ZONE" \
    --machine-type="$MACHINE" \
    --boot-disk-size=30GB \
    --boot-disk-type=pd-standard \
    --image-family=ubuntu-2404-lts-amd64 \
    --image-project=ubuntu-os-cloud \
    --tags=daftar-web \
    --metadata-from-file=startup-script="$startup"
  rm -f "$startup"
  echo "waiting for docker on $INSTANCE"
  for _ in $(seq 1 40); do
    if g compute ssh "$INSTANCE" --zone="$ZONE" --command='docker --version' >/dev/null 2>&1; then
      break
    fi
    sleep 10
  done
fi

# PUBLIC_DOMAIN (e.g. acc.trenaza.com, an A record to this VM): Caddy serves https and needs port 443 open
DOMAIN="${PUBLIC_DOMAIN:-}"
if [[ -n "$DOMAIN" ]] && ! g compute firewall-rules describe daftar-demo-https >/dev/null 2>&1; then
  g compute firewall-rules create daftar-demo-https --network=default --direction=INGRESS --action=ALLOW \
    --rules=tcp:443 --source-ranges=0.0.0.0/0 --target-tags=daftar-web --description="Public HTTPS for the daftar demo"
fi

IP=$(g compute instances describe "$INSTANCE" --zone="$ZONE" --format='value(networkInterfaces[0].accessConfigs[0].natIP)')
ORIGIN="${PUBLIC_ORIGIN:-${DOMAIN:+https://$DOMAIN}}"
ORIGIN="${ORIGIN:-http://$IP}"

echo "building linux/amd64 images locally"
docker build --platform linux/amd64 -f server/Dockerfile -t daftar-demo-api:latest .
docker build --platform linux/amd64 -f web/Dockerfile -t daftar-demo-web:latest .
images=$(mktemp -d)
docker save daftar-demo-api:latest daftar-demo-web:latest | gzip -1 > "$images/images.tar.gz"
cp docker-compose.prod.yml "$images/docker-compose.prod.yml"
g compute scp "$images/images.tar.gz" "$images/docker-compose.prod.yml" "$INSTANCE:/tmp/" --zone="$ZONE"
rm -rf "$images"

g compute ssh "$INSTANCE" --zone="$ZONE" --command="bash -s $(printf '%q' "$ORIGIN") $(printf '%q' "${DOMAIN:-}")" << 'REMOTE'
set -euo pipefail
ORIGIN=$1
DOMAIN=${2:-}
sudo mkdir -p /opt/daftar
if [[ ! -f /opt/daftar/.env ]]; then
  echo "server /opt/daftar/.env is missing" >&2
  exit 1
fi
echo "loading images built on the workstation"
sudo docker image prune -af >/dev/null
gunzip -c /tmp/images.tar.gz | sudo docker load
sudo cp /tmp/docker-compose.prod.yml /opt/daftar/docker-compose.prod.yml
sudo python3 - "$ORIGIN" "$DOMAIN" << 'PY'
import secrets, string, sys
from pathlib import Path
origin = sys.argv[1]
domain = sys.argv[2] if len(sys.argv) > 2 else ""
env_path = Path("/opt/daftar/.env")
lines = env_path.read_text().splitlines()
weak = {"password123", "change-me-now", ""}
out, seen, generated = [], False, None
for line in lines:
    if line.startswith("SUPERADMIN_PASSWORD="):
        pw = line.split("=", 1)[1].strip().strip('"').strip("'")
        if pw in weak:
            pw = "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(20))
            generated = pw
        out.append("SUPERADMIN_PASSWORD=" + pw)
        seen = True
    else:
        out.append(line)
if not seen:
    raise SystemExit("SUPERADMIN_PASSWORD missing from .env")
env_path.write_text("\n".join(out) + "\n")
env_path.chmod(0o600)
compose_path = Path("/opt/daftar/docker-compose.prod.yml")
compose = compose_path.read_text()
start = compose.find('WEB_ORIGIN: "')
end = compose.find('"', start + len('WEB_ORIGIN: "'))
if start < 0 or end < 0:
    raise SystemExit("WEB_ORIGIN missing from docker-compose.prod.yml")
compose = compose[: start + len('WEB_ORIGIN: "')] + origin + compose[end:]
if domain:
    # Caddy owns 80/443; the web container stays on the host's loopback only
    compose = compose.replace('["8086:8080"]', '["127.0.0.1:8086:8080"]')
    if '["127.0.0.1:8086:8080"]' not in compose:
        raise SystemExit("web port override missing")
else:
    compose = compose.replace('["8086:8080"]', '["80:8080"]')
    if '["80:8080"]' not in compose:
        raise SystemExit("web port override missing")
compose_path.write_text(compose)
if generated:
    print("SUPERADMIN_PASSWORD=" + generated)
else:
    print("admin password already set on the server")
PY
cd /opt/daftar
if [[ -n "$DOMAIN" ]]; then
  sudo PUBLIC_DOMAIN="$DOMAIN" docker compose -p daftar-demo -f docker-compose.prod.yml --profile https up -d --no-build --remove-orphans
else
  sudo docker compose -p daftar-demo -f docker-compose.prod.yml up -d --no-build --remove-orphans
fi
# setup uses the image already loaded. compose run --no-build is not available on this VM.
sudo docker run --rm --network daftar-demo_default --env-file /opt/daftar/.env \
  -e PG_HOST=db -e PG_PORT=5432 daftar-demo-api:latest node server/scripts/setup.ts
sudo docker image prune -af >/dev/null
sudo rm -f /tmp/images.tar.gz /tmp/docker-compose.prod.yml
REMOTE

echo "demo live at $ORIGIN"
