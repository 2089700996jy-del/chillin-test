import { test, expect } from '@playwright/test';
import {
    attachPwaHarness,
    waitForServiceWorkerReady,
} from '../src/support/pwa-harness.mjs';
import { uniqueUser } from '../src/support/test-data.mjs';

test.describe('P1 PWA 离线生命线、增量补偿与双端同步冲突 @core', () => {
    test('真实 Service Worker 预缓存、断网零白屏启动、离线写作重连自动同步到另一台设备', async ({ browser }) => {
        const user = uniqueUser('pwa');
        const deviceA = await browser.newContext();
        const harnessA = await attachPwaHarness(deviceA);
        const pageA = await deviceA.newPage();

        await harnessA.registerAndEnter(pageA, user);
        await expect(pageA.locator('#sync-status')).toHaveAttribute('data-tone', 'ok', { timeout: 10_000 });
        const swInfo = await waitForServiceWorkerReady(pageA);
        expect(swInfo.cachedCount).toBeGreaterThan(25);

        // 先在线发一条随手记确保云端基线就绪
        await pageA.locator('.mobile-tab-item[data-view="feeds"]').click();
        await pageA.locator('#feed-input-text').fill('在线基线随手记 #sync');
        await Promise.all([
            pageA.waitForResponse((r) => r.url().includes('/api/feeds') && r.ok()),
            pageA.locator('#btn-send-feed').click(),
        ]);
        await expect(pageA.locator('.feed-item-card', { hasText: '在线基线随手记' })).toBeVisible();

        // 模拟真机进入地铁/飞机彻底断网（断网网络错误由 harness 自动识别放行，无需全局关闭 console 监控）
        await deviceA.setOffline(true);

        // 断网下直接冷刷新整页：验证 Service Worker + IndexedDB 零白屏秒开！
        await pageA.reload({ waitUntil: 'domcontentloaded' });
        await expect(pageA.locator('#auth-overlay')).toHaveClass(/hidden/, { timeout: 10_000 });
        await expect(pageA.locator('#view-feeds')).toHaveClass(/active/);
        await expect(pageA.locator('.feed-item-card', { hasText: '在线基线随手记' })).toBeVisible();

        // 断网下新建笔记与随手记
        await pageA.locator('#feed-input-text').fill('地铁断网期间记录的想法 #offline');
        await pageA.locator('#btn-send-feed').click();
        await expect(pageA.locator('.feed-item-card', { hasText: '地铁断网期间记录的想法' })).toBeVisible();

        await pageA.locator('.mobile-tab-item[data-view="notes"]').click();
        await pageA.locator('#btn-create-new').click();
        await pageA.locator('#edit-note-title').fill('离线创作的长笔记');
        await pageA.locator('#edit-note-content').fill('断网时保存在 IndexedDB，联网后应自动补偿同步到云端 D1。');
        await pageA.locator('#btn-save-note').click();
        await expect(pageA.locator('#notes-list-container .note-item', { hasText: '离线创作的长笔记' })).toBeVisible();

        // 恢复网络并等待真实批量同步推送请求完成（必须在 setOffline(false) 前挂载监听，避免浏览器原生 online 抢跑）
        const batchSyncPromise = pageA.waitForResponse((r) => r.url().includes('/api/sync/batch') && r.status() === 200);
        await deviceA.setOffline(false);
        await pageA.evaluate(() => window.dispatchEvent(new Event('online')));
        await batchSyncPromise;
        await expect(pageA.locator('#sync-status')).toHaveAttribute('data-tone', 'ok', { timeout: 10_000 });

        // 打开全新第二台设备（无任何本地 IndexedDB 缓存）登录同一账号，验证数据全部上云
        const deviceB = await browser.newContext();
        const harnessB = await attachPwaHarness(deviceB);
        const pageB = await deviceB.newPage();
        await harnessB.loginAndEnter(pageB, user);

        await pageB.locator('.mobile-tab-item[data-view="feeds"]').click();
        await expect(pageB.locator('.feed-item-card', { hasText: '地铁断网期间记录的想法' })).toBeVisible({ timeout: 15_000 });

        await pageB.locator('.mobile-tab-item[data-view="notes"]').click();
        await expect(pageB.locator('#notes-list-container .note-item', { hasText: '离线创作的长笔记' })).toBeVisible({ timeout: 15_000 });

        harnessA.assertNoBugs('PWA 断网重连设备 A');
        harnessB.assertNoBugs('PWA 同步验证设备 B');
        await deviceA.close();
        await deviceB.close();
    });

    test('双设备同时修改同一条笔记触发同步冲突中心并成功裁决（不静默覆盖丢失）', async ({ browser }) => {
        const user = uniqueUser('conflict');
        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        const harnessA = await attachPwaHarness(ctxA);
        const harnessB = await attachPwaHarness(ctxB);
        const pageA = await ctxA.newPage();
        const pageB = await ctxB.newPage();

        // 设备 A 创建初始笔记并等待入库确认
        await harnessA.registerAndEnter(pageA, user);
        await expect(pageA.locator('#sync-status')).toHaveAttribute('data-tone', 'ok', { timeout: 10_000 });
        await pageA.locator('.mobile-tab-item[data-view="notes"]').click();
        await pageA.locator('#btn-create-new').click();
        await pageA.locator('#edit-note-title').fill('双端冲突靶子笔记');
        await pageA.locator('#edit-note-content').fill('初始版本 v1');
        await Promise.all([
            pageA.waitForResponse((r) => (r.url().includes('/api/sync/batch') || r.url().includes('/api/notes')) && r.ok()),
            pageA.locator('#btn-save-note').click(),
        ]);
        await expect(pageA.locator('#view-notes')).toHaveClass(/active/, { timeout: 10_000 });
        await expect(pageA.locator('#notes-list-container .note-item', { hasText: '双端冲突靶子笔记' })).toBeVisible();
        const notesOnA = await (await pageA.request.get(`${harnessA.runtime.appOrigin}/api/notes`)).json();
        expect(notesOnA.some((n) => n.title === '双端冲突靶子笔记'), `A D1 notes: ${JSON.stringify(notesOnA.map(n => n.title))}`).toBe(true);

        // 设备 B 登录并等待云端拉取完成，验证同一版本 v1
        await Promise.all([
            pageB.waitForResponse((r) => r.url().includes('/api/sync/pull') && r.ok()),
            harnessB.loginAndEnter(pageB, user),
        ]);
        await expect(pageB.locator('#sync-status')).toHaveAttribute('data-tone', 'ok', { timeout: 10_000 });
        const notesOnB = await (await pageB.request.get(`${harnessB.runtime.appOrigin}/api/notes`)).json();
        expect(notesOnB.some((n) => n.title === '双端冲突靶子笔记'), `B D1 notes: ${JSON.stringify(notesOnB.map(n => n.title))}`).toBe(true);
        await pageB.locator('.mobile-tab-item[data-view="notes"]').click();
        await expect(pageB.locator('#notes-list-container .note-item', { hasText: '双端冲突靶子笔记' })).toBeVisible({ timeout: 15_000 });

        // 设备 A 先在线修改为 v2 并等待云端落库响应
        await pageA.locator('#notes-list-container .note-item', { hasText: '双端冲突靶子笔记' }).click();
        await expect(pageA.locator('#view-note-editor')).toHaveClass(/active/);
        await pageA.locator('#edit-note-content').fill('设备 A 修改后的内容 v2');
        await Promise.all([
            pageA.waitForResponse((r) => (r.url().includes('/api/sync/batch') || r.url().includes('/api/notes')) && r.ok()),
            pageA.locator('#btn-save-note').click(),
        ]);

        // 设备 B 断网并离线把同一条笔记改写为 v3
        harnessB.setAllowConsoleErrors(true);
        await ctxB.setOffline(true);
        await pageB.locator('#notes-list-container .note-item', { hasText: '双端冲突靶子笔记' }).click();
        await expect(pageB.locator('#view-note-editor')).toHaveClass(/active/);
        await pageB.locator('#edit-note-content').fill('设备 B 离线修改的内容 v3');
        await pageB.locator('#btn-save-note').click();

        // 设备 B 恢复联网，仅通过真实 online 事件触发黑盒自动同步，等待 /api/sync/pull 完成（先挂载监听防抢跑）
        harnessB.setAllowConsoleErrors(false);
        const pullSyncPromise = pageB.waitForResponse((r) => r.url().includes('/api/sync/pull') && r.status() === 200);
        await ctxB.setOffline(false);
        await pageB.evaluate(() => window.dispatchEvent(new Event('online')));
        await pullSyncPromise;

        await expect(pageB.locator('#sync-conflict-banner')).toBeVisible({ timeout: 15_000 });
        await pageB.locator('#sync-conflict-open').click();
        await expect(pageB.locator('#sync-conflict-modal')).toHaveClass(/active|open|show|visible/i);
        await expect(pageB.locator('#sync-conflict-list')).toContainText('双端冲突靶子笔记');

        // 裁决保留本地版本或云端版本后冲突条消失
        await Promise.all([
            pageB.waitForResponse((r) => r.url().includes('/api/sync/batch') && r.ok()),
            pageB.locator('#sync-conflict-list button', { hasText: /保留本地/ }).first().click(),
        ]);
        await expect(pageB.locator('#sync-conflict-banner')).toBeHidden({ timeout: 10_000 });

        // 断言最终数据已在 UI、后端 D1 与设备 A 之间收敛一致
        const notesResB = await pageB.request.get(`${harnessB.runtime.appOrigin}/api/notes`);
        expect(notesResB.ok()).toBe(true);
        const notesB = await notesResB.json();
        const resolvedNote = notesB.find((n) => n.title === '双端冲突靶子笔记');
        expect(resolvedNote?.content).toBe('设备 B 离线修改的内容 v3');

        await Promise.all([
            pageA.waitForResponse((r) => r.url().includes('/api/sync/pull') && r.ok()),
            pageA.reload({ waitUntil: 'load' }),
        ]);
        await expect(pageA.locator('#sync-status')).toHaveAttribute('data-tone', 'ok', { timeout: 10_000 });
        await pageA.locator('.mobile-tab-item[data-view="notes"]').click();
        await pageA.locator('#notes-list-container .note-item', { hasText: '双端冲突靶子笔记' }).click();
        await expect(pageA.locator('#edit-note-content')).toHaveValue('设备 B 离线修改的内容 v3');

        harnessA.assertNoBugs('冲突测试设备 A');
        harnessB.assertNoBugs('冲突测试设备 B');
        await ctxA.close();
        await ctxB.close();
    });

    test('周记新增、修改、刷新与跨设备重登后状态一致', async ({ browser }) => {
        const user = uniqueUser('weekly');
        const ctxA = await browser.newContext();
        const ctxB = await browser.newContext();
        const harnessA = await attachPwaHarness(ctxA);
        const harnessB = await attachPwaHarness(ctxB);
        const pageA = await ctxA.newPage();
        const pageB = await ctxB.newPage();

        await harnessA.registerAndEnter(pageA, user);
        await expect(pageA.locator('#sync-status')).toHaveAttribute('data-tone', 'ok', { timeout: 10_000 });

        // 1. 设备 A 新增周记并等待落库
        await pageA.locator('.mobile-tab-item[data-view="home"]').click();
        await pageA.locator('#btn-create-new').click();
        await expect(pageA.locator('#view-editor')).toHaveClass(/active/);
        await pageA.locator('#edit-title').fill('2026-W48 跨端同步周记');
        await pageA.locator('#edit-summary').fill('初始摘要 v1');
        await pageA.locator('#edit-content').fill('第一版周记正文内容');
        await Promise.all([
            pageA.waitForResponse((r) => (r.url().includes('/api/sync/batch') || r.url().includes('/api/weeklies')) && r.ok()),
            pageA.locator('#btn-save-edit').click(),
        ]);
        await expect(pageA.locator('#view-home')).toHaveClass(/active/, { timeout: 10_000 });

        // 2. 设备 A 修改该周记并刷新验证持久化
        const cardA = pageA.locator('#gallery-container').getByText('2026-W48 跨端同步周记').first();
        await expect(cardA).toBeVisible({ timeout: 10_000 });
        await cardA.click();
        await expect(pageA.locator('#view-article')).toHaveClass(/active/, { timeout: 10_000 });
        await pageA.locator('#btn-edit-article').evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await pageA.locator('#btn-edit-article').click();
        await expect(pageA.locator('#view-editor')).toHaveClass(/active/);
        await pageA.locator('#edit-summary').fill('修订后摘要 v2');
        await pageA.locator('#edit-content').fill('修订后的周记正文内容 v2');
        await Promise.all([
            pageA.waitForResponse((r) => (r.url().includes('/api/sync/batch') || r.url().includes('/api/weeklies')) && r.ok()),
            pageA.locator('#btn-save-edit').click(),
        ]);
        await pageA.reload({ waitUntil: 'load' });
        await expect(pageA.locator('#gallery-container')).toContainText('2026-W48 跨端同步周记', { timeout: 10_000 });
        await expect(pageA.locator('#gallery-container')).toContainText('修订后摘要 v2');

        // 3. 设备 B 首次登录拉取并验证看到修订后周记，退出重登后仍一致
        await Promise.all([
            pageB.waitForResponse((r) => r.url().includes('/api/sync/pull') && r.ok()),
            harnessB.loginAndEnter(pageB, user),
        ]);
        await expect(pageB.locator('#sync-status')).toHaveAttribute('data-tone', 'ok', { timeout: 10_000 });
        await expect(pageB.locator('#gallery-container')).toContainText('2026-W48 跨端同步周记', { timeout: 10_000 });
        await expect(pageB.locator('#gallery-container')).toContainText('修订后摘要 v2');

        await pageB.locator('#btn-logout').click();
        await expect(pageB.locator('#auth-overlay')).not.toHaveClass(/hidden/, { timeout: 10_000 });
        await Promise.all([
            pageB.waitForResponse((r) => r.url().includes('/api/sync/pull') && r.ok()),
            harnessB.loginAndEnter(pageB, user),
        ]);
        await expect(pageB.locator('#gallery-container')).toContainText('2026-W48 跨端同步周记', { timeout: 10_000 });
        await expect(pageB.locator('#gallery-container')).toContainText('修订后摘要 v2');

        harnessA.assertNoBugs('周记同步设备 A');
        harnessB.assertNoBugs('周记同步设备 B');
        await ctxA.close();
        await ctxB.close();
    });
});
