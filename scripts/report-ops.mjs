#!/usr/bin/env node
/**
 * Report QA lifecycle events (qa.started / qa.completed) to Chillin ops endpoint.
 * Silently skips with a notice when secrets or target chillinSha are not configured.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

function writeGithubOutput(status, reason = '') {
    const outFile = process.env.GITHUB_OUTPUT;
    if (!outFile) return;
    try {
        const cleanReason = String(reason || '').replace(/[\r\n]+/g, ' ').slice(0, 300);
        fs.appendFileSync(outFile, `ops_status=${status}\nops_reason=${cleanReason}\n`, 'utf8');
    } catch { /* ignore */ }
}

const url = (process.env.CHILLIN_OPS_EVENTS_URL || '').trim();
const secret = (process.env.OPS_WEBHOOK_SECRET_QA || '').trim();
const eventType = (process.env.QA_EVENT_TYPE || '').trim();
const chillinSha = (process.env.CHILLIN_SHA || '').trim();
const isCi = process.env.GITHUB_ACTIONS === 'true';

if (!eventType) {
    writeGithubOutput('failed', 'Missing QA_EVENT_TYPE');
    console.error('Missing QA_EVENT_TYPE');
    process.exit(1);
}
if (!url || !secret) {
    const missing = [!url && 'CHILLIN_OPS_EVENTS_URL', !secret && 'OPS_WEBHOOK_SECRET_QA'].filter(Boolean).join(', ');
    const reason = `Missing ops credentials (${missing})`;
    writeGithubOutput('unconfigured', reason);
    if (isCi) {
        console.error(`::error::[report-ops] ${reason} for ${eventType}; refusing silent pass in GitHub Actions.`);
        process.exit(1);
    }
    console.log(`[report-ops] UNCONFIGURED (local dev): ${reason}; skipped ${eventType}.`);
    process.exit(0);
}
if (!/^[0-9a-f]{40}$/i.test(chillinSha)) {
    const reason = `Invalid or missing CHILLIN_SHA ('${chillinSha}')`;
    writeGithubOutput('failed', reason);
    if (isCi) {
        console.error(`::error::[report-ops] ${reason} for ${eventType}.`);
        process.exit(1);
    }
    console.log(`[report-ops] SKIPPED (local dev): ${reason}; skipped ${eventType}.`);
    process.exit(0);
}

const ts = String(Math.floor(Date.now() / 1000));
const runId = process.env.GITHUB_RUN_ID || '';
const runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT || 1) || 1;
const repo = process.env.GITHUB_REPOSITORY || '';
const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
const runUrl = repo && runId ? `${serverUrl}/${repo}/actions/runs/${runId}` : '';
const deliveryId = runId
    ? `${eventType}-${runId}-${runAttempt}`
    : `${eventType}-local-${crypto.randomUUID()}`;

const payload = {
    schemaVersion: 1,
    eventType,
    repository: repo,
    workflow: process.env.GITHUB_WORKFLOW || 'Chillin QA Suite',
    runId,
    runAttempt,
    chillinSha: chillinSha.toLowerCase(),
    qaSha: (process.env.GITHUB_SHA || '').trim() || undefined,
    startedAt: process.env.STARTED_AT || new Date().toISOString(),
    runUrl
};

if (eventType === 'qa.completed') {
    payload.conclusion = (process.env.QA_CONCLUSION || 'failure').toLowerCase();
    payload.summary = process.env.QA_SUMMARY || `Chillin QA: ${payload.conclusion}`;
    payload.completedAt = new Date().toISOString();
}

const rawBody = JSON.stringify(payload);
const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${deliveryId}.${rawBody}`).digest('hex');

let lastErr = null;
for (let attempt = 1; attempt <= 2; attempt++) {
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Chillin-Event-Timestamp': ts,
                'X-Chillin-Delivery-Id': deliveryId,
                'X-Chillin-Signature': sig,
                'X-Chillin-Key-Id': 'qa'
            },
            body: rawBody
        });
        const text = await res.text().catch(() => '');
        if (res.ok) {
            writeGithubOutput('sent', `deliveryId=${deliveryId}`);
            console.log(`[report-ops] sent ${eventType} deliveryId=${deliveryId} attempt=${attempt}`);
            process.exit(0);
        }
        lastErr = `HTTP ${res.status}: ${text.slice(0, 200)}`;
        if (res.status < 500 && res.status !== 429) {
            writeGithubOutput('failed', lastErr);
            console.error(`[report-ops] ${lastErr}`);
            process.exit(1);
        }
    } catch (err) {
        lastErr = err && err.message ? err.message : String(err);
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
}
writeGithubOutput('failed', lastErr || 'unknown error');
console.error(`[report-ops] failed after retries: ${lastErr}`);
process.exit(1);
