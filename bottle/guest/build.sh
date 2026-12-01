#!/bin/sh
# Builds the system image (loaded into microsandbox) and the Pi tree (written to the folder bottle mounts at /opt/pi).
# Usage: guest/build.sh [guest|pi]   (default: both; `pi` takes seconds to minutes, `guest` is the 4 GB image)
# Docker (buildx) builds guest/Dockerfile for the host architecture: the default stage under config.json's "guestImage",
# which microsandbox loads into its folder (MSB_HOME, else ~/.bottle/microsandbox), and the `pi` stage into "piRoot".
# microsandbox refuses storage another account could write to; keep everything it and we create private.
umask 077
set -eu
WHAT=${1:-all}
case "$WHAT" in all|guest|pi) ;; *) echo "usage: build.sh [guest|pi]" >&2; exit 1 ;; esac
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
MSB=${MSB:-"$ROOT/node_modules/.bin/msb"}
HOME_DIR=${BOTTLE_HOME:-"$HOME/.bottle"}
CONFIG=${BOTTLE_CONFIG:-"$HOME_DIR/config.json"}

case "$(uname -m)" in
  arm64|aarch64) PLATFORM=linux/arm64 ;;
  x86_64) PLATFORM=linux/amd64 ;;
  *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
[ -f "$CONFIG" ] || { echo "$CONFIG not found. Fix: run mise run init bottle first" >&2; exit 1; }
MSB_HOME=${MSB_HOME:-"$HOME_DIR/microsandbox"}
setting() { node -p "JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).$1" "$CONFIG"; }
IMAGE=$(setting guestImage)
PIROOT=$(setting piRoot)

# PI_GUEST_PLATFORMS=linux/amd64,linux/arm64 builds both (needs binfmt/QEMU emulation and Docker's containerd image store).
if [ "$WHAT" != pi ]; then
  docker buildx build --load --platform "${PI_GUEST_PLATFORMS:-$PLATFORM}" -t "$IMAGE" "$ROOT/guest"
  mkdir -p -m 700 "$MSB_HOME"
  docker save --platform "$PLATFORM" "$IMAGE" | MSB_HOME="$MSB_HOME" "$MSB" load --tag "$IMAGE"
fi
if [ "$WHAT" != guest ]; then
  # A fresh tree beside the old one, then swapped in, so a dependency Pi dropped does not linger. Running agents keep
  # the tree they started with only until it is removed: restart them after a Pi build.
  rm -rf "$PIROOT.new"
  docker buildx build --target pi --platform "$PLATFORM" --output "type=local,dest=$PIROOT.new" "$ROOT/guest"
  rm -rf "$PIROOT.old"
  [ ! -e "$PIROOT" ] || mv "$PIROOT" "$PIROOT.old"
  mv "$PIROOT.new" "$PIROOT"
  rm -rf "$PIROOT.old"
fi
