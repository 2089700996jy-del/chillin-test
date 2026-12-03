#!/usr/bin/env node
/**
 * 根据 chillin-test 自身变更范围选择 CI 需要运行的 Playwright 浏览器测试。
 * 无法可靠确定变更范围（缺失/全零 base SHA、git diff 失败）时，保守回退到 core 套件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TEST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ZERO_SHA = /^0+$/;
const SAFE_REF = /^(?!-)[A-Za-z0-9_./~^-]{1,128}$/;

export function parseGitNameStatus(raw) {
    const files = [];
    for (const line of String(raw || '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(/\t+/);
        const status = parts[0] || 'M';
        if ((status.startsWith('R') || status.startsWith('C')) && parts.length >= 3) {
            files.push({ status: status[0], oldFile: parts[1], file: parts[2] });
        } else if (parts[1]) {
            files.push({ status: status[0], file: parts[1] });
        }
    }
    return files;
}

export function selectCiPlaywrightTargets(entries, { diffResolved = true, existsFn = (f) => fs.existsSync(path.join(TEST_ROOT, f)) } = {}) {
    if (!diffResolved || !Array.isArray(entries) || entries.length === 0) {
        return {
            mode: 'fallback-core',
            grep: '@smoke|@core',
            specs: [],
            reason: !diffResolved ? 'git diff baseline unresolved' : 'empty diff'
        };
    }

    const infraRe = /^(src\/|playwright\.config\.mjs|package\.json|package-lock\.json|\.github\/workflows\/|registry\/|scripts\/select-ci-specs\.mjs)/;
    const isInfraChange = entries.some((e) => infraRe.test(e.file) || (e.oldFile && infraRe.test(e.oldFile)));

    const targets = new Set(['tests/01-golden-flows.spec.mjs']);
    if (isInfraChange) {
        targets.add('tests/02-pwa-offline-sync.spec.mjs');
        targets.add('tests/13-harness-monitoring.spec.mjs');
    }

    for (const e of entries) {
        if (/^tests\/[^/]+\.spec\.mjs$/.test(e.file) && e.status !== 'D' && existsFn(e.file)) {
            targets.add(e.file);
        }
        if (e.status === 'D' && /^tests\/[^/]+\.spec\.mjs$/.test(e.file)) {
            targets.add('tests/13-harness-monitoring.spec.mjs');
        }
    }

    return {
        mode: isInfraChange ? 'infra-targeted' : 'spec-targeted',
        grep: null,
        specs: Array.from(targets),
        reason: isInfraChange ? 'harness/config/registry changed' : 'targeted specs + smoke'
    };
}

function resolveDiffEntries({ baseSha, headSha }) {
    const base = String(baseSha || '').trim();
    const head = String(headSha || 'HEAD').trim() || 'HEAD';
    if (!base || ZERO_SHA.test(base) || !SAFE_REF.test(base) || !SAFE_REF.test(head)) {
        return { diffResolved: false, entries: [] };
    }
    try {
        execFileSync('git', ['cat-file', '-e', `${base}^{commit}`], { cwd: TEST_ROOT, stdio: 'ignore' });
        execFileSync('git', ['cat-file', '-e', `${head}^{commit}`], { cwd: TEST_ROOT, stdio: 'ignore' });
        const raw = execFileSync('git', ['-c', 'core.quotePath=false', 'diff', '--name-status', `${base}..${head}`], {
            cwd: TEST_ROOT,
            encoding: 'utf8'
        });
        return { diffResolved: true, entries: parseGitNameStatus(raw) };
    } catch {
        return { diffResolved: false, entries: [] };
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { diffResolved, entries } = resolveDiffEntries({
        baseSha: process.env.BASE_SHA,
        headSha: process.env.HEAD_SHA || 'HEAD'
    });
    const plan = selectCiPlaywrightTargets(entries, { diffResolved });
    if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, [
            `mode=${plan.mode}`,
            `grep=${plan.grep || ''}`,
            `specs=${plan.specs.join(' ')}`,
            `reason=${plan.reason}`
        ].join('\n') + '\n', 'utf8');
    }
    console.log('[select-ci-specs]', JSON.stringify(plan));
}
