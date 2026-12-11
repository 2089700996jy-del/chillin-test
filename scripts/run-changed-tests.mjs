#!/usr/bin/env node
/**
 * 本地精准变更测试执行器（npm run test:changed）
 *
 * 用法：
 *   npm run test:changed                          # 分析 chillin 的 HEAD~1..HEAD 并仅运行受影响 L2 + Playwright specs
 *   npm run test:changed -- --working-tree        # 分析 chillin 未提交工作区变更
 *   npm run test:changed -- --base <sha>          # 指定基线 SHA
 *   npm run test:changed -- --files <a.js,b.js>   # 手动指定变更文件测试
 *   npm run test:changed -- --dry-run             # 仅打印精准执行计划，不真正执行测试
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TEST_ROOT, TMP_DIR } from '../src/env/ports.mjs';

const rawArgs = process.argv.slice(2);
const dryRun = rawArgs.includes('--dry-run');
const analyzerArgs = rawArgs.filter((a) => a !== '--dry-run');

const analyzeRes = spawnSync(
    process.execPath,
    [path.join(TEST_ROOT, 'scripts/analyze-impact.mjs'), ...analyzerArgs],
    { cwd: TEST_ROOT, stdio: 'inherit' }
);
if (analyzeRes.status !== 0) {
    process.exit(analyzeRes.status || 1);
}

const reportPath = path.join(TMP_DIR, 'impact-report.json');
if (!fs.existsSync(reportPath)) {
    console.error('[test:changed] 未找到 impact-report.json');
    process.exit(1);
}
const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
const plan = report.executionPlan || { mode: 'full', l2Tests: ['ALL'], e2eSpecs: ['ALL'] };

if (dryRun) {
    console.log('\n[test:changed --dry-run] 计划已生成，跳过实际执行。');
    process.exit(0);
}

if (plan.mode === 'skip') {
    console.log('\n[test:changed] 仅涉及文档/非运行时文件，跳过 L2 与 Playwright E2E。');
    process.exit(0);
}

const runStep = (cmd, args, label) => {
    console.log(`\n[test:changed] >>> ${label}: ${cmd} ${args.join(' ')}`);
    const res = spawnSync(cmd, args, {
        cwd: TEST_ROOT,
        stdio: 'inherit',
        shell: process.platform === 'win32',
        env: { ...process.env, QA_TIER: plan.mode },
    });
    if (res.status !== 0) {
        process.exit(res.status || 1);
    }
};

if (plan.mode === 'full') {
    runStep('npm', ['run', 'test:l2'], 'Full L2');
    runStep('npx', ['playwright', 'test'], 'Full Playwright E2E');
    process.exit(0);
}

if (plan.l2Tests.length > 0) {
    runStep(process.execPath, ['--test', ...plan.l2Tests], `Targeted L2 (${plan.l2Tests.length})`);
}
if (plan.e2eSpecs.length > 0) {
    runStep('npx', ['playwright', 'test', ...plan.e2eSpecs], `Targeted Playwright E2E (${plan.e2eSpecs.length})`);
}
