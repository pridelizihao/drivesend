#!/usr/bin/env bash
# Deploy DriveSend to a remote host over SSH.
#
#   DEPLOY_HOST=root@your-server ./deploy.sh
#
# Optional:
#   DEPLOY_PATH     remote install directory (default /opt/drivesend)
#   DEPLOY_SERVICE  systemd unit name       (default drivesend)
#   DEPLOY_NODE_BIN remote Node.js bin directory if node/npm aren't on SSH's PATH
set -eo pipefail

if [ -z "$DEPLOY_HOST" ]; then
  echo "usage: DEPLOY_HOST=root@your-server ./deploy.sh" >&2
  exit 1
fi

DIR="$DEPLOY_PATH"
if [ -z "$DIR" ]; then DIR=/opt/drivesend; fi
SVC="$DEPLOY_SERVICE"
if [ -z "$SVC" ]; then SVC=drivesend; fi

ARCHIVE=$(mktemp)
trap 'rm -f "$ARCHIVE"' EXIT
tar --exclude='test/.session' -czf "$ARCHIVE" \
    src web test package.json package-lock.json README.md LICENSE deploy.sh

ssh "$DEPLOY_HOST" "set -e
  DIR=${DIR@Q}
  SVC=${SVC@Q}
  NODE_BIN=${DEPLOY_NODE_BIN@Q}
  if [ -n \"\$NODE_BIN\" ]; then export PATH=\"\$NODE_BIN:\$PATH\"; fi
  mkdir -p \"\$DIR\"
  STAGE=\$(mktemp -d \"\$DIR/.release.XXXXXXXX\")
  trap 'rm -rf \"\$STAGE\"' EXIT
  tar xzf - -C \"\$STAGE\"
  npm ci --prefix \"\$STAGE\" --omit=dev
  for entry in src web test node_modules; do
    rm -rf \"\$DIR/\$entry\"
    mv \"\$STAGE/\$entry\" \"\$DIR/\$entry\"
  done
  for entry in package.json package-lock.json README.md LICENSE deploy.sh; do
    mv \"\$STAGE/\$entry\" \"\$DIR/\$entry\"
  done
  systemctl restart \"\$SVC\"
  sleep 2
  systemctl is-active \"\$SVC\"" < "$ARCHIVE"

echo "deployed to $DEPLOY_HOST:$DIR"
