import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { TEST_ROOT } from '../../src/env/ports.mjs';
import { parseNameStatus, evaluateImpact } from '../../scripts/analyze-impact.mjs';

const scriptPath = path.join(TEST_ROOT, 'scripts/analyze-impact.mjs');

function runAnalyzer(args) {
    const out = execFileSync(process.execPath, [scriptPath, ...args, '--json', '--no-write'], {
        cwd: TEST_ROOT,
        encoding: 'utf8',
    });
    return JSON.parse(out);
}

test('analyze-impact 安全性与边界处理：异常 ref / 全零 SHA / 缺失基线均安全升级为 full', () => {
    const zeroReport = runAnalyzer(['--base', '0000000000000000000000000000000000000000', '--head', 'HEAD']);
    assert.equal(zeroReport.baselineResolved, false);
    assert.equal(zeroReport.recommendedTier, 'full');

    const missingReport = runAnalyzer(['--base', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', '--head', 'HEAD']);
    assert.equal(missingReport.baselineResolved, false);
    assert.equal(missingReport.recommendedTier, 'full');

    const injectionReport = runAnalyzer(['--base', 'main;echo_pwned', '--head', 'HEAD']);
    assert.equal(injectionReport.baselineResolved, false);
    assert.equal(injectionReport.recommendedTier, 'full');

    const flagInjectionReport = runAnalyzer(['--base', '--upload-pack=evil', '--head', '--help']);
    assert.equal(flagInjectionReport.baselineResolved, false);
    assert.equal(flagInjectionReport.recommendedTier, 'full');

    const missingDispatchBase = runAnalyzer(['--require-base', '--head', 'HEAD']);
    assert.equal(missingDispatchBase.baselineResolved, false);
    assert.equal(missingDispatchBase.recommendedTier, 'full');
});

test('analyze-impact 未映射生产文件与迁移文件识别', () => {
    const unknownReport = runAnalyzer(['--files', 'workers/src/brand_new_module.js']);
    assert.ok(unknownReport.gaps.unmappedProductionFiles.includes('workers/src/brand_new_module.js'));
    assert.ok(['core', 'full'].includes(unknownReport.recommendedTier));

    const migReport = runAnalyzer(['--files', 'migrations/0099_new_table.sql']);
    assert.equal(migReport.recommendedTier, 'full');
    assert.ok(migReport.gaps.newMigrations.includes('migrations/0099_new_table.sql'));
});

test('analyze-impact 备份恢复脚本必须识别为 backup-restore 域并触发 full，未知脚本不得静默忽略', () => {
    const backupScripts = [
        'scripts/backup-full.mjs',
        'scripts/backup-kit.mjs',
        'scripts/restore-full.mjs',
    ];

    for (const script of backupScripts) {
        const report = runAnalyzer(['--files', script]);
        assert.ok(
            report.matchedDomains.includes('backup-restore'),
            `${script} 未识别为 backup-restore 域，实际: ${JSON.stringify(report.matchedDomains)}`
        );
        assert.equal(
            report.recommendedTier,
            'full',
            `${script} 应推荐 full，实际: ${report.recommendedTier}`
        );
        assert.ok(
            !report.gaps.unmappedProductionFiles.includes(script),
            `${script} 不应列入未映射文件`
        );
        assert.ok(
            report.affectedSuites.includes('tests/10-backup-restore.spec.mjs'),
            `${script} 未关联 tests/10-backup-restore.spec.mjs`
        );
    }

    const unknownScript = 'scripts/unknown-prod-job.mjs';
    const unknownReport = runAnalyzer(['--files', unknownScript]);
    assert.ok(
        unknownReport.gaps.unmappedProductionFiles.includes(unknownScript),
        '未知生产脚本不应被静默忽略，必须进入 unmappedProductionFiles'
    );
    assert.ok(
        ['core', 'full'].includes(unknownReport.recommendedTier),
        `未知生产脚本不应降级为 smoke，实际: ${unknownReport.recommendedTier}`
    );
});

test('analyze-impact 新增、删除、重命名与备份工具依赖识别', () => {
    const impactMap = JSON.parse(fs.readFileSync(path.join(TEST_ROOT, 'registry/impact-map.json'), 'utf8'));
    const catalog = JSON.parse(fs.readFileSync(path.join(TEST_ROOT, 'registry/test-catalog.json'), 'utf8'));
    const diffInfo = { mode: 'range', base: 'HEAD~1', head: 'HEAD', baselineResolved: true };

    const entries = parseNameStatus([
        'A\tscripts/backup-new-snapshot.mjs',
        'D\tscripts/restore-old.mjs',
        'R100\tscripts/backup-kit.mjs\tscripts/backup-kit-v2.mjs',
        'M\tscripts/d1-export.mjs',
    ].join('\n'));

    const report = evaluateImpact(entries, { impactMap, catalog, diffInfo, headSha: 'abc1234' });
    assert.ok(report.matchedDomains.includes('backup-restore'));
    assert.equal(report.recommendedTier, 'full');
    assert.ok(report.addedFiles.includes('scripts/backup-new-snapshot.mjs'));
    assert.ok(report.deletedFiles.includes('scripts/restore-old.mjs'));
    assert.ok(report.deletedFiles.includes('scripts/backup-kit.mjs'));
    assert.ok(report.addedFiles.includes('scripts/backup-kit-v2.mjs'));
    assert.ok(report.affectedSuites.includes('tests/10-backup-restore.spec.mjs'));

    // 新增未知脚本（非备份恢复命名）不得推荐 smoke
    const unknownAddEntries = parseNameStatus('A\tscripts/custom-cron-helper.mjs');
    const unknownAddReport = evaluateImpact(unknownAddEntries, { impactMap, catalog, diffInfo, headSha: 'abc1234' });
    assert.notEqual(unknownAddReport.recommendedTier, 'smoke');
    assert.ok(unknownAddReport.gaps.unmappedProductionFiles.includes('scripts/custom-cron-helper.mjs'));

    // 删除未知脚本不得推荐 smoke
    const unknownDelEntries = parseNameStatus('D\tscripts/custom-cron-helper.mjs');
    const unknownDelReport = evaluateImpact(unknownDelEntries, { impactMap, catalog, diffInfo, headSha: 'abc1234' });
    assert.notEqual(unknownDelReport.recommendedTier, 'smoke');
    assert.ok(unknownDelReport.deletedFiles.includes('scripts/custom-cron-helper.mjs'));

    // 已知发布辅助脚本显式归入 release-tooling，不进入未映射列表
    const releaseReport = runAnalyzer(['--files', 'scripts/bump-version.mjs']);
    assert.ok(releaseReport.matchedDomains.includes('release-tooling'));
    assert.equal(releaseReport.recommendedTier, 'smoke');
    assert.equal(releaseReport.gaps.unmappedProductionFiles.length, 0);
});

test('impact-map 声明的测试套件必须在 test-catalog 与 Playwright @smoke/@core 标签下真实可执行', () => {
    const impactMap = JSON.parse(fs.readFileSync(path.join(TEST_ROOT, 'registry/impact-map.json'), 'utf8'));
    const catalog = JSON.parse(fs.readFileSync(path.join(TEST_ROOT, 'registry/test-catalog.json'), 'utf8'));
    const byFile = new Map((catalog.suites || []).map((s) => [s.file, s]));

    for (const rule of impactMap.rules || []) {
        const tier = rule.recommendedTier || 'core';
        for (const suiteFile of rule.suites || []) {
            const fullPath = path.join(TEST_ROOT, suiteFile);
            assert.ok(fs.existsSync(fullPath), `${rule.domain} 引用了不存在的测试文件: ${suiteFile}`);
            const entry = byFile.get(suiteFile);
            assert.ok(entry, `${rule.domain} 的套件 ${suiteFile} 缺失于 test-catalog.json`);
            assert.ok(
                Array.isArray(entry.tiers) && entry.tiers.includes(tier),
                `${rule.domain} 推荐等级 ${tier}，但 test-catalog.json 中 ${suiteFile} 的 tiers=${JSON.stringify(entry.tiers)} 未包含 ${tier}`
            );
            if (suiteFile.endsWith('.spec.mjs')) {
                const src = fs.readFileSync(fullPath, 'utf8');
                if (tier === 'smoke') {
                    assert.match(src, /@smoke\b/, `${rule.domain} 推荐 smoke，但 ${suiteFile} 缺少 @smoke 标签`);
                } else if (tier === 'core') {
                    assert.match(src, /@(smoke|core)\b/, `${rule.domain} 推荐 core，但 ${suiteFile} 缺少 @core 或 @smoke 标签`);
                }
            }
        }
    }

    // 反向校验：test-catalog.json 中声明的 smoke/core 等级也必须与 spec 标签一致
    for (const entry of catalog.suites || []) {
        if (!entry.file.endsWith('.spec.mjs')) continue;
        const src = fs.readFileSync(path.join(TEST_ROOT, entry.file), 'utf8');
        if ((entry.tiers || []).includes('smoke')) {
            assert.match(src, /@smoke\b/, `${entry.file} 在 test-catalog 声明了 smoke，但源码缺少 @smoke 标签`);
        }
        if ((entry.tiers || []).includes('core')) {
            assert.match(src, /@(smoke|core)\b/, `${entry.file} 在 test-catalog 声明了 core，但源码缺少 @core/@smoke 标签`);
        }
    }
});

test('report-ops CLI 在 GitHub Actions 缺失密钥时必须失败，本地开发允许显式标记未配置', () => {
    const scriptPath = path.join(TEST_ROOT, 'scripts/report-ops.mjs');
    const localOut = execFileSync(process.execPath, [scriptPath], {
        env: { ...process.env, GITHUB_ACTIONS: '', QA_EVENT_TYPE: 'qa.completed', CHILLIN_OPS_EVENTS_URL: '', OPS_WEBHOOK_SECRET_QA: '', CHILLIN_SHA: 'a'.repeat(40) },
        encoding: 'utf8'
    });
    assert.match(localOut, /UNCONFIGURED \(local dev\)/);

    let failed = false;
    try {
        execFileSync(process.execPath, [scriptPath], {
            env: { ...process.env, GITHUB_ACTIONS: 'true', QA_EVENT_TYPE: 'qa.completed', CHILLIN_OPS_EVENTS_URL: '', OPS_WEBHOOK_SECRET_QA: '', CHILLIN_SHA: 'a'.repeat(40) },
            encoding: 'utf8',
            stdio: 'pipe'
        });
    } catch (err) {
        failed = err.status !== 0 && /::error::/.test(String(err.stderr || ''));
    }
    assert.equal(failed, true, 'GitHub Actions 下缺失 OPS_WEBHOOK_SECRET_QA 绝不能静默成功');
});

test('select-ci-specs 对基线缺失保守回退 core，支持新增/重命名 spec 与基础设施广域验证', async () => {
    const { parseGitNameStatus, selectCiPlaywrightTargets } = await import('../../scripts/select-ci-specs.mjs');

    // 1. diff 解析失败/缺失基线 -> 保守回退 core
    const fallback = selectCiPlaywrightTargets([], { diffResolved: false });
    assert.equal(fallback.mode, 'fallback-core');
    assert.equal(fallback.grep, '@smoke|@core');

    // 2. 新增 / 重命名 spec -> 精确选中新 spec + 01-golden-flows
    const renamed = parseGitNameStatus('R100\ttests/old-sync.spec.mjs\ttests/09-reader-sync.spec.mjs\nA\ttests/07-reminders.spec.mjs');
    const targeted = selectCiPlaywrightTargets(renamed, { diffResolved: true, existsFn: () => true });
    assert.equal(targeted.mode, 'spec-targeted');
    assert.ok(targeted.specs.includes('tests/01-golden-flows.spec.mjs'));
    assert.ok(targeted.specs.includes('tests/09-reader-sync.spec.mjs'));
    assert.ok(targeted.specs.includes('tests/07-reminders.spec.mjs'));

    // 3. src/support 或 registry 变更 -> 广域验证 (01 + 02 + 13)
    const infra = parseGitNameStatus('M\tsrc/support/pwa-harness.mjs');
    const infraPlan = selectCiPlaywrightTargets(infra, { diffResolved: true, existsFn: () => true });
    assert.equal(infraPlan.mode, 'infra-targeted');
    assert.ok(infraPlan.specs.includes('tests/01-golden-flows.spec.mjs'));
    assert.ok(infraPlan.specs.includes('tests/02-pwa-offline-sync.spec.mjs'));
    assert.ok(infraPlan.specs.includes('tests/13-harness-monitoring.spec.mjs'));
});

test('analyze-impact ESM 反向依赖扩散与三档精准执行计划（skip / targeted / full）', () => {
    // 1. 纯文档/规约改动 -> skip（零浏览器耗时）
    const docsOnly = runAnalyzer(['--files', 'AGENTS.md,.agents/rules/architecture.md,README.md']);
    assert.equal(docsOnly.executionPlan.mode, 'skip');
    assert.deepEqual(docsOnly.executionPlan.l2Tests, []);
    assert.deepEqual(docsOnly.executionPlan.e2eSpecs, []);

    // 2. 改动底层被引用模块（reader-core.js）-> 自动反向扩散到 reader.js，精准命中阅读器与 01 冒烟
    const readerCore = runAnalyzer(['--files', 'public/js/reader-core.js']);
    assert.equal(readerCore.executionPlan.mode, 'targeted');
    assert.ok(readerCore.propagatedFiles.includes('public/js/reader.js'), '应沿 ESM 反向依赖图扩散到 public/js/reader.js');
    assert.ok(readerCore.executionPlan.e2eSpecs.includes('tests/09-reader-sync.spec.mjs'));
    assert.ok(readerCore.executionPlan.e2eSpecs.includes('tests/01-golden-flows.spec.mjs'));
    assert.ok(!readerCore.executionPlan.e2eSpecs.includes('tests/10-backup-restore.spec.mjs'), '不应误跑无关的灾备测试');

    // 3. 改动桌面端视图公共模块（public/web/js/views/shared.js）-> 精准命中 11-desktop-web + 01 冒烟
    const webShared = runAnalyzer(['--files', 'public/web/js/views/shared.js']);
    assert.equal(webShared.executionPlan.mode, 'targeted');
    assert.ok(webShared.propagatedFiles.some((f) => f.startsWith('public/web/js/views/')));
    assert.ok(webShared.executionPlan.e2eSpecs.includes('tests/11-desktop-web.spec.mjs'));
    assert.ok(webShared.executionPlan.e2eSpecs.includes('tests/01-golden-flows.spec.mjs'));

    // 4. 改动后端共享设施（workers/src/garden/garden-shared.js）-> 自动扩散到下游 garden-* 模块
    const gardenShared = runAnalyzer(['--files', 'workers/src/garden/garden-shared.js']);
    assert.ok(gardenShared.propagatedFiles.includes('workers/src/garden/garden-resources.js'));
    assert.ok(gardenShared.propagatedFiles.includes('workers/src/garden/garden-sync.js'));
    assert.ok(gardenShared.matchedDomains.includes('garden'));
    assert.ok(gardenShared.matchedDomains.includes('sync-pwa'));

    // 5. 改动单独 Bot 天气模块 -> 精准命中 weather + bot-commands 关联的 bot-claw，不误拖入 agent-goals / bot-reminders / reader / backup
    const weatherOnly = runAnalyzer(['--files', 'workers/src/bot/bot-weather.js']);
    assert.equal(weatherOnly.executionPlan.mode, 'targeted');
    assert.ok(weatherOnly.executionPlan.l2Tests.includes('tests/l2/bot-weather.test.mjs'));
    assert.ok(!weatherOnly.executionPlan.l2Tests.includes('tests/l2/agent-goals.test.mjs'), '不应通过 maintenance 枢纽误拖入 agent-goals');
    assert.ok(!weatherOnly.executionPlan.l2Tests.includes('tests/l2/bot-reminders.test.mjs'), '不应通过 maintenance 枢纽误拖入 bot-reminders');
    assert.ok(weatherOnly.executionPlan.e2eSpecs.includes('tests/01-golden-flows.spec.mjs'));
    assert.ok(!weatherOnly.executionPlan.e2eSpecs.includes('tests/09-reader-sync.spec.mjs'));
    assert.ok(!weatherOnly.executionPlan.e2eSpecs.includes('tests/11-desktop-web.spec.mjs'));
});
