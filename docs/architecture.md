# Architecture

## Overview

CodeEye is a monorepo with two main packages:

- **analyzer** — Node.js backend that handles code parsing, LLM calls, and serves the REST API
- **web** — React frontend that renders interactive architecture graphs

## System Design

```
┌─────────────────────────────────────────────────────────┐
│                    Web Frontend (React)                   │
│  ┌───────────────┐  ┌────────────────┐  ┌────────────┐ │
│  │ CapabilityMap │  │ EntityFlowGraph│  │ DetailPanel│ │
│  │   (G6 v5)    │  │   (G6 v5)     │  │            │ │
│  └───────────────┘  └────────────────┘  └────────────┘ │
└───────────────────────────┬─────────────────────────────┘
                            │ HTTP API
┌───────────────────────────▼─────────────────────────────┐
│                  Analyzer Backend (Fastify)               │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐  │
│  │ ProjectScanner│  │CapabilityGen │  │ EntityTracer │  │
│  │ (Tree-sitter) │  │   (LLM)      │  │(TS + LLM)   │  │
│  └──────────────┘  └──────────────┘  └──────────────┘  │
└─────────────────────────────────────────────────────────┘
```

## Data Flow

### 1. Project Analysis (Capability Map)

```
User inputs project path
    ↓
ProjectScanner scans all .java files with Tree-sitter
    ↓
Extracts: packages, classes, methods, fields, annotations, imports
    ↓
Builds ProjectSkeleton (structured JSON)
    ↓
LLM (Claude) analyzes skeleton → identifies capabilities & dependencies
    ↓
Returns CapabilityMap (nodes + edges)
    ↓
Frontend renders interactive directed graph (G6 dagre layout)
```

### 2. Entity Flow Tracing

```
User inputs entity name (e.g., "userId")
    ↓
EntityTracer uses Tree-sitter to find all occurrences
    ↓
Groups hits by file/class/method with context type
    ↓
LLM analyzes the flow pattern between modules
    ↓
Returns EntityFlowGraph (nodes = steps, edges = flow directions)
    ↓
Frontend renders flow graph with detail panel on node click
```

## Key Technical Decisions

### Tree-sitter over JavaParser

We chose Tree-sitter for code parsing because it's fast, supports incremental parsing, and can be extended to other languages. The tradeoff is less semantic depth than JavaParser, but the LLM layer compensates by understanding high-level patterns.

### G6 v5 for Graph Rendering

AntV G6 v5 provides a high-performance canvas-based graph engine with built-in layout algorithms (dagre, force-directed), interaction behaviors (zoom, drag, click), and a clean event system. It handles large graphs (100+ nodes) smoothly.

### Raw HTTP Fetch for LLM Calls

We use Node.js native `http`/`https` modules instead of `fetch()` for LLM API calls. This avoids issues with some proxies that incorrectly set Content-Encoding headers, causing undici's automatic gzip decompression to fail.

### requestAnimationFrame for Graph Initialization

G6 Graph requires the container element to have actual dimensions before creation. In React's lifecycle, the container may not have layout dimensions at the time useEffect runs (especially with StrictMode double-mount). We use `requestAnimationFrame` to defer graph creation to the next frame, ensuring the container has been laid out.

## Module Responsibilities

### packages/analyzer/src/parser/

- `project-scanner.ts` — Main scanner orchestrator, walks directories, coordinates parsing
- `java-parser.ts` — Tree-sitter Java grammar integration, AST → structured data extraction

### packages/analyzer/src/llm/

- `capability-generator.ts` — LLM prompt engineering for capability map generation. Handles batching for large projects, token management, and fallback to mock data.
- `output-resilience.ts` — Robust JSON parsing from LLM output (handles markdown fences, partial JSON, etc.)

### packages/analyzer/src/tracer/

- `entity-tracer.ts` — Tree-sitter based entity occurrence finder
- `entity-flow-generator.ts` — LLM-powered flow analysis between entity occurrences

### packages/analyzer/src/api/

- `server.ts` — Fastify REST API exposing `/analyze` and `/trace` endpoints

### packages/web/src/views/

- `CapabilityMapGraph.tsx` — Interactive capability map with G6, supports node drill-down
- `EntityFlowGraph.tsx` — Entity flow visualization with node click → detail panel
- `EntityTraceView.tsx` — Entity trace input form and orchestration
