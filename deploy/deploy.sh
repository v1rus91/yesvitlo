#!/usr/bin/env bash
# Розгортання на сервер: ./deploy/deploy.sh [ssh-хост]   (типово: v1rus)
# Перший запуск сам ставить Node, створює користувача й systemd-сервіс. Caddy налаштовується окремо.
set -euo pipefail
HOST="${1:-v1rus}"
NODE_VERSION="${NODE_VERSION:-v24.23.0}"
cd "$(dirname "$0")/.."

npm test

ssh "$HOST" "NODE_VERSION=$NODE_VERSION bash -s" <<'REMOTE'
set -euo pipefail
id yesvitlo >/dev/null 2>&1 || useradd --system --home /var/lib/yesvitlo --shell /usr/sbin/nologin yesvitlo
mkdir -p /opt/yesvitlo/app /var/lib/yesvitlo
chown yesvitlo:yesvitlo /var/lib/yesvitlo && chmod 700 /var/lib/yesvitlo
if [ ! -x /opt/yesvitlo/node/bin/node ] || [ "$(/opt/yesvitlo/node/bin/node -v)" != "$NODE_VERSION" ]; then
  arch=$(uname -m); case "$arch" in x86_64) arch=x64;; aarch64) arch=arm64;; esac
  tmp=$(mktemp -d)
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-$arch.tar.xz" -o "$tmp/node.tar.xz"
  curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" | grep "node-$NODE_VERSION-linux-$arch.tar.xz" | sed "s#node-.*#$tmp/node.tar.xz#" | sha256sum -c -
  rm -rf /opt/yesvitlo/node && mkdir -p /opt/yesvitlo/node
  tar -xJf "$tmp/node.tar.xz" -C /opt/yesvitlo/node --strip-components=1
  rm -rf "$tmp"
fi
REMOTE

rsync -az --delete --exclude node_modules --exclude 'data*' --exclude .git --exclude test --exclude scripts \
  server web package.json package-lock.json deploy "$HOST:/opt/yesvitlo/app/"

ssh "$HOST" bash -s <<'REMOTE'
set -euo pipefail
cd /opt/yesvitlo/app
PATH=/opt/yesvitlo/node/bin:$PATH npm ci --omit=dev --no-audit --no-fund
chown -R root:root /opt/yesvitlo/app
if [ ! -f /etc/yesvitlo.env ]; then
  echo "!! Створіть /etc/yesvitlo.env за зразком deploy/env.example і запустіть ще раз" >&2; exit 1
fi
install -m 644 deploy/yesvitlo.service /etc/systemd/system/yesvitlo.service
systemctl daemon-reload
systemctl enable yesvitlo >/dev/null 2>&1
systemctl restart yesvitlo
sleep 2
systemctl is-active yesvitlo
curl -fsS "http://127.0.0.1:$(grep -oP '^PORT=\K.*' /etc/yesvitlo.env)/api/config" >/dev/null && echo "єСвітло працює"
REMOTE
