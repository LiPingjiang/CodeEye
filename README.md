# CodeEye 👁️

**AI-powered code architecture visualizer** — understand any codebase at a glance.

CodeEye combines static code analysis (Tree-sitter) with LLM-powered semantic understanding to generate interactive architecture visualizations. It helps developers quickly build mental models of complex systems, track entity data flows, and navigate unfamiliar codebases.

## Features

- **Capability Map** — Automatically discovers functional modules, their responsibilities, and inter-module dependencies. Renders an interactive directed graph with drill-down support.
- **Entity Flow Tracing** — Input any business entity (e.g., `userId`, `orderId`, `token`) and visualize how it flows through the system: which layers touch it, how it transforms, where it's consumed.
- **Multi-layer Visualization** — From bird's-eye architecture overview down to class-level details, following the C4 Model philosophy.
- **Language Support** — Currently supports Java projects (Maven/Gradle). TypeScript/Python support planned.

## Quick Start

### Prerequisites

- Node.js >= 18
- pnpm >= 8
- An Anthropic API key (for AI-powered analysis)

### Installation

```bash
git clone https://github.com/LiPingjiang/CodeEye.git
cd CodeEye
pnpm install
```

### Configuration

```bash
cp packages/analyzer/.env.example packages/analyzer/.env
# Edit .env and set your ANTHROPIC_API_KEY
```

### Run

```bash
# Start the analyzer backend
pnpm dev:analyzer

# Start the web frontend (in another terminal)
pnpm dev
```

Then open http://localhost:5173, enter a Java project path, and click "Analyze".

## Architecture

```
CodeEye/
├── packages/
│   ├── analyzer/          # Backend: code parsing + LLM analysis
│   │   ├── src/
│   │   │   ├── parser/    # Tree-sitter based Java code scanner
│   │   │   ├── llm/       # LLM integration (capability map generation)
│   │   │   ├── tracer/    # Entity flow tracing engine
│   │   │   └── api/       # Fastify REST API server
│   │   └── .env.example   # Configuration template
│   └── web/               # Frontend: React + G6 visualization
│       └── src/
│           └── views/     # Main visualization components
└── docs/                  # Detailed documentation
    ├── architecture.md    # System architecture details
    ├── development.md     # Development guide
    └── deployment.md      # Deployment guide
```

## How It Works

1. **Static Analysis** — Tree-sitter parses all Java source files, extracting packages, classes, methods, fields, annotations, and call relationships.
2. **LLM Enhancement** — The extracted skeleton is sent to an LLM (Claude) which identifies functional capabilities, module responsibilities, and system-level architecture patterns.
3. **Graph Rendering** — The frontend renders the analysis results using AntV G6 as interactive, explorable directed graphs with dagre layout.
4. **Entity Tracing** — When you search for an entity, Tree-sitter locates all occurrences across the codebase, and the LLM analyzes the data flow pattern between modules.

## Documentation

| Document | Description |
|----------|-------------|
| [Architecture](./docs/architecture.md) | System design, tech decisions, data flow |
| [Development](./docs/development.md) | How to set up, develop, and test locally |
| [Deployment](./docs/deployment.md) | Production deployment options |

## Tech Stack

- **Frontend**: React 18, AntV G6 v5, Vite
- **Backend**: Node.js, Fastify, Tree-sitter, Anthropic SDK
- **Analysis**: Tree-sitter (Java grammar), LLM (Claude)
- **Graph Layout**: Dagre (hierarchical), force-directed (optional)

## Roadmap

- [ ] TypeScript / Python language support
- [ ] Git diff overlay (visualize change impact)
- [ ] Architecture rule enforcement (DDD layer violation detection)
- [ ] MCP protocol support (serve code graphs to AI agents)
- [ ] IDE integration (VS Code extension)
- [ ] Incremental analysis (only re-analyze changed files)
- [ ] Code City 3D visualization mode

## Contributing

Contributions are welcome! Please see [docs/development.md](./docs/development.md) for setup instructions.

## License

[Apache License 2.0](./LICENSE) — Free for commercial and non-commercial use.
