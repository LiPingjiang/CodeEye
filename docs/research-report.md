# 代码可视化方案 - 竞品调研与技术设计

> 调研目标：为 AI coding 时代的代码理解问题，找到最适合的可视化技术方案。
> 示例项目：sample-ddd-project（DDD 四层架构 Java 项目，446 个 Java 文件）

---

## 一、竞品调研

### 1.1 第一梯队：AI + 代码分析的综合型产品

#### CodeBoarding（GitHub 9k+ stars）

- **定位**：开源，为开发者和 AI Agent 生成代码库的交互式架构图
- **技术路线**：静态分析 + LLM Agent 推理（Python 实现）
- **核心能力**：
  - 从任意代码库生成组件级架构图
  - 自动生成组件文档和导航输出
  - 可在 IDE、CI、文档中使用
  - 支持 PyPI 安装（`pip install codeboarding`）
- **输出格式**：交互式 HTML 图表
- **优势**：开源、LLM 驱动的语义理解、文档级输出
- **局限**：聚焦 onboarding 文档，深度钻取能力有限

#### CodeViz（YC S24，VS Code 插件）

- **定位**：VS Code 插件，AI 驱动的代码库交互式可视化地图
- **技术路线**：本地静态分析 + AI embeddings + 自然语言查询
- **核心能力**：
  - 从系统架构到函数调用的多层次图表
  - C4/UML 架构图生成
  - 支持自然语言提问查询代码结构
  - 全部分析在本地执行，代码不上传
- **输出格式**：VS Code 内嵌交互式图
- **优势**：IDE 集成、隐私保护、多层次钻取
- **局限**：闭源商业产品、绑定 VS Code 生态

#### Vxplain（VS Code 插件）

- **定位**：为 coding agent 设计的可视化工具
- **技术路线**：AI 分析 + 可视化图表生成
- **核心能力**：
  - 自动生成 HLD（高层设计）架构图
  - 交互式 Call Graph
  - 流程图、目录树、代码摘要
  - 支持自定义 LLM / 本地模型（BYOM）
- **优势**：专门面向 AI coding 场景、支持本地模型
- **局限**：VS Code 插件，非独立工具

### 1.2 第二梯队：轻量级 Repo 可视化

#### GitDiagram（GitHub 20k+ stars）

- **定位**：将任意 GitHub 仓库秒级转为交互式架构图
- **技术路线**：LLM（Claude 3.5 Sonnet）+ Mermaid.js 渲染
- **技术栈**：Next.js + Tailwind CSS + FastAPI 后端
- **核心能力**：
  - 将 GitHub URL 中的 "hub" 替换为 "diagram" 即可访问
  - 生成 Mermaid.js 图表，支持点击跳转到源文件
  - 基于仓库目录结构 + README 生成
- **优势**：极低门槛、秒级生成、交互性好
- **局限**：粗粒度（目录/文件级），不分析代码内部结构

#### Rassam（开源）

- **定位**：开源 Repo 可视化器，生成可编辑架构图
- **核心能力**：可编辑图 + AI 聊天同步 + 可导出图表
- **优势**：可编辑性、聊天驱动的探索

#### GitNexus（GitHub 6k+ stars，2026 年初爆火）

- **定位**：零服务端代码智能引擎，浏览器内运行
- **技术路线**：浏览器端构建知识图谱（Knowledge Graph）+ Graph RAG Agent
- **核心能力**：
  - 输入 GitHub URL 或 ZIP，自动生成交互式知识图谱
  - 追踪函数调用、import、类继承、接口实现、执行流
  - 内置 Graph RAG Agent 供 AI 查询
  - MCP 协议支持，可接入 Claude Code / Cursor
  - 预计算结构（聚类、追踪、评分），一次查询返回完整上下文
- **优势**：零服务器纯客户端、MCP 原生、知识图谱级别的深度
- **局限**：浏览器性能瓶颈，超大项目可能较慢

### 1.3 第三梯队：传统代码分析工具

#### Emerge（emerge-viz，Python）

- **定位**：浏览器端交互式代码库依赖可视化工具
- **技术路线**：纯静态分析，Python 实现
- **核心能力**：
  - 扫描源码，计算度量和统计数据
  - 生成依赖图和文件系统图
  - 交互式 Web 应用
  - 支持多种编程语言
