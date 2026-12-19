#!/bin/sh
set -eu

music=$(mktemp -d)
container=
cleanup() {
  if [ -n "$container" ]; then
    docker rm -fv "$container" >/dev/null
  fi
  rm -rf "$music"
}
trap cleanup EXIT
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

curl -fsSI "$base/" >/dev/null
curl -fsSI "$base/some/spa/route" >/dev/null
curl -fsS "$base/api/v1/tracks" >/dev/null
curl -fsSI "$base/api/v1/events/track-updates" | grep -qi '^content-type: text/event-stream'
echo "Production smoke checks passed"
