#!/bin/bash

set -eu

case "${1:-e2e}" in
e2e)
  container=mus-e2e-test
  image=mus:e2e-test
  ;;
prod-test)
  container=mus-prod-test
  image=mus:test
  ;;
*)
  echo "Usage: $0 [e2e|prod-test]" >&2
  exit 1
  ;;
esac

id=$(docker ps -aq --no-trunc --filter "name=^/$container$")
if [ -n "$id" ]; then
  docker stop "$id"
  docker rm "$id"
fi

image_id=$(docker images -q "$image")
if [ -n "$image_id" ]; then
  docker rmi "$image"
fi
