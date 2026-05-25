#!/usr/bin/env node
import { resolve } from 'path';
import { writeFileSync, mkdirSync } from 'fs';
import { scanProject, printSummary } from './project-scanner.js';
import { generateCapabilityMap } from '../llm/capability-generator.js';
import chalk from 'chalk';
import { config } from 'dotenv';

config();

const projectPath = process.argv[2];
if (!projectPath) {
  console.error(chalk.red('用法: tsx src/parser/cli.ts <项目路径>'));
  process.exit(1);
}

const resolvedPath = resolve(projectPath);
console.log(chalk.bold('\n🚀 code-visualizer - Phase 0 技术验证'));

try {
  // Step 1: 扫描项目
  const skeleton = await scanProject(resolvedPath);
  printSummary(skeleton);

  // Step 2: 写出骨架 JSON（调试用）
  mkdirSync('output', { recursive: true });
  writeFileSync('output/skeleton.json', JSON.stringify(skeleton, null, 2));
  console.log(chalk.gray('\n  骨架已写出到 output/skeleton.json'));

  // Step 3: 调用 LLM 生成 L0 功能地图
  const capabilityMap = await generateCapabilityMap(skeleton);

  // Step 4: 写出功能地图 JSON
  writeFileSync('output/capability-map.json', JSON.stringify(capabilityMap, null, 2));
  console.log(chalk.green('\n  ✓ 功能地图已写出到 output/capability-map.json'));

  // Step 5: 打印摘要
  console.log(chalk.bold('\n📋 功能地图摘要:'));
  console.log(`  系统: ${capabilityMap.systemName}`);
  console.log(`  描述: ${capabilityMap.systemDescription}`);
  console.log(`\n  核心能力 (${capabilityMap.nodes.length} 个):`);
  for (const node of capabilityMap.nodes) {
    console.log(`    • ${chalk.cyan(node.name)}: ${node.description}`);
  }
  if (capabilityMap.edges.length > 0) {
    console.log(`\n  能力关系 (${capabilityMap.edges.length} 条):`);
    for (const edge of capabilityMap.edges) {
      console.log(`    ${edge.source} --[${edge.relation}]--> ${edge.target}: ${edge.label}`);
    }
  }

  console.log(chalk.bold.green('\n✅ Phase 0 验证完成！'));
  console.log(chalk.gray('   启动 web 服务查看可视化: pnpm dev'));

} catch (err) {
  console.error(chalk.red('\n❌ 出错了:'), err);
  process.exit(1);
}
