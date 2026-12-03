import fs from 'node:fs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { expect } from '@playwright/test';
import { readRuntime } from '../env/ports.mjs';

const require = createRequire(import.meta.url);
const axePath = require.resolve('axe-core/axe.min.js');
const AXE_SOURCE = fs.readFileSync(axePath, 'utf8');

export const MONITORING_TAXONOMY = {
    checked: [
        'Uncaught JS exceptions (pageerror)',
        'Trusted Types & CSP violations',
        'HTTP 5xx responses on /api/*',
        'HTTP 4xx/5xx on static assets',
        'Post-authentication 401 session-race responses (enabled by default)',
        'Console.error messages (enabled by default)',
    ],
    allowed: [
        'Pre-login /api/auth/me 401 probe on initial load',
        'Intentional ERR_INTERNET_DISCONNECTED / ERR_FAILED when ctx.setOffline(true)',
        'Intentional /api/ai/chat 5xx when fake-externals fault injection is enabled',
        'favicon.ico 404 if absent',
    ],
    unchecked: [
        'Real WeChat ClawBot client QR scan & physical delivery (covered via Fake iLink protocol simulation only)',
        'Real APNs / FCM Web Push delivery on physical phones',
        'Physical Android/iOS soft-keyboard geometry & OS-level PWA install prompts',
        'Cloudflare production edge cold-start & global D1 replication lag',
    ],
};

/**
 * Attaches production firewall, virtual per-context IP isolation, and categorized
 * runtime monitors (checked / allowed / unchecked) to a BrowserContext.
 */
