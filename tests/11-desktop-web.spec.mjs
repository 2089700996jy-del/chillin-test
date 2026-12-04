import { test, expect } from '@playwright/test';
import { attachPwaHarness } from '../src/support/pwa-harness.mjs';
import { uniqueUser } from '../src/support/test-data.mjs';
import { readRuntime } from '../src/env/ports.mjs';

test.describe('Desktop Web (1280×800 Chromium) 核心体验验证', () => {
    test('桌面端自动分流 /web/、极简登录、运维工作台、导航切换、Cmd+K 与防误触退出', async ({ browser }) => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const harness = await attachPwaHarness(context);
        const page = await context.newPage();
        const user = uniqueUser('desk');

        // 1. 桌面端访问 / 自动分流到 /web/#/ops，并展示极简登录页
        const { appOrigin } = readRuntime();
        await page.goto(appOrigin + '/', { waitUntil: 'load' });
        await expect(page).toHaveURL(/\/web\/#\/ops/, { timeout: 10_000 });
        await expect(page.locator('#web-auth-screen')).not.toHaveClass(/is-hidden/, { timeout: 10_000 });

        // 通过后端注册测试账号，再清除会话 Cookie 验证 /web/ 登录表单完整流程
        const regRes = await page.request.post(`${appOrigin}/api/auth/register`, {
            data: { username: user.username, password: user.password },
        });
        expect(regRes.ok()).toBe(true);
        await context.clearCookies();

        await page.locator('#web-auth-username').fill(user.username);
        await page.locator('#web-auth-password').fill(user.password);
        await Promise.all([
            page.waitForResponse((r) => new URL(r.url()).pathname === '/api/auth/login' && r.ok(), { timeout: 15_000 }),
            page.locator('#web-auth-submit').click(),
        ]);

        // 2. 登录后自动进入 Corbel 运维工作台，无横向溢出
        await expect(page.locator('#web-auth-screen')).toHaveClass(/is-hidden/, { timeout: 15_000 });
        await expect(page.locator('#web-app-screen')).not.toHaveClass(/is-hidden/, { timeout: 15_000 });
        await expect(page.locator('#web-content .web-page-title')).toHaveText('运维工作台');
        await expect(page.locator('#web-content .web-kpi-card')).toHaveCount(4);
        await expect(page.locator('#web-content .web-hero-panel')).toBeVisible();

        const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
        expect(overflow).toBe(true);

        // 3. 渐进披露抽屉：展开并收起三端 SHA 详情，以及卡片双向展开/收回
        await page.locator('[data-toggle-sha]').first().click();
        await expect(page.locator('#web-sha-disclosure')).toHaveClass(/open/);
        await page.locator('.web-hero-link[data-toggle-sha]').click();
        await expect(page.locator('#web-sha-disclosure')).not.toHaveClass(/open/);

        await page.locator('[data-jump-seg="workers"]').first().click();
        await expect(page.locator('[data-ops-seg="workers"]')).toHaveClass(/active/);
        await page.locator('[data-jump-seg="workers"]').first().click();
        await expect(page.locator('[data-ops-seg="overview"]')).toHaveClass(/active/);

        // 4. 顶部胶囊导航切换与随手记 / 知识笔记 CRUD / Agent 协同
        await page.locator('#web-nav .web-top-pill[data-view="feeds"]').click();
        await expect(page).toHaveURL(/#\/feeds/);
        await expect(page.locator('#web-content .web-page-title')).toHaveText('随手记');
        const feedText = `Web工作台随手记_${Date.now()}`;
        await page.locator('#web-feed-input').fill(feedText);
        await Promise.all([
            page.waitForResponse((r) => (r.url().includes('/api/sync/batch') || r.url().includes('/api/feeds')) && r.ok()),
            page.locator('#web-feed-submit').click(),
        ]);
        await expect(page.locator('#web-content .web-feed-body', { hasText: feedText })).toBeVisible();

        await page.locator('#web-nav .web-top-pill[data-view="notes"]').click();
        await expect(page).toHaveURL(/#\/notes/);
        await expect(page.locator('#web-content .web-page-title')).toHaveText('知识笔记');
        await page.locator('#web-note-new').click();
        await page.locator('#web-note-title').fill('Web工作台笔记');
        await page.locator('#web-note-content').fill('Corbel 极简工作台测试 WEB_SEARCH_KEY');
        await Promise.all([
            page.waitForResponse((r) => (r.url().includes('/api/notes') || r.url().includes('/api/sync/batch')) && r.ok()),
            page.locator('#web-note-save').click(),
        ]);
        await expect(page.locator('#web-content .web-note-nav-title', { hasText: 'Web工作台笔记' })).toBeVisible();

        await page.locator('#web-nav .web-top-pill[data-view="weeklies"]').click();
        await expect(page).toHaveURL(/#\/weeklies/);
        await expect(page.locator('#web-content .web-page-title')).toHaveText('周记');

        await page.locator('#web-nav .web-top-pill[data-view="agent"]').click();
        await expect(page).toHaveURL(/#\/agent/);
        await expect(page.locator('#web-content .web-page-title')).toHaveText('Agent 协同');

        // AI 记忆回响抽屉与账号安全设置抽屉
        await page.locator('#web-dock-ai').click();
        await expect(page.locator('#web-ai-drawer')).toHaveClass(/open/);
        await page.locator('#web-ai-close').click();
        await expect(page.locator('#web-ai-drawer')).not.toHaveClass(/open/);

        await page.locator('#web-dock-settings').click();
        await expect(page.locator('#web-settings-drawer')).toHaveClass(/open/);
        await expect(page.locator('#web-sessions-list')).toBeVisible();
        await page.locator('#web-settings-close').click();
        await expect(page.locator('#web-settings-drawer')).not.toHaveClass(/open/);

        await page.locator('#web-nav .web-top-pill[data-view="ops"]').click();
        await expect(page).toHaveURL(/#\/ops/);
        await expect(page.locator('#web-content .web-page-title')).toHaveText('运维工作台');

        // 5. 快捷键 Ctrl+K 呼出快速指令面板并真实检索笔记内容
        await page.keyboard.press('Control+k');
        await expect(page.locator('#web-cmd-backdrop')).toHaveClass(/open/);
        await page.locator('#web-cmd-input').fill('WEB_SEARCH_KEY');
        await expect(page.locator('.web-cmd-item', { hasText: 'Web工作台笔记' })).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('#web-cmd-backdrop')).not.toHaveClass(/open/);

        // 6. 二次防误触退出登录
        await page.locator('#web-user-btn').click();
        await expect(page.locator('#web-user-btn')).toHaveClass(/armed/);
        await page.locator('#web-user-btn').click();
        await expect(page.locator('#web-auth-screen')).not.toHaveClass(/is-hidden/, { timeout: 10_000 });

        harness.assertNoBugs('Desktop Web (1280×800)');
        await context.close();
    });
});
