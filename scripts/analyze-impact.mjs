#!/usr/bin/env node
/**
 * Chillin 变更影响分析、ESM 反向依赖图追踪与精准测试规划器
 *
 * 用法：
 *   node scripts/analyze-impact.mjs [--base HEAD~1] [--head HEAD] [--json]
 *   node scripts/analyze-impact.mjs --working-tree [--json]
 *   node scripts/analyze-impact.mjs --files public/js/reader-core.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { CHILLIN_ROOT, TEST_ROOT, TMP_DIR } from '../src/env/ports.mjs';

const TIER_RANK = { smoke: 1, core: 2, full: 3 };
const ZERO_SHA = /^0+$/;
const SAFE_GIT_REF_RE = /^(?!-)[A-Za-z0-9_./~^-]{1,128}$/;

/** 入口汇聚枢纽：反向依赖扩散在这些总调度入口处停止，避免单个子模块改动通过总入口误扩散成全站 full */
const ENTRY_HUBS = new Set([
    'workers/api.js',
    'workers/src/core/maintenance.js',
    'public/app.js',
    'public/web/app.js',
    'public/js/feature-loader.js',
    'public/js/api.js',
    'public/js/router.js',
]);

/** 子域总线枢纽：命中本身（触发对应子域测试），但不再穿透向外扩散到无关上游调用方 */
const STOP_TRAVERSE_HUBS = new Set([
    'workers/src/bot/bot-claw.js',
    'workers/src/bot/bot-commands.js',
]);

export function isSafeGitRef(ref) {
    return typeof ref === 'string' && SAFE_GIT_REF_RE.test(ref) && !ref.includes('..') && !ref.includes('@{');
}

function parseArgs(argv) {
    const out = { base: 'HEAD~1', head: 'HEAD', baseExplicit: false, requireBase: false, workingTree: false, files: null, json: false, noWrite: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--base' && argv[i + 1]) {
            out.base = argv[++i];
            out.baseExplicit = true;
        } else if (a === '--head' && argv[i + 1]) {
            out.head = argv[++i];
        } else if (a === '--require-base') {
            out.requireBase = true;
        } else if (a === '--working-tree') {
            out.workingTree = true;
        } else if (a === '--files' && argv[i + 1]) {
            out.files = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
        } else if (a === '--json') {
            out.json = true;
        } else if (a === '--no-write') {
            out.noWrite = true;
        }
    }
    return out;
}

function runGit(args) {
    return execFileSync('git', args, { cwd: CHILLIN_ROOT, encoding: 'utf8' });
}

