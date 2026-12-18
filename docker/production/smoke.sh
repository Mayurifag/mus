#!/bin/sh
set -eu

docker image inspect mus:latest >/dev/null
docker rm -f mus-smoke-test 2>/dev/null || true
music=$(mktemp -d)
trap 'docker rm -f mus-smoke-test >/dev/null 2>&1 || true; rm -rf "$music"' EXIT
cp -R e2e/original/. "$music"
docker run -d --name mus-smoke-test -p 127.0.0.1:4125:8000 \
  --security-opt no-new-privileges:true \
  -v "$music:/app_data/music:rw" \
  mus:latest >/dev/null

base=http://localhost:4125
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  curl -fsS "$base/api/healthcheck.json" >/dev/null 2>&1 && break
  sleep 2
  if [ "$attempt" = 10 ]; then
    docker logs mus-smoke-test
    exit 1
  fi
done

curl -fsS "$base/api/healthcheck.json" >/dev/null
curl -fsSI "$base/" >/dev/null
curl -fsSI "$base/some/spa/route" >/dev/null
curl -fsS "$base/api/v1/tracks" >/dev/null
curl -fsSI "$base/api/v1/events/track-updates" | grep -qi '^content-type: text/event-stream'
echo "Production smoke checks passed"