- **优势**：纯分析无 AI 依赖、度量丰富
- **局限**：无 AI 语义增强，可视化较传统

#### java-all-call-graph（Java 专用）

- **定位**：Java 方法调用链静态分析工具
- **技术路线**：分析编译后字节码，提取方法间调用关系
- **核心能力**：
  - 批量生成方法向上/向下完整调用链
  - 结果存入关系型数据库，支持 SQL 查询
  - 两阶段架构：静态分析 - 数据生成
- **优势**：Java 生态深度集成、支持字节码分析
- **局限**：仅 Java、无可视化 UI

#### Jarviz（Expedia 开源）

- **定位**：Java 应用依赖分析和可视化
- **技术路线**：字节码分析方法间耦合关系
- **核心能力**：分析 JAR/WAR，揭示方法级依赖图谱
- **优势**：企业级验证（Expedia）
- **局限**：仅 Java、更新不活跃

### 1.4 架构即代码（Architecture as Code）方向

#### Structurizr / C4 Model

- **定位**：将软件架构文档用代码方式管理，核心理念 "Architecture as Code"
- **C4 Model 四层**：
  - Context（系统上下文）→ Container（容器/服务）→ Component（组件）→ Code（代码）
  - 与我们的 L0-L4 多层次视图设计高度对应
- **技术亮点**：
  - Structurizr DSL：用文本定义架构，可版本控制
  - **Spring 组件自动提取**：`structurizr-spring` 插件可自动扫描 Spring 应用的 `@Controller`、`@Service`、`@Repository` 等注解，生成 Component 级别的架构图
  - 支持 PlantUML / Mermaid / Ilograph 等多种渲染器
  - 架构决策记录（ADR）集成
- **对我们的价值**：
  - C4 的分层思想可直接复用到我们的视图设计
  - Spring 组件自动扫描的思路适合 Java/DDD 项目
  - "架构即代码" 的版本化管理理念

#### ArchUnit（Java 架构规则守卫）

- **定位**：Java 架构规则自动检测和强制工具
- **技术路线**：分析编译后字节码，校验架构约束（如分层依赖方向）
- **核心能力**：
  - 定义分层架构规则：`layeredArchitecture().layer("Domain").definedBy("..domain..")` 
  - 检测跨层违规调用（如 Domain 层直接依赖 Infrastructure）
  - 检测循环依赖、命名规范、注解使用等
  - 集成到 CI 流水线，防止架构腐化
- **与可视化的结合**：
  - 可视化层之间的依赖方向，**红色高亮违规边**
  - "架构防腐拦截" — 在 AI 生成代码后自动检测是否破坏既有架构
  - 对 DDD 四层架构的 sample-ddd-project 非常适用

### 1.5 3D 可视化方向

#### Code City（代码城市隐喻）

- **定位**：将代码仓库可视化为一座 3D 城市，建筑=类/文件，高度=代码行数，面积=方法数
- **学术来源**：Richard Wettel 和 Michele Lanza 的经典论文
- **开源实现**：
  - **xinxiaotech/codecity**（GitHub）：Three.js + WebGL 实现的在线代码城市可视化
  - **CodeCity (original)**：Java 实现，用 Moose/Famix 模型
- **核心能力**：
  - 直观展示代码规模分布——"高楼大厦" = 大类，"低矮平房" = 小类
  - 颜色编码：按模块/包分区、按热度/复杂度着色
  - 支持 Git 历史动画，看代码城市的"成长过程"
  - 快速定位"过大的类"（God Class）等设计问题
- **对我们的价值**：
  - 作为 L0 鸟瞰图的一种补充视角
  - 适合回答 "项目整体代码规模分布如何" 的问题
  - 3D 视角对不熟悉代码的人更有吸引力

### 1.6 运行时可视化方向

#### OpenTelemetry + 调用链追踪

- **定位**：通过运行时 trace 数据构建真实的调用链可视化
- **技术路线**：OpenTelemetry SDK → Jaeger/Zipkin 收集 → 可视化
- **核心能力**：
  - 真实运行时调用链（非静态推测）
  - 分布式追踪，跨服务调用一目了然
  - 调用耗时、异常标记、并发分支