function commitExists(ref) {
    if (!isSafeGitRef(ref) || ZERO_SHA.test(ref)) return false;
    try {
        execFileSync('git', ['cat-file', '-e', `${ref}^{commit}`], { cwd: CHILLIN_ROOT, stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

export function resolveDiffInputs(baseArg, headArg, baseExplicit = true) {
    if (!isSafeGitRef(headArg) || !commitExists(headArg)) {
        return {
            mode: 'unresolved',
            base: null,
            head: 'HEAD',
            baselineResolved: false,
            note: `invalid or unavailable head ref (${String(headArg || '').slice(0, 40)}); escalating to full`,
        };
    }

    if (commitExists(baseArg)) {
        return { mode: 'range', base: baseArg, head: headArg, baselineResolved: true };
    }

    const reason = !isSafeGitRef(baseArg)
        ? `unsafe or invalid base ref (${String(baseArg || '').slice(0, 40)})`
        : ZERO_SHA.test(baseArg)
            ? 'zero before SHA (initial push/new branch)'
            : `unavailable base ref (${baseArg})`;

    const parentRef = `${headArg}~1`;
    if (!baseExplicit && commitExists(parentRef)) {
        return { mode: 'range', base: parentRef, head: headArg, baselineResolved: true };
    }

    return {
        mode: commitExists(parentRef) ? 'range-unverified' : 'initial',
        base: commitExists(parentRef) ? parentRef : null,
        head: headArg,
        baselineResolved: false,
        note: `${reason}; escalating to full`,
    };
}

function getChangedFiles(diffInfo) {
    if (diffInfo.mode === 'unresolved') return [];
    if (diffInfo.mode === 'working-tree') {
        const raw = runGit(['-c', 'core.quotePath=false', 'status', '--porcelain']);
        const entries = [];
        for (const line of raw.split(/\r?\n/)) {
            if (!line.trim()) continue;
            const statusCode = line.slice(0, 2).trim();
            const filePart = line.slice(3).trim();
            if (!filePart) continue;
            if (filePart.includes(' -> ')) {
                const [oldF, newF] = filePart.split(' -> ').map((s) => s.trim());
                if (oldF) entries.push({ status: 'D', file: oldF });
                if (newF) entries.push({ status: 'A', file: newF });
            } else {
                const st = statusCode.includes('D') ? 'D' : (statusCode.includes('?') || statusCode.includes('A') ? 'A' : 'M');
                entries.push({ status: st, file: filePart });
            }
        }
        return entries;
    }
    if (diffInfo.mode === 'initial') {
        const raw = runGit(['-c', 'core.quotePath=false', 'diff-tree', '--no-commit-id', '--name-status', '-r', diffInfo.head]);
        return parseNameStatus(raw);
    }
    const raw = runGit(['-c', 'core.quotePath=false', 'diff', '--name-status', `${diffInfo.base}..${diffInfo.head}`]);
    return parseNameStatus(raw);
}

export function parseNameStatus(raw) {
    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(/\t+/);
        const status = parts[0] || 'M';
        if ((status.startsWith('R') || status.startsWith('C')) && parts.length >= 3) {
            if (status.startsWith('R')) {
                entries.push({ status: 'D', file: parts[1] });
            }
            entries.push({ status: 'A', file: parts[2] });
        } else if (parts[1]) {
            entries.push({ status: status[0], file: parts[1] });
        }
    }
    return entries;
}

/**
 * 扫描 chillin 源码构建 ESM 反向依赖图：targetFile -> Set<importerFile>
 */
export function buildReverseImportGraph(chillinRoot = CHILLIN_ROOT) {
    const reverse = new Map();
    const scanRoots = ['public', 'workers', 'functions'];

    const files = [];
    const walk = (dir) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === 'node_modules' || entry.name === 'vendor' || entry.name.startsWith('.')) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) files.push(full);
        }
    };
    for (const sub of scanRoots) walk(path.join(chillinRoot, sub));

    const addEdge = (targetRel, importerRel) => {
        if (targetRel === importerRel) return;
        let set = reverse.get(targetRel);
        if (!set) {
            set = new Set();
            reverse.set(targetRel, set);
        }
        set.add(importerRel);
    };

    const importSpecRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]|import\s*\(\s*['"`](\.[^'"`${}]+)/g;

    for (const absFile of files) {
        const importerRel = path.relative(chillinRoot, absFile).replace(/\\/g, '/');
        let code;
        try {
            code = fs.readFileSync(absFile, 'utf8');
        } catch {
            continue;
        }
        const dir = path.dirname(absFile);
        for (const m of code.matchAll(importSpecRe)) {
            const rawSpec = (m[1] || m[2] || '').split('?')[0].split('#')[0];
            if (!rawSpec || !rawSpec.startsWith('.')) continue;
            const resolvedAbs = path.resolve(dir, rawSpec);
            const targetRel = path.relative(chillinRoot, resolvedAbs).replace(/\\/g, '/');
            if (!targetRel.startsWith('..') && (targetRel.endsWith('.js') || targetRel.endsWith('.mjs'))) {
                addEdge(targetRel, importerRel);
            }
        }
    }
    return reverse;
}

/**
 * 沿反向依赖图展开所有受影响的下游模块（遇到总入口枢纽时停止继续外溢，避免误触发全量）。
 */
export function expandWithDependents(changedFiles, reverseGraph, maxDepth = 4) {
    const directSet = new Set(changedFiles);
    const expanded = new Set(changedFiles);
    const traces = [];
    const queue = changedFiles.map((file) => ({ file, depth: 0, chain: [file] }));

    while (queue.length > 0) {
        const { file, depth, chain } = queue.shift();
        if (depth >= maxDepth) continue;
        const importers = reverseGraph.get(file);
        if (!importers) continue;
        for (const imp of importers) {
            if (ENTRY_HUBS.has(imp)) continue;
            if (expanded.has(imp)) continue;
            expanded.add(imp);
            const nextChain = [...chain, imp];
            if (!directSet.has(imp)) {
                traces.push({ source: chain[0], impacted: imp, chain: nextChain });
            }
            if (!STOP_TRAVERSE_HUBS.has(imp)) {
                queue.push({ file: imp, depth: depth + 1, chain: nextChain });
            }
        }
    }

    return {
        expandedFiles: Array.from(expanded),
        propagatedFiles: Array.from(expanded).filter((f) => !directSet.has(f)),
        dependencyTraces: traces,
    };
}

function detectApiRouteChanges(diffInfo, changedFiles) {
    if (!changedFiles.includes('workers/api.js') || !diffInfo.base) return [];
    try {
        const diff = runGit(['diff', '-U0', `${diffInfo.base}..${diffInfo.head}`, '--', 'workers/api.js']);
        const routes = new Set();
        for (const line of diff.split(/\r?\n/)) {
            if (!line.startsWith('+') || line.startsWith('+++')) continue;
            for (const m of line.matchAll(/['"`](\/api\/[a-zA-Z0-9_/-]+)['"`]/g)) {
                routes.add(m[1]);
            }
        }
        return Array.from(routes);
    } catch {
        return [];
    }
}

function writeGithubOutputs(report) {
    const outPath = process.env.GITHUB_OUTPUT;
    if (!outPath) return;
    const plan = report.executionPlan || { mode: 'full', l2Tests: [], e2eSpecs: [] };
    const lines = [
        `tier=${report.recommendedTier}`,
        `execution_mode=${plan.mode}`,
        `l2_suites=${plan.l2Tests.join(' ')}`,
        `e2e_specs=${plan.e2eSpecs.join(' ')}`,
        `recommended_command=${report.recommendedCommand}`,
        `chillin_sha=${report.chillinSha}`,
        `baseline_resolved=${report.baselineResolved}`,
        `affected_suites=${report.affectedSuites.join(',')}`,
        `has_gaps=${Boolean(report.gaps.unmappedProductionFiles.length || report.gaps.newMigrations.length || report.gaps.newOrModifiedApiRoutes.length)}`,
    ];
    fs.appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
}

const IGNORABLE_CHILLIN_PATHS_RE = /^(docs\/|tests\/|types\/|\.github\/|\.agents\/|README\.md|AGENTS\.md|CHANGELOG\.md|PROGRESS\.md|LICENSE|jsconfig\.json|\.gitignore|\.editorconfig|\.gitattributes|package.*\.json)/;

export function evaluateImpact(
    entries,
    {
        impactMap,
        catalog,
        diffInfo,
        newApiRoutes = [],
        headSha = 'unknown',
        manualFiles = false,
        reverseGraph = null,
    }
) {
    const changedFiles = entries.map((e) => e.file);
    const deletedFiles = entries.filter((e) => e.status === 'D').map((e) => e.file);
    const addedFiles = entries.filter((e) => e.status === 'A').map((e) => e.file);

    const { expandedFiles, propagatedFiles, dependencyTraces } = reverseGraph
        ? expandWithDependents(changedFiles, reverseGraph)
        : { expandedFiles: changedFiles, propagatedFiles: [], dependencyTraces: [] };

    const directSet = new Set(changedFiles);
    const deletedSet = new Set(deletedFiles);
    const affectedSuites = new Set();
    const matchedDomains = new Set();
    const unmappedFiles = [];
    const newMigrations = changedFiles.filter((f) => /^migrations\/.*\.sql$/.test(f));

    let recommendedTier = !diffInfo.baselineResolved ? 'full' : 'smoke';

    for (const file of expandedFiles) {
        const isDirect = directSet.has(file);
        let matched = false;
        for (const rule of impactMap.rules) {
            if (new RegExp(rule.pattern).test(file)) {
                matched = true;
                matchedDomains.add(rule.domain);
                for (const s of rule.suites) affectedSuites.add(s);
                if (TIER_RANK[rule.recommendedTier] > TIER_RANK[recommendedTier]) {
                    recommendedTier = rule.recommendedTier;
                }
            }
        }
        const isIgnorable = IGNORABLE_CHILLIN_PATHS_RE.test(file);
        if (isDirect && !matched && !isIgnorable) {
            unmappedFiles.push(file);
            const fallbackTier = impactMap.defaultTierOnUnknown || 'core';
            if (TIER_RANK[fallbackTier] > TIER_RANK[recommendedTier]) {
                recommendedTier = fallbackTier;
            }
        }
        if (isDirect && deletedSet.has(file) && !isIgnorable && TIER_RANK.core > TIER_RANK[recommendedTier]) {
            recommendedTier = 'core';
        }
    }

    if (newMigrations.length > 0 || newApiRoutes.length > 0) {
        recommendedTier = 'full';
    }

    // 生成精准执行计划（skip | targeted | full）
    const affectedList = Array.from(affectedSuites);
    const l2Tests = affectedList.filter((s) => s.startsWith('tests/l2/') && s.endsWith('.test.mjs')).sort();
    const e2eSpecsSet = new Set(affectedList.filter((s) => /^tests\/[^/]+\.spec\.mjs$/.test(s)));

    let executionPlan;
    const isDocsOnly = diffInfo.baselineResolved
        && changedFiles.length > 0
        && matchedDomains.size === 0
        && unmappedFiles.length === 0
        && newMigrations.length === 0
        && newApiRoutes.length === 0;

    if (isDocsOnly) {
        executionPlan = {
            mode: 'skip',
            reason: '仅涉及文档/规约/单测等非运行时文件，跳过浏览器 E2E',
            l2Tests: [],
            e2eSpecs: [],
        };
    } else if (!diffInfo.baselineResolved || recommendedTier === 'full' || unmappedFiles.length > 0) {
        executionPlan = {
            mode: 'full',
            reason: !diffInfo.baselineResolved
                ? (diffInfo.note || '无法确认变更基线，保守执行全量')
                : (unmappedFiles.length > 0 ? '存在未映射生产文件，保守执行全量' : '涉及高危核心基座/迁移变更，执行全量'),
            l2Tests: ['ALL'],
            e2eSpecs: ['ALL'],
        };
    } else {
        // 精准模式：只跑受影响的 L2 与 Playwright specs，附带 01-golden-flows (~10s) 作为冒烟安全网
        e2eSpecsSet.add('tests/01-golden-flows.spec.mjs');
        executionPlan = {
            mode: 'targeted',
            reason: `按 ESM 反向依赖图精准命中 ${matchedDomains.size || 0} 个业务域（附带 01-golden-flows 冒烟兜底）`,
            l2Tests,
            e2eSpecs: Array.from(e2eSpecsSet).sort(),
        };
    }

    const recommendedCommand = executionPlan.mode === 'skip'
        ? 'echo "skip E2E (docs/non-runtime only)"'
        : executionPlan.mode === 'full'
            ? 'npm run test:full'
            : [
                executionPlan.l2Tests.length ? `node --test ${executionPlan.l2Tests.join(' ')}` : '',
                `npx playwright test ${executionPlan.e2eSpecs.join(' ')}`,
            ].filter(Boolean).join(' && ');

    return {
        analyzedAt: new Date().toISOString(),
        chillinSha: headSha,
        baselineResolved: diffInfo.baselineResolved,
        baselineNote: diffInfo.note || null,
        range: manualFiles ? 'manual-files' : (diffInfo.base ? `${diffInfo.base}..${diffInfo.head}` : `${diffInfo.mode}:${diffInfo.head}`),
        changedFilesCount: changedFiles.length,
        changedFiles,
        propagatedFiles,
        dependencyTraces,
        addedFiles,
        deletedFiles,
        matchedDomains: Array.from(matchedDomains),
        recommendedTier,
        executionPlan,
        recommendedCommand,
        affectedSuites: affectedList,
        gaps: {
            unmappedProductionFiles: unmappedFiles,
            newMigrations,
            newOrModifiedApiRoutes: newApiRoutes,
        },
        catalogSuitesTotal: catalog.suites.length,
        aiGuardrail: 'AI 仅可依据本报告生成受影响测试清单与候选新增用例草案，严禁自动修改或放宽既有业务不变量断言。',
    };
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    const impactMap = JSON.parse(fs.readFileSync(path.join(TEST_ROOT, 'registry/impact-map.json'), 'utf8'));
    const catalog = JSON.parse(fs.readFileSync(path.join(TEST_ROOT, 'registry/test-catalog.json'), 'utf8'));

    let diffInfo = { mode: 'manual', base: null, head: 'HEAD', baselineResolved: true };
    let entries;
    if (args.files) {
        entries = args.files.map((file) => ({ status: 'M', file }));
    } else if (args.workingTree) {
        diffInfo = { mode: 'working-tree', base: null, head: 'WORKING_TREE', baselineResolved: true };
        entries = getChangedFiles(diffInfo);
    } else if (args.requireBase && !args.baseExplicit) {
        diffInfo = {
            mode: 'unresolved',
            base: null,
            head: args.head,
            baselineResolved: false,
            note: 'missing required base ref (before SHA) on dispatch; escalating to full',
        };
        entries = [];
    } else {
        diffInfo = resolveDiffInputs(args.base, args.head, args.baseExplicit);
        entries = getChangedFiles(diffInfo);
    }

    const changedFiles = entries.map((e) => e.file);
    const newApiRoutes = (args.files || args.workingTree) ? [] : detectApiRouteChanges(diffInfo, changedFiles);
    const headSha = (() => {
        try {
            return runGit(['rev-parse', '--short', 'HEAD']).trim();
        } catch {
            return 'unknown';
        }
    })();

    const reverseGraph = buildReverseImportGraph(CHILLIN_ROOT);
    const report = evaluateImpact(entries, {
        impactMap,
        catalog,
        diffInfo,
        newApiRoutes,
        headSha,
        manualFiles: Boolean(args.files),
        reverseGraph,
    });

    if (!args.noWrite) {
        fs.mkdirSync(TMP_DIR, { recursive: true });
        fs.writeFileSync(path.join(TMP_DIR, 'impact-report.json'), JSON.stringify(report, null, 2), 'utf8');
        writeGithubOutputs(report);
    }

    if (args.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
    }

    console.log(`=== Chillin 变更影响分析 (${report.chillinSha} | ${report.range}) ===`);
    console.log(`改动文件数: ${report.changedFilesCount} (新增 ${report.addedFiles.length} / 删除 ${report.deletedFiles.length}) | 依赖扩散: ${report.propagatedFiles.length} | 命中业务域: ${report.matchedDomains.join(', ') || '无'}`);
    console.log(`执行模式: ${report.executionPlan.mode.toUpperCase()} (${report.executionPlan.reason})`);
    console.log(`推荐命令: ${report.recommendedCommand}`);
    if (report.dependencyTraces.length) {
        console.log(`ESM 反向依赖追踪 (${report.dependencyTraces.length}):`);
        for (const t of report.dependencyTraces.slice(0, 12)) {
            console.log(`  - ${t.chain.join(' -> ')}`);
        }
        if (report.dependencyTraces.length > 12) {
            console.log(`  ... 其余 ${report.dependencyTraces.length - 12} 条省略`);
        }
    }
    if (report.executionPlan.mode === 'targeted') {
        if (report.executionPlan.l2Tests.length) {
            console.log(`精准 L2 套件 (${report.executionPlan.l2Tests.length}): ${report.executionPlan.l2Tests.join(', ')}`);
        }
        console.log(`精准 E2E 套件 (${report.executionPlan.e2eSpecs.length}):`);
        for (const s of report.executionPlan.e2eSpecs) console.log(`  - ${s}`);
    }
    if (report.gaps.unmappedProductionFiles.length || report.gaps.newMigrations.length || report.gaps.newOrModifiedApiRoutes.length || !diffInfo.baselineResolved) {
        console.log(`\n[覆盖缺口与风险提示]`);
        if (!diffInfo.baselineResolved) console.log(`  - 基线警告: ${diffInfo.note}`);
        if (report.gaps.unmappedProductionFiles.length) console.log(`  - 未映射生产文件 (${report.gaps.unmappedProductionFiles.length}): ${report.gaps.unmappedProductionFiles.join(', ')}`);
        if (report.gaps.newMigrations.length) console.log(`  - 涉及迁移变更: ${report.gaps.newMigrations.join(', ')}`);
        if (report.gaps.newOrModifiedApiRoutes.length) console.log(`  - 涉及新增/修改 API 路由: ${report.gaps.newOrModifiedApiRoutes.join(', ')}`);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main();
}
