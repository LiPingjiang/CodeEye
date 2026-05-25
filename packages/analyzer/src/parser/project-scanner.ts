import { glob } from 'glob';
import { basename } from 'path';
import chalk from 'chalk';
import { parseJavaFile } from './java-parser.js';
import type { ProjectSkeleton, PackageSkeleton, ClassSkeleton } from '../types.js';

// ─── 将类按包名分组 ─────────────────────────────────────────────────────────

function groupByPackage(classes: ClassSkeleton[], rootPath: string): PackageSkeleton[] {
  const map = new Map<string, { path: string; classes: ClassSkeleton[] }>();

  for (const cls of classes) {
    const pkg = cls.packageName || '(default)';
    if (!map.has(pkg)) {
      // 推算包路径：把包名转成路径
      const relPath = pkg.replace(/\./g, '/');
      map.set(pkg, { path: `${rootPath}/${relPath}`, classes: [] });
    }
    map.get(pkg)!.classes.push(cls);
  }

  return Array.from(map.entries())
    .map(([name, { path, classes }]) => ({ name, path, classes }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ─── 扫描整个项目 ───────────────────────────────────────────────────────────

export async function scanProject(rootPath: string): Promise<ProjectSkeleton> {
  console.log(chalk.cyan(`\n🔍 扫描项目: ${rootPath}`));

  // 找所有 Java 文件（排除 test 和 build 目录）
  const javaFiles = await glob('**/*.java', {
    cwd: rootPath,
    absolute: true,
    ignore: [
      '**/test/**',
      '**/Test*.java',
      '**/*Test.java',
      '**/target/**',
      '**/build/**',
      '**/.git/**',
    ],
  });

  console.log(chalk.gray(`  找到 ${javaFiles.length} 个 Java 文件`));

  // 解析所有文件
  const allClasses: ClassSkeleton[] = [];
  let parsed = 0;

  for (const file of javaFiles) {
    const classes = parseJavaFile(file);
    allClasses.push(...classes);
    parsed++;
    if (parsed % 50 === 0) {
      process.stdout.write(chalk.gray(`  已解析 ${parsed}/${javaFiles.length}...\r`));
    }
  }

  console.log(chalk.green(`  ✓ 解析完成，提取到 ${allClasses.length} 个类/接口`));

  const packages = groupByPackage(allClasses, rootPath);
  const projectName = basename(rootPath);

  return {
    projectName,
    rootPath,
    packages,
    totalClasses: allClasses.length,
  };
}

// ─── 将骨架转为 LLM 可读的文本格式 ─────────────────────────────────────────

export function skeletonToText(skeleton: ProjectSkeleton): string {
  const lines: string[] = [
    `Project: ${skeleton.projectName}`,
    `Total Classes: ${skeleton.totalClasses}`,
    '',
  ];

  for (const pkg of skeleton.packages) {
    // 过滤掉太小的包（只有 1 个内部类/DTO 等）
    if (pkg.classes.length === 0) continue;

    lines.push(`Package: ${pkg.name} (${pkg.classes.length} classes)`);

    for (const cls of pkg.classes) {
      const annots = cls.annotations.length > 0 ? ` (${cls.annotations.join(', ')})` : '';
      const ext = cls.superClass ? ` extends ${cls.superClass}` : '';
      const impl = cls.interfaces.length > 0 ? ` implements ${cls.interfaces.join(', ')}` : '';

      lines.push(`  ${cls.type === 'interface' ? 'Interface' : 'Class'}: ${cls.name}${annots}${ext}${impl}`);

      if (cls.dependencies.length > 0) {
        lines.push(`    Dependencies: ${cls.dependencies.join(', ')}`);
      }

      // 只输出 public 方法（已在解析时过滤）
      const publicMethods = cls.methods.filter(m => m.isPublic);
      if (publicMethods.length > 0) {
        lines.push('    Methods:');
        for (const method of publicMethods.slice(0, 10)) { // 每个类最多 10 个方法
          const params = method.params.join(', ');
          const annots = method.annotations.length > 0 ? ` [${method.annotations.join(', ')}]` : '';
          lines.push(`      - ${method.name}(${params}): ${method.returnType}${annots}`);
        }
        if (publicMethods.length > 10) {
          lines.push(`      ... and ${publicMethods.length - 10} more methods`);
        }
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

// ─── 统计摘要 ────────────────────────────────────────────────────────────────

export function printSummary(skeleton: ProjectSkeleton): void {
  console.log(chalk.bold('\n📊 项目结构摘要:'));
  console.log(`  包数量: ${skeleton.packages.length}`);
  console.log(`  类数量: ${skeleton.totalClasses}`);

  // 按注解统计
  const annotationCount: Record<string, number> = {};
  for (const pkg of skeleton.packages) {
    for (const cls of pkg.classes) {
      for (const ann of cls.annotations) {
        annotationCount[ann] = (annotationCount[ann] || 0) + 1;
      }
    }
  }

  const topAnnotations = Object.entries(annotationCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);

  if (topAnnotations.length > 0) {
    console.log('\n  主要注解分布:');
    for (const [ann, count] of topAnnotations) {
      console.log(`    ${ann}: ${count}`);
    }
  }
}