- **与静态分析的互补**：
  - 静态分析告诉你"可能的调用关系"，运行时追踪告诉你"实际发生的调用"
  - 对于大量使用反射、动态代理的 Spring 项目，运行时数据更准确
  - 可叠加运行时热度到静态图上（哪些路径被频繁执行）
- **实现方式**：
  - 导入现有 Jaeger/Zipkin JSON trace → 映射到代码图的 method 节点
  - 或集成 OpenTelemetry Java Agent 自动采集

### 1.7 学术研究参考

#### CodeMap（arxiv 2504.04553，2025）

- **来源**：学术论文 "Understanding Codebase like a Professional!"
- **核心贡献**：
  - 研究了专业代码审计员的理解策略
  - 提出 "Chain of Understanding" 方法论
  - 实现 CodeMap 原型：LLM 引导的分层代码理解
  - **关键发现**：相比纯文本 LLM 回答，可视化地图使用率提升 90%，对 LLM 文本依赖降低 79%
- **设计要点**：
  - 动态信息提取与人认知流对齐
  - 层次化代码库可视化的交互切换
  - 从高层概览到具体函数/变量的逐级深入

#### Graph-Driven Development / Repository Planning Graph

- **来源**：微软 ICLR 2026 论文 "ZeroRepo: Repo-level Code Generation through Zero Dependency Graph"
- **核心贡献**：
  - 提出 Repository Planning Graph (RPG)：将代码仓库建模为依赖图，指导 AI 代码生成
  - 零依赖图策略：不依赖已有代码文件，通过图规划的方式让 LLM 理解仓库级别的代码关系
  - 实验证明比 SWE-bench 上的其他方法有显著提升
- **Graph-Driven Development (GDD) 理念**：
  - 将代码关系（依赖、调用、数据流）建模为一等公民的图结构
  - AI Agent 基于图结构做导航和决策，而非逐文件遍历
  - npm 包 `@graphito/core` 已初步实现这一理念
- **对我们的价值**：
  - 验证了"图是代码理解的最佳数据结构"的假设
  - RPG 的图构建方法可参考用于我们的知识图谱生成
  - GDD 理念意味着：我们的可视化工具不仅是"给人看"，也是"给 AI 用"的基础设施

---

## 二、技术选型分析

### 2.1 代码解析层

| 方案 | 语言支持 | 性能 | 精确度 | 易用性 | 推荐场景 |
|------|---------|------|--------|--------|---------|
| **Tree-sitter** | 多语言（40+） | 极快（C 实现，比 JavaParser 快 36 倍） | 语法级（容错解析） | 高（无需编译环境） | 多语言项目、快速原型 |
| **JavaParser** | 仅 Java | 中等 | 语义级（类型解析） | 中（需 Java 环境） | 纯 Java 项目深度分析 |
| **字节码分析** | JVM 语言 | 快 | 最高（含运行时类型） | 低（需编译产物） | 精确调用链分析 |
| **Eclipse JDT** | 仅 Java | 中等 | 最高（完整类型系统） | 低（重量级） | IDE 级别精确分析 |
| **LSP** | 多语言 | 中等 | 语义级 | 高（复用语言服务器） | IDE 集成场景 |

**推荐选择**：Tree-sitter 作为主解析器（速度快、多语言、容错），辅以 JavaParser 做 Java 深度分析。

### 2.2 图渲染层

| 方案 | 适合场景 | 性能（大图） | 定制性 | 交互性 | 学习曲线 |
|------|---------|-------------|--------|--------|---------|
| **React Flow** | 节点编辑器、工作流 | 中等（数百节点） | 极高（React 组件） | 极高 | 中 |
| **Cytoscape.js** | 专业图分析 | 高（万级节点） | 高 | 高 | 中高 |
| **D3.js** | 自定义可视化 | 高 | 极高（底层 API） | 中（需自行实现） | 高 |
| **ECharts Graph** | 快速图表 | 中等 | 中 | 中 | 低 |
| **Mermaid.js** | 静态图表 | 低 | 低（标记语言） | 低 | 极低 |
| **Sigma.js / Graphology** | 超大规模图 | 极高（WebGL） | 中 | 高 | 中 |

**推荐选择**：React Flow 做主交互层（节点可编辑、组件化强），ELK 做布局引擎，大规模图降级到 Sigma.js。

