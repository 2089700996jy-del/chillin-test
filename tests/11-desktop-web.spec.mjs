import { test, expect } from '@playwright/test';
import { attachPwaHarness } from '../src/support/pwa-harness.mjs';
import { uniqueUser } from '../src/support/test-data.mjs';
import { readRuntime } from '../src/env/ports.mjs';

test.describe('Desktop Web (1280×800 Chromium) 核心体验验证 @core', () => {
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

        // 2. 登录后自动进入极简个人工作台，无横向溢出
        await expect(page.locator('#web-auth-screen')).toHaveClass(/is-hidden/, { timeout: 15_000 });
        await expect(page.locator('#web-app-screen')).not.toHaveClass(/is-hidden/, { timeout: 15_000 });
        await expect(page.locator('#web-content .web-page-title')).toHaveText('个人工作台');
        await expect(page.locator('#web-content .web-wb-card')).toHaveCount(3);
        await expect(page.locator('#web-content .web-wb-lower')).toBeVisible();
        await expect(page.locator('#web-content .web-rhythm-bars')).toBeVisible();

        const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
        expect(overflow).toBe(true);

        // 3. 最近更新筛选与工作台卡片交互
        await page.locator('[data-recent-filter="feeds"]').click();
        await expect(page.locator('[data-recent-filter="feeds"]')).toHaveClass(/active/);
        await page.locator('[data-recent-filter="all"]').click();
        await expect(page.locator('[data-recent-filter="all"]')).toHaveClass(/active/);

        // 4. 顶部胶囊导航切换与随手记 / 笔记 CRUD / Agent 协同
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
        await expect(page.locator('#web-content .web-page-title')).toHaveText('笔记');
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
        await expect(page.locator('#web-content .web-page-title')).toHaveText('个人工作台');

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

    test('网页剪藏完整链路：添加收藏 -> 剪藏失败恢复重试 -> 防重复创建 -> 跨设备同步验证', async ({ browser }) => {
        const { appOrigin } = readRuntime();
        const user = uniqueUser('clip');

        const deviceA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const harnessA = await attachPwaHarness(deviceA);
        const pageA = await deviceA.newPage();

        const regRes = await pageA.request.post(`${appOrigin}/api/auth/register`, {
            data: { username: user.username, password: user.password },
        });
        expect(regRes.ok()).toBe(true);
        await deviceA.clearCookies();

        await pageA.goto(appOrigin + '/web/#/ops', { waitUntil: 'load' });
        await pageA.locator('#web-auth-username').fill(user.username);
        await pageA.locator('#web-auth-password').fill(user.password);
        await Promise.all([
            pageA.waitForResponse((r) => new URL(r.url()).pathname === '/api/auth/login' && r.ok(), { timeout: 15_000 }),
            pageA.locator('#web-auth-submit').click(),
        ]);
        await expect(pageA.locator('#web-app-screen')).not.toHaveClass(/is-hidden/, { timeout: 15_000 });

        // 1. 进入收藏，添加一条真实网页收藏
        await pageA.locator('#web-nav .web-top-pill[data-view="bookmarks"]').click();
        await expect(pageA).toHaveURL(/#\/bookmarks/);
        const clipUrl = `https://example.com/clip-${Date.now()}`;
        const clipTitle = 'WebClip 跨端验证文章';
        await pageA.locator('#web-bm-title').fill(clipTitle);
        await pageA.locator('#web-bm-url').fill(clipUrl);
        await Promise.all([
            pageA.waitForResponse((r) => (r.url().includes('/api/sync/batch') || r.url().includes('/api/bookmarks')) && r.ok()),
            pageA.locator('#web-bm-form button[type="submit"]').click(),
        ]);
        await expect(pageA.locator('[data-clip-bm]').first()).toBeVisible();

        // 2. 模拟剪藏接口返回正文，但首次云端同步失败（验证本地保留且不误报成功）
        await pageA.route('**/api/bookmarks/clip', async (route) => {
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    ok: true,
                    title: clipTitle,
                    url: clipUrl,
                    content: `> 来源：[${clipTitle}](${clipUrl})\n\n这是网页剪藏提炼的核心内容。`,
                }),
            });
        });

        let forceSyncFail = true;
        await pageA.route('**/api/sync/batch', async (route) => {
            if (forceSyncFail) {
                await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'simulated sync failure' }) });
                return;
            }
            await route.continue();
        });

        harnessA.allowExpectedFault({ pathname: '/api/sync/batch', status: 500, reason: 'simulated clip sync failure' });
        await pageA.locator('[data-clip-bm]').first().click();
        await expect(pageA).toHaveURL(/#\/notes/, { timeout: 10_000 });
        await expect(pageA.locator('#toast-container')).toContainText('云端同步失败');
        await expect(pageA.locator('#web-note-title')).toHaveValue(clipTitle);

        // 3. 恢复云端通道并触发重试同步至云端
        forceSyncFail = false;
        harnessA.clearExpectedFaults();
        await Promise.all([
            pageA.waitForResponse((r) => r.url().includes('/api/sync/batch') && r.status() === 200, { timeout: 15_000 }),
            pageA.locator('#web-dock-sync').click(),
        ]);

        // 4. 回到收藏再次点击同一条剪藏，验证更新复用而不重复创建多条笔记
        await pageA.locator('#web-nav .web-top-pill[data-view="bookmarks"]').click();
        await Promise.all([
            pageA.waitForResponse((r) => r.url().includes('/api/sync/batch') && r.status() === 200, { timeout: 15_000 }),
            pageA.locator('[data-clip-bm]').first().click(),
        ]);
        await expect(pageA).toHaveURL(/#\/notes/, { timeout: 10_000 });
        await expect(pageA.locator('#web-content .web-note-nav-title', { hasText: clipTitle })).toHaveCount(1);

        // 5. 新开设备 B 登录同一账号，验证笔记已从云端真实同步
        const deviceB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const harnessB = await attachPwaHarness(deviceB);
        const pageB = await deviceB.newPage();
        await pageB.goto(appOrigin + '/web/#/ops', { waitUntil: 'load' });
        await pageB.locator('#web-auth-username').fill(user.username);
        await pageB.locator('#web-auth-password').fill(user.password);
        await Promise.all([
            pageB.waitForResponse((r) => new URL(r.url()).pathname === '/api/auth/login' && r.ok(), { timeout: 15_000 }),
            pageB.locator('#web-auth-submit').click(),
        ]);
        await expect(pageB.locator('#web-app-screen')).not.toHaveClass(/is-hidden/, { timeout: 15_000 });
        await pageB.locator('#web-nav .web-top-pill[data-view="notes"]').click();
        await expect(pageB.locator('#web-content .web-note-nav-title', { hasText: clipTitle })).toBeVisible({ timeout: 15_000 });

        harnessA.assertNoBugs('Desktop Web Clip Device A');
        harnessB.assertNoBugs('Desktop Web Clip Device B');
        await deviceA.close();
        await deviceB.close();
    });
});
