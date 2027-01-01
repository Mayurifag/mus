#!/bin/sh
set -eu

music=$(mktemp -d)
container=
cleanup() {
  status=$?
  if [ -n "$container" ]; then
    docker rm -fv "$container" >/dev/null || status=1
  fi
  rm -rf -- "$music" || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cp -R e2e/original/. "$music"
container=$(docker create --pull=never -p 127.0.0.1::8000 \
  --security-opt no-new-privileges:true \
  -v "$music:/app_data/music:rw" \
  mus:latest)
docker start "$container" >/dev/null

base=http://$(docker port "$container" 8000)
if ! curl -fsS --retry 9 --retry-all-errors --retry-delay 2 --max-time 5 \
  "$base/api/healthcheck.json" >/dev/null; then
  docker logs "$container"
  exit 1
fi

curl -fsSI --max-time 5 "$base/" >/dev/null
curl -fsSI --max-time 5 "$base/some/spa/route" >/dev/null
curl -fsS --max-time 5 "$base/api/v1/tracks" >/dev/null
headers=$(curl -fsSI --max-time 5 "$base/api/v1/events/track-updates")
printf '%s\n' "$headers" | grep -qi '^content-type: text/event-stream'
echo "Production smoke checks passed"