### 2.3 布局算法

| 算法 | 适合场景 | 特点 |
|------|---------|------|
| **ELK（Eclipse Layout Kernel）** | 分层架构图 | 专业层次布局、支持 Compound Graph、有 elkjs 移植 |
| **Dagre** | DAG、流程图 | 轻量、Sugiyama 算法、适合中小图 |
| **Force-directed** | 探索性网络图 | 自然聚类效果、适合发现关系 |
| **Hierarchical（层次）** | 模块分层 | 明确的层级关系展示 |

**推荐选择**：ELK 做主布局（elkjs），配合 Force-directed 做探索视图。

### 2.4 AI 增强层

| 能力 | 技术方案 | 用途 |
|------|---------|------|
| 模块摘要生成 | LLM（Claude/GPT） | 用自然语言描述模块职责 |
| 设计模式识别 | 规则 + LLM | 标注代码中的设计模式 |
| 调用链解读 | LLM | 解释一条调用链的业务含义 |
| 变更影响分析 | 图算法 + LLM | 评估代码变更的影响范围 |
| 智能搜索 | Embedding + 向量检索 | 用自然语言搜索代码结构 |

---

## 三、重点开源项目深度分析

### 3.1 GitNexus - 最值得参考的架构

**为什么重点参考**：与我们的需求最匹配——从代码生成知识图谱，支持 AI Agent 查询。

技术亮点：

- 纯浏览器运行（File System Access API），零服务器依赖
- 知识图谱结构追踪：函数调用、import、类继承、接口实现
- 预计算结构关系（聚类、评分），比运行时 LLM 遍历更高效
- MCP 协议原生支持，可让 AI Agent 直接查询代码图谱
- 交互式图可视化

**我们可借鉴的点**：

- 知识图谱的数据模型设计
- 预计算 + 按需查询的混合策略
- MCP 协议接入让 AI 可查询

### 3.2 CodeBoarding - 最值得参考的产出形式

**为什么重点参考**：聚焦"让人理解代码"这个目标，输出形式最成熟。

技术亮点：

- 静态分析 + LLM 推理的结合方式
- 组件级架构图 + 组件文档 + 导航输出
- 可在 IDE/CI/文档中复用
- 开放标准的代码理解表示

**我们可借鉴的点**：

- "架构图 + 文档" 的配套输出策略
- 组件级别的抽象粒度（不是文件级，不是方法级）

### 3.3 babe051/codeMap - 最值得参考的浏览器端实现

技术亮点：

- 浏览器原生可视化引擎（File System Access API）
- 支持 JS/TS、Python、Java/Kotlin、Go、C/C++、Dart
- 导出 AI 优化的 map 供 LLM context 使用
- 不上传代码，全部本地运行

### 3.4 POLPROG-TECH/CodeMap - 最值得参考的 CLI 工具

技术亮点：

- Python CLI 工具，扫描仓库生成单文件 HTML 可视化
- 提取模块级依赖、git ownership、code churn（代码热度）
- D3.js 生成交互式架构图
- 框架无关，支持 Python/JS/TS/JSX/TSX

### 3.5 Code Canvas (VS Code) - 最值得参考的技术实现

技术亮点：

- 使用 React Flow + ELK 布局实现文件级依赖图
- 基于 import 语句构建依赖关系
- Webview 内渲染，与 VS Code 深度集成
- 支持 JS/TS 和 Python

---

## 四、技术设计方案

### 4.1 整体架构

```
┌─────────────────────────────────────────────────────────────┐
│                    交互式 Web UI                              │
│  React + React Flow (节点图) + ELK (布局) + Monaco (代码预览)  │
├─────────────────────────────────────────────────────────────┤
│                    API / 数据层                               │
│  知识图谱数据模型 (JSON Graph) + 查询接口 + AI 增强接口        │
├─────────────────────────────────────────────────────────────┤
│                    分析引擎                                   │
│  Tree-sitter (多语言解析) + JavaParser (Java 深度) + Git 分析  │
├─────────────────────────────────────────────────────────────┤
│                    数据源                                     │
│  本地代码仓库 / GitHub URL / ZIP 上传                         │
└─────────────────────────────────────────────────────────────┘
         ↕                            ↕
   AI 增强模块                    MCP Server
  (LLM 摘要/解读)              (供 AI Agent 查询)
```

