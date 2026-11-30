import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { TEST_ROOT } from '../../src/env/ports.mjs';
import { parseNameStatus, evaluateImpact } from '../../scripts/analyze-impact.mjs';

const scriptPath = path.join(TEST_ROOT, 'scripts/analyze-impact.mjs');

function runAnalyzer(args) {
    const out = execFileSync(process.execPath, [scriptPath, ...args, '--json'], {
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
