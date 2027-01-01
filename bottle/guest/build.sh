#!/bin/sh
# Builds the system image (loaded into microsandbox) and the Pi tree (written to the folder bottle mounts at /opt/pi).
# Usage: guest/build.sh [guest|pi|pull]   (default: build both; `pull` fetches prebuilt GHCR images instead of building)
# Docker (buildx) builds guest/Dockerfile for the host architecture: the default stage under config.json's "guestImage",
# which microsandbox loads into its folder (MSB_HOME, else ~/.bottle/microsandbox), and the `pi` stage into "piRoot".
# microsandbox refuses storage another account could write to; keep everything it and we create private.
umask 077
set -eu
MODE=build
if [ "${1:-}" = pull ]; then MODE=pull; shift; fi
WHAT=${1:-all}
case "$WHAT" in all|guest|pi) ;; *) echo "usage: build.sh [pull] [guest|pi]" >&2; exit 1 ;; esac
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
MSB=${MSB:-"$ROOT/node_modules/.bin/msb"}
HOME_DIR=${BOTTLE_HOME:-"$HOME/.bottle"}
CONFIG=${BOTTLE_CONFIG:-"${SPEAKER_HOME:-$HOME/speaker}/bottle/config.json"}

case "$(uname -m)" in
  arm64|aarch64) PLATFORM=linux/arm64 ;;
  x86_64) PLATFORM=linux/amd64 ;;
  *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
[ -f "$CONFIG" ] || { echo "$CONFIG not found. Fix: run mise run init bottle first" >&2; exit 1; }
MSB_HOME=${MSB_HOME:-"$HOME_DIR/microsandbox"}
setting() { node -p 'const value = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]]; if (typeof value !== "string" || !value.trim()) throw Error("Missing " + process.argv[2]); value' "$CONFIG" "$1"; }
IMAGE=$(setting guestImage)
PIROOT=$(setting piRoot)

# PI_GUEST_PLATFORMS=linux/amd64,linux/arm64 builds both (needs binfmt/QEMU emulation and Docker's containerd image store).
PREFIX=${BOTTLE_REGISTRY_PREFIX:-ghcr.io/kinchahoy}
if [ "$WHAT" != pi ]; then
  if [ "$MODE" = pull ]; then
    docker pull --platform "$PLATFORM" "$PREFIX/bottle-guest:latest"
    docker tag "$PREFIX/bottle-guest:latest" "$IMAGE"
  else
    docker buildx build --load --platform "${PI_GUEST_PLATFORMS:-$PLATFORM}" -t "$IMAGE" "$ROOT/guest"
  fi
  mkdir -p -m 700 "$MSB_HOME"
  docker save --platform "$PLATFORM" "$IMAGE" | MSB_HOME="$MSB_HOME" "$MSB" load --tag "$IMAGE"
fi
if [ "$WHAT" != guest ]; then
  # A fresh tree beside the old one, then swapped in, so a dependency Pi dropped does not linger. Running agents keep
  # the tree they started with only until it is removed: restart them after a Pi build.
  rm -rf "$PIROOT.new"
  if [ "$MODE" = pull ]; then
    docker pull --platform "$PLATFORM" "$PREFIX/bottle-pi:latest"
    mkdir -p -m 700 "$PIROOT.new"
    CID=$(docker create --platform "$PLATFORM" "$PREFIX/bottle-pi:latest" /unused 2>/dev/null || docker create --platform "$PLATFORM" "$PREFIX/bottle-pi:latest")
    trap 'docker rm -f "$CID" >/dev/null 2>&1 || true' EXIT
    docker export "$CID" | tar -xf - -C "$PIROOT.new"
    docker rm -f "$CID" >/dev/null 2>&1 || true
    trap - EXIT
  else
    docker buildx build --target pi --platform "$PLATFORM" --output "type=local,dest=$PIROOT.new" "$ROOT/guest"
  fi
  rm -rf "$PIROOT.old"
  [ ! -e "$PIROOT" ] || mv "$PIROOT" "$PIROOT.old"
  mv "$PIROOT.new" "$PIROOT"
  rm -rf "$PIROOT.old"
fi
