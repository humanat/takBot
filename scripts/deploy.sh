#!/usr/bin/env bash
# Deploy takBot to its host: scripts/deploy.sh <staging|prod> [git-ref]
#
# Sends a local commit straight to the host's checkout over SSH (nothing has
# to be pushed to GitHub first), runs the tests there, registers the slash
# commands and restarts the bot. If the tests fail, the host is put back on
# the commit it had and the bot is left running as it was.
#
# Host details come from deploy.env beside this script's repo (see
# deploy.env.example); it is not committed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

usage() {
  echo "Usage: scripts/deploy.sh <staging|prod> [git-ref] [--yes] [--force]" >&2
  echo "  git-ref  what to deploy (default: the current branch; prod: main)" >&2
  echo "  --yes    don't ask before deploying to prod" >&2
  echo "  --force  prod only: deploy a ref other than main" >&2
  exit 2
}

ENV_NAME=""
REF=""
YES=0
FORCE=0
for arg in "$@"; do
  case "$arg" in
    staging | prod) [ -z "$ENV_NAME" ] || usage; ENV_NAME="$arg" ;;
    --yes) YES=1 ;;
    --force) FORCE=1 ;;
    -h | --help) usage ;;
    -*) usage ;;
    *) [ -z "$REF" ] || usage; REF="$arg" ;;
  esac
done
[ -n "$ENV_NAME" ] || usage

if [ ! -f "$ROOT/deploy.env" ]; then
  echo "Missing deploy.env: copy deploy.env.example and fill it in." >&2
  exit 1
fi
# shellcheck disable=SC1091
. "$ROOT/deploy.env"
: "${DEPLOY_HOST:?set DEPLOY_HOST in deploy.env}"
DEPLOY_PORT="${DEPLOY_PORT:-22}"

if [ "$ENV_NAME" = prod ]; then
  DIR="${PROD_DIR:?set PROD_DIR in deploy.env}"
  APP="${PROD_APP:?set PROD_APP in deploy.env}"
  REF="${REF:-main}"
else
  DIR="${STAGING_DIR:?set STAGING_DIR in deploy.env}"
  APP="${STAGING_APP:?set STAGING_APP in deploy.env}"
  REF="${REF:-HEAD}"
fi

SHA="$(git rev-parse --verify --quiet "$REF^{commit}")" || {
  echo "Unknown git ref: $REF" >&2
  exit 1
}
# The branch the host will be on: the ref's branch name, or the current one
BRANCH="$(git rev-parse --abbrev-ref "$REF")"
[ "$BRANCH" != HEAD ] && [ -n "$BRANCH" ] || BRANCH="deploy"

if [ "$ENV_NAME" = prod ]; then
  if [ "$SHA" != "$(git rev-parse main)" ] && [ "$FORCE" -ne 1 ]; then
    echo "prod takes main. '$REF' is not main; pass --force to deploy it anyway." >&2
    exit 1
  fi
fi

if ! git diff --quiet HEAD -- && [ "$SHA" = "$(git rev-parse HEAD)" ]; then
  echo "Note: uncommitted changes here are not deployed; only $BRANCH's commits are."
fi

echo "Deploying $(git log -1 --format='%h %s' "$SHA")"
echo "       to $ENV_NAME ($DEPLOY_HOST:$DIR, pm2 app $APP), as branch $BRANCH"

if [ "$ENV_NAME" = prod ] && [ "$YES" -ne 1 ]; then
  read -r -p "This restarts the live bot. Type 'prod' to go ahead: " answer
  [ "$answer" = prod ] || { echo "Cancelled."; exit 1; }
fi

SSH=(ssh -p "$DEPLOY_PORT" "$DEPLOY_HOST")

# A push can't update the branch the host has checked out, so the commit goes
# to a ref of its own and the host checks it out from there.
git push --quiet --force \
  "ssh://$DEPLOY_HOST:$DEPLOY_PORT$DIR" "$SHA:refs/deploy/next"

"${SSH[@]}" bash -s -- "$DIR" "$APP" "$BRANCH" "$SHA" <<'REMOTE'
set -euo pipefail
DIR="$1" APP="$2" BRANCH="$3" SHA="$4"
cd "$DIR"

PREV_SHA="$(git rev-parse HEAD)"
PREV_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
[ "$PREV_BRANCH" != HEAD ] || PREV_BRANCH="deploy"

if [ "$PREV_SHA" = "$SHA" ]; then
  echo "Host is already on ${SHA:0:7}; restarting anyway."
fi

back() {
  echo "Putting the host back on ${PREV_SHA:0:7} ($PREV_BRANCH)." >&2
  git checkout --quiet -B "$PREV_BRANCH" "$PREV_SHA"
  git submodule update --init --quiet || true
}

# npm install rewrites the lock file on the host. It is generated, never
# edited there, so it's put back before it can block the checkout.
git checkout --quiet -- package-lock.json
# Other local changes on the host that the new commit doesn't touch are kept;
# ones it does touch stop the checkout here, before anything has changed.
git checkout --quiet -B "$BRANCH" "$SHA"
# The submodule comes from its own remote, so its commit must be pushed there
if ! git submodule update --init --quiet; then
  echo "Couldn't fetch the TPS-Ninja commit this deploy needs. Is it pushed?" >&2
  back
  exit 1
fi

if ! git diff --quiet "$PREV_SHA" "$SHA" -- package-lock.json; then
  echo "Dependencies changed: installing."
  npm install --no-audit --no-fund --silent || { back; exit 1; }
  git checkout --quiet -- package-lock.json
fi
if ! git diff --quiet "$PREV_SHA" "$SHA" -- TPS-Ninja; then
  echo "TPS-Ninja changed: installing its dependencies."
  (cd TPS-Ninja && npm install --no-audit --no-fund --silent) || { back; exit 1; }
fi

if [ -d test ]; then
  echo "Running the tests on the host..."
  if ! npm test --silent >/tmp/takbot-deploy-test.log 2>&1; then
    tail -40 /tmp/takbot-deploy-test.log >&2
    echo "Tests failed: not restarting $APP." >&2
    back
    exit 1
  fi
  grep -E '^# (tests|pass|fail)' /tmp/takbot-deploy-test.log || true
fi

echo "Registering the slash commands..."
npm run --silent deploy

pm2 restart "$APP" --update-env >/dev/null
sleep 6
STATUS="$(pm2 jlist | node -e '
  const apps = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const app = apps.find((a) => a.name === process.argv[1]);
  console.log(app ? app.pm2_env.status : "missing");
' "$APP")"
echo "$APP is $STATUS on $(git log -1 --format='%h %s')"
if [ "$STATUS" != online ]; then
  pm2 logs "$APP" --lines 30 --nostream >&2 || true
  exit 1
fi
pm2 logs "$APP" --lines 5 --nostream --out 2>/dev/null | tail -5 || true
REMOTE