export async function attachPwaHarness(context, options = {}) {
    const runtime = readRuntime();
    const rnd = crypto.randomBytes(2);
    const virtualIp = `10.20.${(rnd[0] % 240) + 1}.${(rnd[1] % 240) + 1}`;
    await context.setExtraHTTPHeaders({ 'x-e2e-client-ip': virtualIp });

    const PRE_LOGIN_ALLOWED_401_PATHS = new Set(['/api/auth/me', '/api/auth/refresh']);

    const state = {
        authenticated: false,
        pageErrors: [],
        consoleErrors: [],
        postAuth401s: [],
        api5xx: [],
        staticErrors: [],
        allowedEvents: [],
        expectedFaults: [],
        sawPreLoginAllowed401: false,
        allowServerErrors: Boolean(options.allowServerErrors),
        allowConsoleErrors: Boolean(options.allowConsoleErrors),
    };

    const matchExpectedFault = ({ pathname, status, consoleText }) => {
        for (const rule of state.expectedFaults) {
            if (rule.pathname && pathname !== rule.pathname) continue;
            if (rule.pathPrefix && !pathname.startsWith(rule.pathPrefix)) continue;
            if (typeof status === 'number') {
                const min = rule.statusMin ?? rule.status ?? 0;
                const max = rule.statusMax ?? rule.status ?? 999;
                if (status < min || status > max) continue;
            }
            if (consoleText && rule.consolePattern) {
                const re = rule.consolePattern instanceof RegExp
                    ? rule.consolePattern
                    : new RegExp(rule.consolePattern);
                if (!re.test(consoleText)) continue;
            }
            return rule;
        }
        return null;
    };

    // Guardrail: never allow tests to silently hit production Pages/Worker
    await context.route(/^https:\/\/(chillin-bfc\.pages\.dev|chillin-api\.2089700996jy\.workers\.dev)\b/, (route) => {
        route.abort('blockedbyclient');
    });

    const wirePage = (page) => {
        page.on('pageerror', (err) => {
            state.pageErrors.push(`[pageerror] ${err?.message || String(err)}`);
        });
        page.on('console', (msg) => {
            if (msg.type() === 'error') {
                const text = msg.text();
                if (state.allowConsoleErrors) {
                    state.allowedEvents.push(`[allowed console.error] ${text.slice(0, 120)}`);
                    return;
                }
                if (
                    text.includes('net::ERR_INTERNET_DISCONNECTED')
                    || text.includes('Failed to load resource: net::ERR_FAILED')
                    || text.includes('net::ERR_NAME_NOT_RESOLVED')
                ) {
                    state.allowedEvents.push(`[allowed offline console] ${text.slice(0, 120)}`);
                    return;
                }
                const locUrl = msg.location?.()?.url || '';
                let locPathname = '';
                try {
                    if (locUrl) locPathname = new URL(locUrl).pathname;
                } catch {
                    locPathname = '';
                }

                const statusMatch = text.match(/status of (\d{3})/);
                const parsedStatus = statusMatch ? Number(statusMatch[1]) : undefined;
                if (locPathname && typeof parsedStatus === 'number') {
                    const matchedRule = matchExpectedFault({
                        pathname: locPathname,
                        status: parsedStatus,
                        consoleText: text,
                    });
                    if (matchedRule) {
                        state.allowedEvents.push(`[allowed expected fault console: ${matchedRule.reason}] ${locPathname} (${parsedStatus})`);
                        return;
                    }
                }

                if (
                    !state.authenticated
                    && text.includes('status of 401')
                    && (PRE_LOGIN_ALLOWED_401_PATHS.has(locPathname) || (!locUrl && state.sawPreLoginAllowed401))
                ) {
                    state.allowedEvents.push(`[allowed pre-login 401 console] ${locUrl || text.slice(0, 120)}`);
                    return;
                }
                state.consoleErrors.push(`[console.error] ${text}`);
            }
        });
        page.on('response', (res) => {
            const url = res.url();
            if (!url.startsWith(runtime.appOrigin)) return;
            const pathname = new URL(url).pathname;
            if (pathname.startsWith('/api/')) {
                const matchedRule = matchExpectedFault({ pathname, status: res.status() });
                if (matchedRule) {
                    state.allowedEvents.push(`[allowed expected fault: ${matchedRule.reason}] ${res.status()} ${res.request().method()} ${pathname}`);
                    return;
                }
                if (res.status() === 401) {
                    if (!state.authenticated && PRE_LOGIN_ALLOWED_401_PATHS.has(pathname)) {
                        state.sawPreLoginAllowed401 = true;
                        state.allowedEvents.push(`[allowed pre-login 401] ${res.request().method()} ${pathname}`);
                    } else if (state.authenticated) {
                        state.postAuth401s.push(`[401 after login] ${res.request().method()} ${pathname}`);
                    } else {
                        state.postAuth401s.push(`[unexpected pre-login 401] ${res.request().method()} ${pathname}`);
                    }
                }
                if (res.status() >= 500) {
                    if (state.allowServerErrors) {
                        state.allowedEvents.push(`[allowed injected ${res.status()}] ${res.request().method()} ${pathname}`);
                    } else {
                        state.api5xx.push(`[${res.status()}] ${res.request().method()} ${pathname}`);
                    }
                }
            } else if (res.status() >= 400 && !pathname.includes('favicon')) {
                state.staticErrors.push(`[${res.status()}] ${pathname}`);
            }
        });
    };

    context.on('page', wirePage);
    for (const p of context.pages()) wirePage(p);

    const harness = {
        runtime,
        state,
        markAuthenticated() { state.authenticated = true; },
        markUnauthenticated() {
            state.authenticated = false;
            state.sawPreLoginAllowed401 = false;
        },
        setAllowServerErrors(v) { state.allowServerErrors = v; },
        setAllowConsoleErrors(v) { state.allowConsoleErrors = v; },
        allowExpectedFault(rule) {
            if (!rule || (!rule.pathname && !rule.pathPrefix)) {
                throw new Error('allowExpectedFault requires pathname or pathPrefix');
            }
            state.expectedFaults.push({
                ...rule,
                reason: rule.reason || 'expected fault injection',
            });
        },
        clearExpectedFaults() {
            state.expectedFaults.length = 0;
        },
        clearBugs() {
            state.pageErrors.length = 0;
            state.consoleErrors.length = 0;
            state.postAuth401s.length = 0;
            state.api5xx.length = 0;
            state.staticErrors.length = 0;
        },
        monitoringSummary() {
            return {
                checked: {
                    pageErrors: state.pageErrors.length,
                    api5xx: state.api5xx.length,
                    staticErrors: state.staticErrors.length,
                    postAuth401s: state.postAuth401s.length,
                    consoleErrors: state.consoleErrors.length,
                },
                allowedCount: state.allowedEvents.length,
                unchecked: MONITORING_TAXONOMY.unchecked,
            };
        },
        assertNoBugs(label = 'Page health', { strictConsole = true } = {}) {
            const problems = [
                ...state.pageErrors,
                ...state.api5xx,
                ...state.staticErrors,
                ...state.postAuth401s,
                ...(strictConsole ? state.consoleErrors : []),
            ];
            expect(problems, `${label} detected unexpected runtime/network errors:\n${problems.join('\n')}`).toEqual([]);
        },
        async registerAndEnter(page, user) {
            state.authenticated = false;
            state.sawPreLoginAllowed401 = false;
            await page.goto(runtime.appOrigin + '/', { waitUntil: 'load' });
            await expect(page.locator('#auth-overlay')).toBeVisible();
            await expect(page.locator('#auth-overlay')).not.toHaveClass(/hidden/);

            await page.locator('#auth-tab-register').click();
            await expect(page.locator('#auth-tab-register')).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
            await page.locator('#auth-username').fill(user.username);
            await page.locator('#auth-password').fill(user.password);
            const [regRes] = await Promise.all([
                page.waitForResponse((r) => new URL(r.url()).pathname === '/api/auth/register' && r.request().method() === 'POST', { timeout: 20_000 }),
                page.locator('#btn-auth-submit').click(),
            ]);
            if (!regRes.ok()) {
                const body = await regRes.text().catch(() => '');
                throw new Error(`registerAndEnter failed: HTTP ${regRes.status()} ${body.slice(0, 200)}`);
            }

            await expect(page.locator('#auth-overlay')).toHaveClass(/hidden/, { timeout: 20_000 });
            await expect(page.locator('#nav-username')).toContainText(user.username, { timeout: 10_000 });
            state.authenticated = true;
        },
        async loginAndEnter(page, user) {
            state.authenticated = false;
            state.sawPreLoginAllowed401 = false;
            await page.goto(runtime.appOrigin + '/', { waitUntil: 'load' });
            await expect(page.locator('#auth-overlay')).not.toHaveClass(/hidden/);

            await page.locator('#auth-tab-login').click();
            await expect(page.locator('#auth-tab-login')).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
            await page.locator('#auth-username').fill(user.username);
            await page.locator('#auth-password').fill(user.password);
            await page.locator('#btn-auth-submit').click();

            await expect(page.locator('#auth-overlay')).toHaveClass(/hidden/, { timeout: 15_000 });
            await expect(page.locator('#nav-username')).toContainText(user.username, { timeout: 10_000 });
            state.authenticated = true;
        },
    };

    return harness;
}