### 4.2 数据模型设计

核心图数据结构：

```typescript
// 节点类型
interface GraphNode {
  id: string;
  type: 'module' | 'package' | 'class' | 'interface' | 'method' | 'field';
  name: string;
  path: string;           // 文件路径
  location?: {            // 代码位置
    startLine: number;
    endLine: number;
  };
  metadata: {
    visibility?: 'public' | 'private' | 'protected';
    isAbstract?: boolean;
    annotations?: string[];
    description?: string;  // AI 生成的描述
    metrics?: {
      linesOfCode: number;
      complexity: number;
      churn: number;       // git 变更频率
    };
  };
  children?: string[];     // 子节点 ID（分层结构）
}

// 边类型
interface GraphEdge {
  id: string;
  source: string;
  target: string;
  type: 'extends' | 'implements' | 'depends' | 'calls' | 'imports' | 'injects';
  metadata?: {
    weight?: number;       // 调用频次/依赖强度
    description?: string;  // AI 生成的关系描述
  };
}

// 图层次
interface CodeGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  layers: Layer[];         // 分层信息（对应 DDD 各层）
  clusters: Cluster[];     // 聚类信息
}
```

### 4.3 多层次视图设计

```
L0: 系统鸟瞰图
├── 展示 Maven 模块间的依赖关系
├── 节点 = Maven Module
├── 边 = pom.xml 依赖声明
└── 布局 = ELK 层次布局

L1: 模块内部图
├── 展示包(package)结构和关键类
├── 节点 = Package / 核心 Class
├── 边 = 包间依赖 / 类间引用
└── 布局 = 层次 + 分组

L2: 类关系图
├── 展示类的继承、实现、组合关系
├── 节点 = Class / Interface
├── 边 = extends / implements / @Autowired
└── 布局 = UML 风格层次布局

L3: 调用链图
├── 展示一次请求从入口到出口的方法调用
├── 节点 = Method
├── 边 = 方法调用
└── 布局 = 序列/流程布局

L4: 数据流图
├── 展示数据对象的转换链路
├── 节点 = DTO / Model / DO
├── 边 = 转换/映射
└── 布局 = 流式布局
```

### 4.4 分析引擎设计

```
输入：代码仓库路径
     │
     ▼
┌─── Phase 1: 结构提取 ───┐
│ ├─ 扫描文件系统            │
│ ├─ Tree-sitter 解析 AST   │
│ ├─ 提取 class/interface    │
│ ├─ 提取 method/field       │
│ └─ 提取 import/依赖        │
└─────────────────────────┘
     │
     ▼
┌─── Phase 2: 关系构建 ───┐
│ ├─ 继承/实现关系          │
│ ├─ 方法调用关系           │
│ ├─ 依赖注入关系           │
│ ├─ 模块间依赖             │
│ └─ 数据转换关系           │
└─────────────────────────┘
     │
     ▼
┌─── Phase 3: 度量计算 ───┐
│ ├─ 代码行数/复杂度        │
│ ├─ Git 变更频率(churn)    │
│ ├─ 耦合度/内聚度          │
│ └─ 节点重要性评分          │
└─────────────────────────┘
     │
     ▼
┌─── Phase 4: AI 增强 ────┐
│ ├─ 模块/类摘要生成        │
│ ├─ 设计模式识别           │
│ ├─ 业务含义标注           │
│ └─ 聚类/分组建议          │
└─────────────────────────┘
     │
     ▼
输出：CodeGraph JSON
```

### 4.5 技术栈确定

| 层 | 选择 | 理由 |
|----|------|------|
| 代码解析（主） | Tree-sitter (Node.js bindings) | 快速、多语言、容错、无需编译环境 |
| 代码解析（Java 深度） | JavaParser (Java) | 精确类型推断、Spring 注解理解 |
| 图数据模型 | 自定义 JSON + Graphology (JS) | 灵活、有图算法支持 |
| 前端框架 | React + TypeScript + Vite | 生态成熟、组件化强 |
| 图渲染 | React Flow + @xyflow/react | 节点式 UI 最成熟库、支持自定义节点 |
| 布局引擎 | elkjs (ELK) + dagre | ELK 层次布局专业、dagre 轻量补充 |
| 代码预览 | Monaco Editor | VS Code 同款、语法高亮 |
| AI 增强 | LLM API (可配置) | 支持多种模型、按需调用 |
| CLI 工具 | Node.js | 与前端同栈、便于打包 |
| 构建 | Vite + Turborepo | 快速、monorepo 管理 |

