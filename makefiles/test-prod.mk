.PHONY: test-prod
test-prod: test-prod-stop
	@echo "Testing production Docker image..."
	@echo "Building production image..."
	@docker build -f docker/production/production.Dockerfile -t mus:test .
	@echo "Starting production container with music folder from override config..."
	@MUSIC_BIND=$$($(COMPOSE) config --format json | jq -er '.services.backend.volumes[] | select(.type == "bind" and .target == "/app_data/music") | (["type=bind", "source=" + .source, "target=" + .target] + (if .read_only then ["readonly"] else [] end)) | @csv') && \
	echo "Using music bind: $$MUSIC_BIND" && \
	docker run -d --name mus-prod-test -p 127.0.0.1:4124:8000 \
		--security-opt no-new-privileges:true \
		--mount "$$MUSIC_BIND" \
		mus:test
	@echo "Production container started at http://localhost:4124"
	@echo "Use 'make test-prod-stop' to stop and clean up"

.PHONY: test-prod-stop
test-prod-stop:
	@echo "Stopping and removing production test container..."
	@docker stop mus-prod-test 2>/dev/null || true
	@docker rm mus-prod-test 2>/dev/null || true
	@docker rmi mus:test 2>/dev/null || true
	@echo "Production test cleanup complete"

.PHONY: prod-downloader-smoke
prod-downloader-smoke:
	@docker run --rm -i --network none --user 65534:65534 --entrypoint python3 mus:latest - < docker/production/test_downloader.py

.PHONY: prod-entrypoint-smoke
prod-entrypoint-smoke:
	@docker run --rm -i --network none --entrypoint python3 mus:latest - < docker/production/test_entrypoint.py

.PHONY: prod-smoke
prod-smoke: prod-downloader-smoke prod-entrypoint-smoke
	@sh docker/production/smoke.sh

.PHONY: prod-verify
prod-verify:
	@$(MAKE) prod-image
	@$(MAKE) prod-smoke
	@$(MAKE) e2e-current-image