export async function waitForServiceWorkerReady(page) {
    const controlled = await page.evaluate(async () => {
        if (!('serviceWorker' in navigator)) return { supported: false };
        const reg = await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller) {
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 4000);
                navigator.serviceWorker.addEventListener('controllerchange', () => {
                    clearTimeout(timer);
                    resolve();
                }, { once: true });
            });
        }
        const cacheKeys = await caches.keys();
        let cachedCount = 0;
        if (cacheKeys.length) {
            const cache = await caches.open(cacheKeys[0]);
            const reqs = await cache.keys();
            cachedCount = reqs.length;
        }
        return {
            supported: true,
            active: Boolean(reg.active),
            hasController: Boolean(navigator.serviceWorker.controller),
            cacheKeys,
            cachedCount,
        };
    });
    expect(controlled.supported).toBe(true);
    expect(controlled.active).toBe(true);
    expect(controlled.hasController).toBe(true);
    expect(controlled.cachedCount).toBeGreaterThan(25);
    return controlled;
}

export async function assertNoMobileOverflow(page, label) {
    const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        bodyScrollWidth: document.body.scrollWidth,
    }));
    expect(
        metrics.scrollWidth,
        `[${label}] Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`
    ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

export async function injectAxeInitScript(context) {
    await context.addInitScript(AXE_SOURCE);
}

export async function runAxeScan(page, label) {
    const hasAxe = await page.evaluate(() => typeof window.axe !== 'undefined');
    if (!hasAxe) {
        throw new Error('axe-core not initialized; call injectAxeInitScript(context) before navigation');
    }
    const violations = await page.evaluate(async () => {
        const res = await window.axe.run(document, {
            runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
            // 产品明确决策：PWA 移动端刻意禁用双指缩放以保持原生应用手感
            rules: {
                'meta-viewport': { enabled: false },
            },
        });
        return res.violations.map((v) => ({
            id: v.id,
            impact: v.impact,
            description: v.description,
            count: v.nodes.length,
            targets: v.nodes.slice(0, 4).map((n) => n.target.join(' ')),
        }));
    });
    return { label, violations };
}

export async function setExternalFaultMode(patch) {
    const { fakeExtOrigin } = readRuntime();
    const res = await fetch(`${fakeExtOrigin}/__control`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
    });
    if (!res.ok) throw new Error(`Failed to set fake externals mode: ${res.status}`);
    return res.json();
}

export async function getExternalControlState() {
    const { fakeExtOrigin } = readRuntime();
    const res = await fetch(`${fakeExtOrigin}/__control`);
    if (!res.ok) throw new Error(`Failed to read fake externals state: ${res.status}`);
    return res.json();
}