### 4.6 架构防腐拦截（Architecture Guard）

这是一个关键的差异化能力。在 AI Coding 时代，大量代码由 AI 生成，**架构规则容易被无意中破坏**。我们需要在可视化中内置架构规则守卫：

**核心理念**：可视化不仅是"展示"，也是"守护"——在代码图上实时标记违反架构规则的边。

**具体实现**：

```
┌─────────────────────────────────────────────────┐
│           Architecture Guard Layer               │
├─────────────────────────────────────────────────┤
│                                                  │
│  1. 规则定义（Rules）                              │
│     ├─ DDD 分层规则：Domain 不能依赖 Infrastructure │
│     ├─ 循环依赖检测：模块间不能形成环                 │
│     ├─ 依赖方向：上层可依赖下层，反之不可            │
│     └─ 自定义规则：用户可定义禁止/允许的依赖关系      │
│                                                  │
│  2. 实时检测（Detection）                          │
│     ├─ 在代码图构建时自动校验所有边                  │
│     ├─ 违规边标记为红色/虚线 + 告警图标              │
│     └─ 生成违规报告（可集成到 CI）                   │
│                                                  │
│  3. AI 生成代码守护                                │
│     ├─ AI 提交代码后，增量分析新增/修改的文件         │
│     ├─ 自动检测新代码是否引入架构违规                 │
│     └─ 在 MCP 接口中暴露，AI Agent 可自查            │
│                                                  │
└─────────────────────────────────────────────────┘
```

**灵感来源**：ArchUnit（Java 字节码级规则校验）+ dependency-cruiser（JS/TS 依赖规则）。我们做的是把规则违规**可视化地呈现在代码图上**，而不仅是一个命令行报告。

**对 sample-ddd-project 的示例规则**：

- `domain` 层不能 import `infrastructure` 包
- `application` 层不能直接 import `api.controller` 包
- `domain.model` 不能依赖 `domain.service`（模型应独立于服务）
- 任何 `@Entity` 类不能出现在 `api` 层

### 4.7 运行时追踪可视化

**静态分析 + 运行时追踪的融合**：

```
┌── 静态图层 ──┐    ┌── 运行时图层 ──┐    ┌── 融合视图 ──┐
│ 所有可能的    │    │ 实际发生的     │    │ 静态边(灰色)  │
│ 调用关系      │ +  │ 调用关系       │ =  │ 运行时边(蓝色)│
│ (推测)       │    │ (真实)         │    │ 热度着色      │
└──────────────┘    └──────────────┘    └──────────────┘
```

**数据来源**：

- 导入 OpenTelemetry/Jaeger 的 trace JSON（最小侵入）
- 或提供 Java Agent 自动采集 trace
- trace 中的 span → 映射到代码图中的 method 节点

**可视化效果**：

- 节点热度：被调用次数越多，节点颜色越"热"（蓝→绿→黄→红）
- 边粗细：调用频率高的边更粗
- 耗时标注：在边上标注平均/P99 耗时
- 异常高亮：有异常的调用路径标红

### 4.8 架构演进可视化（Architecture Evolution）

**结合 Git 历史的架构变迁动画**：

- 按时间线回放代码图的变化：模块的出现、增长、重构、消亡
- "Code City" 视角：用 3D 城市隐喻展示代码规模随时间的变化
- 变更热图：哪些模块改动最频繁（高风险区域）
- 架构 drift 检测：对比"设计时架构"与"实际架构"的偏移

### 4.9 与竞品的差异化定位

