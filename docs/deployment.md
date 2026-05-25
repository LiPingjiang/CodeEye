# Deployment Guide

## Local Development (Recommended for now)

CodeEye is currently designed for local use. The analyzer needs filesystem access to scan project source code.

```bash
pnpm install
pnpm build
pnpm dev:analyzer &  # Runs on port 3001
pnpm dev             # Runs on port 5173
```

## Docker (Future)

A Dockerfile is planned for containerized deployment. The main consideration is that the analyzer needs access to the source code being analyzed, which requires volume mounting.

## Environment Variables

Set these in your deployment environment:

| Variable | Required | Description |
|----------|----------|-------------|
| `ANTHROPIC_BASE_URL` | No | Defaults to `https://api.anthropic.com` |
| `ANTHROPIC_API_KEY` | Yes | Required for LLM-powered analysis |
| `ANTHROPIC_MODEL` | No | Defaults to `claude-sonnet-4-5` |
| `PORT` | No | Analyzer server port (default: 3001) |

## Security Considerations

- The analyzer has filesystem read access to scan source code. Only expose it in trusted environments.
- API keys should be stored securely and never committed to version control.
- In multi-user deployments, consider adding authentication to the API server.

## Production Build

```bash
# Build all packages
pnpm build

# Run the analyzer in production mode
cd packages/analyzer
node dist/api/server.js

# Serve the web frontend with any static file server
cd packages/web
npx serve dist
```
