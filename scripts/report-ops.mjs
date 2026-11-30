#!/usr/bin/env node
/**
 * Report QA lifecycle events (qa.started / qa.completed) to Chillin ops endpoint.
 * Silently skips with a notice when secrets or target chillinSha are not configured.
 */
import crypto from 'node:crypto';

const url = (process.env.CHILLIN_OPS_EVENTS_URL || '').trim();
const secret = (process.env.OPS_WEBHOOK_SECRET_QA || '').trim();
const eventType = (process.env.QA_EVENT_TYPE || '').trim();
const chillinSha = (process.env.CHILLIN_SHA || '').trim();

if (!eventType) {
    console.error('Missing QA_EVENT_TYPE');
    process.exit(1);
}
if (!url || !secret) {
    console.log(`::notice::CHILLIN_OPS_EVENTS_URL or OPS_WEBHOOK_SECRET_QA not configured; skipping ${eventType}.`);
    process.exit(0);
}
if (!/^[0-9a-f]{40}$/i.test(chillinSha)) {
    console.log(`::notice::Invalid or missing CHILLIN_SHA ('${chillinSha}'); skipping ${eventType}.`);
    process.exit(0);
}

const ts = String(Math.floor(Date.now() / 1000));
const runId = process.env.GITHUB_RUN_ID || '';
const runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT || 1) || 1;
const repo = process.env.GITHUB_REPOSITORY || '';
const serverUrl = process.env.GITHUB_SERVER_URL || 'https://github.com';
const runUrl = repo && runId ? `${serverUrl}/${repo}/actions/runs/${runId}` : '';
const deliveryId = `${eventType}-${runId}-${runAttempt}-${crypto.randomUUID()}`;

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
if (!res.ok) {
    console.error(`[report-ops] HTTP ${res.status}: ${text.slice(0, 200)}`);
    process.exit(1);
}
console.log(`[report-ops] sent ${eventType} deliveryId=${deliveryId}`);