| 维度 | 我们的定位 | 竞品不足 |
|------|-----------|---------|
| **深度** | 从模块到方法的完整钻取 | GitDiagram 只到文件级 |
| **Java 理解** | 理解 Spring DI、DDD 分层 | 通用工具不懂框架语义 |
| **AI 协作** | MCP 协议让 AI Agent 可查询 | 多数产品仅人使用 |
| **变更叠加** | git diff 影响可视化 | 多数只展示静态结构 |
| **本地运行** | 全部本地，代码不上传 | CodeViz 等需联网 |
| **可编程** | CLI + API，可集成到流程中 | 多数只有 GUI |
| **架构守护** | 内置架构规则检测 + 违规可视化 | 无（ArchUnit 只有 CLI） |
| **运行时融合** | 静态图 + 运行时 trace 叠加 | 要么纯静态，要么纯 APM |
| **演进视角** | Git 历史动画 + 架构 drift | 多数只看当前快照 |
| **Graph-Native** | 图作为一等公民，AI 和人共用 | 可视化只是"给人看" |

---

## 五、实施路径

### Phase 0: 技术验证（1-2 天）

用 Tree-sitter 解析 sample-ddd-project 的 domain 层，提取类关系，用 React Flow 渲染一个交互式类图。验证端到端可行性。

### Phase 1: MVP - 结构分析 + 基础可视化（1-2 周）

- Tree-sitter Java 解析器
- 提取模块/包/类/接口/继承/实现
- React Flow 多层次图渲染
- ELK 层次布局
- 点击钻取：模块 → 包 → 类

### Phase 2: 深度分析（2-3 周）

- 方法调用关系提取
- 依赖注入关系识别
- Git churn 分析
- 搜索聚焦功能

### Phase 3: 架构守护（1-2 周）

- 定义架构规则 DSL（参考 ArchUnit + dependency-cruiser）
- DDD 分层规则内置：domain ↛ infrastructure, domain ↛ api
- 在图上红色高亮违规边
- 生成架构健康度报告
- CI 集成：新代码推送时自动检测架构违规

### Phase 4: AI 增强 + MCP（2-3 周）

- LLM 摘要生成（模块/类/调用链）
- 自然语言搜索代码图
- 变更影响分析（输入 git diff，输出影响节点子图）
- MCP Server 接入（让 AI Agent 可查询代码图）
- AI 生成代码后自动架构违规检测

### Phase 5: 运行时融合（2-3 周）

- 导入 OpenTelemetry/Jaeger trace JSON
- Trace span → method 节点映射
- 运行时热度着色叠加到静态图
- 调用耗时/异常可视化
- 静态推测 vs 运行时真实的对比视图

### Phase 6: 演进视角 + 3D（2-4 周）

- Git 历史分析：代码图按时间线变化动画
- Code City 3D 视图（Three.js/WebGL）
- 变更热图：高风险区域标识
- 架构 drift 检测：当前代码 vs 设计意图的偏移度量

### Phase 7: 产品化（持续）

- CLI 工具打包（`npx code-visualizer analyze ./project`）
- 增量更新（watch 模式）
- 更多语言支持（TypeScript、Python、Go）
- 团队协作功能（共享标注、架构决策记录）
- VS Code / JetBrains 插件集成

---

## 六、关键参考资源

### 论文

