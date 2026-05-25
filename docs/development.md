# Development Guide

## Prerequisites

- **Node.js** >= 18 (LTS recommended)
- **pnpm** >= 8
- **Anthropic API Key** — Required for LLM-powered analysis features

## Setup

```bash
# Clone the repository
git clone https://github.com/LiPingjiang/CodeEye.git
cd CodeEye

# Install dependencies
pnpm install

# Configure environment
cp packages/analyzer/.env.example packages/analyzer/.env
# Edit packages/analyzer/.env and set your ANTHROPIC_API_KEY
```

## Development Workflow

### Start both services

```bash
# Terminal 1: Start analyzer backend (port 3001)
pnpm dev:analyzer

# Terminal 2: Start web frontend (port 5173)
pnpm dev
```

The frontend proxies API requests to `localhost:3001` via Vite's dev server proxy.

### Build for production

```bash
pnpm build
```

## Project Structure

```
packages/
├── analyzer/                   # Backend service
│   ├── src/
│   │   ├── api/server.ts      # Fastify REST API
│   │   ├── parser/            # Tree-sitter code scanner
│   │   ├── llm/               # LLM integration layer
│   │   └── tracer/            # Entity flow tracing
│   ├── .env.example           # Config template
│   └── package.json
└── web/                        # Frontend app
    ├── src/
    │   ├── App.tsx            # Main app shell
    │   ├── views/             # Visualization components
    │   └── types.ts           # Shared TypeScript types
    ├── vite.config.ts
    └── package.json
```

## Configuration

All configuration is done through environment variables. Copy `.env.example` to `.env`:

| Variable | Default | Description |
|----------|---------|-------------|
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | LLM API endpoint. Change for proxy or compatible APIs. |
| `ANTHROPIC_API_KEY` | (empty) | Your Anthropic API key |
| `ANTHROPIC_MODEL` | `claude-sonnet-4-5` | Model to use for analysis |

### Using a proxy

If you're behind a corporate proxy or want to use a local LLM proxy (e.g., LiteLLM, vLLM):

```env
ANTHROPIC_BASE_URL=http://127.0.0.1:8080
ANTHROPIC_API_KEY=any-key-here
ANTHROPIC_MODEL=claude-sonnet-4-5
```

## Key APIs

### POST /analyze

Analyzes a Java project and returns the capability map.

```json
{
  "projectPath": "/path/to/java/project"
}
```

### POST /trace

Traces an entity through the codebase.

```json
{
  "entityName": "userId",
  "keywords": ["user", "profile"]
}
```

## Testing

Currently manual testing via the web UI. Automated test suite is on the roadmap.

## Troubleshooting

### "LLM call failed, using mock data"

- Verify your `ANTHROPIC_API_KEY` is set correctly in `.env`
- Check if the `ANTHROPIC_BASE_URL` is reachable
- Ensure the model name is valid

### Graph doesn't render

- Check browser console for errors
- Ensure the container element has non-zero dimensions
- React StrictMode may cause double-mount; this is handled by the rAF pattern

### Tree-sitter parsing errors

- Ensure the project path points to a valid Java project
- The scanner expects standard Maven/Gradle directory structures
