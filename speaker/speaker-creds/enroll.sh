#!/bin/sh
# Enrolls this agent: the token is made here and never sent, only its hash.
# Usage: curl -s $SPEAKER_URL/_speaker/enroll.sh | sh -s -- "<label>" "<model · app on machine>"
set -eu
[ $# -ge 1 ] || { echo 'usage: sh -s -- "<label>" "<model · app on machine>"' >&2; exit 2; }
umask 077
d="${XDG_STATE_HOME:-$HOME/.local/state}/speaker"
mkdir -p "$d"; chmod 700 "$d"
t=$(openssl rand -hex 32 2>/dev/null || od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
h=$(printf %s "$t" | (sha256sum 2>/dev/null || shasum -a 256) | cut -d' ' -f1)
esc() { printf %s "$1" | tr -d '"\\\r\t\n'; }
resp=$(mktemp)
trap 'rm -f "$resp"' EXIT
status=$(curl -sS -o "$resp" -w '%{http_code}' "$SPEAKER_URL/_speaker/agents" -H 'content-type: application/json' \
  ${SPEAKER_ENROLL_TOKEN:+-H "Speaker-Enroll-Token: $SPEAKER_ENROLL_TOKEN"} \
  -d "{\"label\":\"$(esc "$1")\",\"agent\":\"$(esc "${2:-unknown}")\",\"tokenHash\":\"$h\",\"want\":[]}")
if [ "$status" != 201 ]; then
  cat "$resp" >&2
  echo >&2
  exit 1
fi
printf %s "$t" > "$d/token"
printf 'Authorization: Bearer %s\n' "$t" > "$d/header"
chmod 600 "$d/token" "$d/header"
proxy_default='$SPEAKER_PROXY_DEFAULT'
if [ -n "$proxy_default" ]; then
  curl -fsSL -o "$d/ca.pem" "$SPEAKER_URL/_speaker/proxy/ca.pem"
  {
    for ca in /etc/ssl/certs/ca-certificates.crt /etc/ssl/cert.pem; do
      [ -r "$ca" ] && { cat "$ca"; break; }
    done
    cat "$d/ca.pem"
  } > "$d/ca-bundle.pem"
  chmod 600 "$d/ca.pem" "$d/ca-bundle.pem"
  cat > "$d/with-proxy" <<EOF
#!/bin/sh
# Usage: ~/.local/state/speaker/with-proxy ENV=<placeholder> <command> ...
d="\${XDG_STATE_HOME:-\$HOME/.local/state}/speaker"
export HTTPS_PROXY="http://agent:\$(cat "\$d/token")@\${SPEAKER_PROXY_HOST:-$proxy_default}"
export SSL_CERT_FILE="\$d/ca-bundle.pem" GIT_SSL_CAINFO="\$d/ca-bundle.pem" NODE_EXTRA_CA_CERTS="\$d/ca.pem"
exec env "\$@"
EOF
  chmod 700 "$d/with-proxy"
else
  rm -f "$d/with-proxy" "$d/ca.pem" "$d/ca-bundle.pem"
fi
cat "$resp"
echo; echo "Header file: $d/header (call with curl -H @$d/header)"
if [ -n "$proxy_default" ]; then echo "Proxy wrapper: $d/with-proxy"; fi
echo; curl -sS -H @"$d/header" "$SPEAKER_URL/_speaker/catalog?format=text"