- [CodeMap: Understanding Codebase like a Professional (arxiv 2504.04553)](https://arxiv.org/html/2504.04553v2) - 层次化代码理解的学术基础
- [ZeroRepo: Repo-level Code Generation through Zero Dependency Graph (ICLR 2026)](https://arxiv.org/) - 微软 Repository Planning Graph，图驱动代码生成
- [Code City (Wettel & Lanza)](https://wettel.github.io/codecity.html) - 经典 3D 代码城市可视化论文

### GitHub 项目

- [GitNexus](https://github.com/abhigyanpatwari/GitNexus) - 零服务器知识图谱引擎
- [CodeBoarding](https://github.com/CodeBoarding/CodeBoarding) - 静态分析 + LLM 架构图
- [GitDiagram](https://github.com/ahmedkhaleel2004/gitdiagram) - LLM + Mermaid 快速可视化
- [Emerge](https://github.com/glato/emerge) - 多语言代码依赖图
- [java-all-call-graph](https://github.com/Adrninistrator/java-all-call-graph) - Java 调用链分析
- [Jarviz](https://github.com/ExpediaGroup/jarviz) - Java 字节码依赖分析
- [POLPROG-TECH/CodeMap](https://github.com/polprog-tech/CodeMap) - CLI 生成 HTML 架构图
- [babe051/codeMap](https://github.com/babe051/codeMap) - 浏览器端依赖图引擎
- [Code Canvas (VS Code)](https://github.com/waLLxAck/code-canvas) - React Flow + ELK 实现
- [xinxiaotech/codecity](https://github.com/xinxiaotech/codecity) - Three.js 代码城市 3D 可视化
- [ArchUnit](https://github.com/TNG/ArchUnit) - Java 架构规则自动检测
- [dependency-cruiser](https://github.com/sverweij/dependency-cruiser) - JS/TS 依赖规则校验 + 可视化
- [Structurizr](https://github.com/structurizr) - C4 Model "Architecture as Code" 工具链
- [@graphito/core](https://www.npmjs.com/package/@graphito/core) - Graph-Driven Development 基础库

### 技术库

- [React Flow](https://reactflow.dev/) - 节点式 UI 库
- [elkjs](https://github.com/kieler/elkjs) - ELK 布局引擎 JS 版
- [Dagre](https://github.com/dagrejs/dagre) - DAG 布局
- [Tree-sitter](https://tree-sitter.github.io/) - 增量语法解析
- [Graphology](https://graphology.github.io/) - JS 图数据结构 + 算法
- [Sigma.js](https://www.sigmajs.org/) - WebGL 大规模图渲染
- [Three.js](https://threejs.org/) - WebGL 3D 引擎（Code City 实现）
- [OpenTelemetry](https://opentelemetry.io/) - 分布式追踪标准
- [Jaeger](https://www.jaegertracing.io/) - 分布式追踪 UI & 后端

### 产品参考

- [Vxplain](https://www.vxplain.com/) - AI 架构图 + Call Graph
- [CodeViz](https://marketplace.visualstudio.com/items?itemName=CodeViz.codeviz) - VS Code 代码地图
- [Codemap.app](https://codemap.app/) - 在线代码图可视化
- [Sourcegraph](https://sourcegraph.com/) - 代码搜索与理解平台
- [Structurizr Online](https://structurizr.com/) - C4 Model 在线架构图平台

---

## 七、综合分析结论

### 7.1 关键洞察总结

通过本次综合调研（覆盖竞品分析、学术前沿、技术选型、Google Agent 深度分析），得出以下核心洞察：

**1. "图" 是代码理解的最佳数据结构**：从 GitNexus 的知识图谱、微软的 RPG 论文、到 GDD 理念，业界共识越来越明确——代码的本质是一个图，而不是一组文件。我们的工具应以图为核心数据模型。

**2. 静态 + 运行时 = 完整画面**：纯静态分析无法捕捉 Spring 动态代理、反射调用等运行时行为；纯 APM 工具又缺乏代码结构上下文。两者叠加才能给出完整、准确的代码画面。

**3. 可视化的价值不仅是"展示"，更是"守护"**：Architecture Guard 是本方案最重要的差异化能力。在 AI 大量生成代码的时代，自动检测架构违规并可视化呈现，比事后人工 review 高效得多。

**4. 为 AI 和人共建**：MCP 协议让 AI Agent 可以查询代码图，这意味着我们的可视化工具不仅是人的辅助，更是 AI coding 工具链的基础设施。这个定位是独特的。

**5. 多层次钻取是核心交互**：从 CodeMap 论文的用户研究到 C4 Model 的分层哲学，分层钻取（L0→L1→L2→L3→L4）是代码可视化的最佳交互模式。

### 7.2 推荐实施优先级

| 优先级 | 能力 | 理由 |
|--------|------|------|
| P0 | 静态分析 + 多层次图渲染 | 核心功能，其他一切的基础 |
| P0 | 架构防腐拦截 | AI coding 时代最刚需的能力 |
| P1 | MCP Server | 让 AI Agent 可查询，实现 "Graph-Native" |
| P1 | Git diff 变更可视化 | Code Review 场景核心需求 |
| P2 | LLM 语义增强 | 自然语言摘要 + 搜索 |
| P2 | 运行时 trace 融合 | 补全动态行为，需要环境配合 |
| P3 | Code City 3D | 惊艳但非必须，可作为特色功能 |
| P3 | 架构演进动画 | 分析价值高但实现复杂 |
