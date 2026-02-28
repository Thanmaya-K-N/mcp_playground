# MCP Playground MVP

Monolithic MVP implementing:

- Per-session Docker sandbox
- Zip upload + extraction to `/workspace`
- Manual terminal-driven server startup
- `mcp.json` validation and model/session config
- MCP tool discovery + proxy bridge
- LLM streaming + tool-call runtime loop
- Full tool trace visualization in one browser window

## Run

1. Build sandbox image:

```bash
docker build -t mcp-playground-base:latest -f docker/Dockerfile.base docker
```

2. Start Redis:

```bash
docker run --rm -p 6379:6379 redis:7
```

3. Install deps:

```bash
npm install
```

4. Start backend:

```bash
npm run dev:backend
```

5. Start frontend:

```bash
npm run dev:frontend
```

Environment variables for backend:

- `REDIS_URL` (default `redis://localhost:6379`)
- `NEMOTRON_API_KEY` (required)
- `NEMOTRON_API_URL` (default `https://integrate.api.nvidia.com/v1`)
- `SANDBOX_IMAGE` (default `mcp-playground-base:latest`)
- `MOCK_SANDBOX` (`true` to run backend without Docker for API testing)

## Dockerless API testing

Run backend with mock sandbox mode:

```bash
$env:MOCK_SANDBOX="true"
npm run dev:backend
```

In this mode, each session uses a local workspace under `.mock-sandboxes/<sessionId>` instead of a Docker container.
