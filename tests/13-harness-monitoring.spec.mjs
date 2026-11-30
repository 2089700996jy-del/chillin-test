import { test, expect } from '@playwright/test';
import {
    attachPwaHarness,
    setExternalFaultMode,
} from '../src/support/pwa-harness.mjs';
import { uniqueUser } from '../src/support/test-data.mjs';

test.describe('P1-01 运行时错误监控可信度反向测试 @core', () => {
    test.afterEach(async () => {
        await setExternalFaultMode({ mode: 'ok', delayMs: 0, clearRequests: true }).catch(() => {});
    });

    test('反向测试 1：人为制造非预期 console.error，assertNoBugs() 默认必须失败', async ({ browser }) => {
        const context = await browser.newContext();
        const harness = await attachPwaHarness(context);
        const page = await context.newPage();

        await harness.registerAndEnter(page, uniqueUser('mon_con'));
        await page.evaluate(() => {
            console.error('[injected-unexpected-console-error] simulated runtime failure');
        });
        await page.waitForTimeout(100);

        expect(
            () => harness.assertNoBugs('非预期 console.error 阻断校验'),
            '默认 assertNoBugs() 必须因非预期 console.error 失败'
        ).toThrow(/injected-unexpected-console-error|console\.error/);

        await context.close();
    });

    test('反向测试 2：人为制造登录后异常 401，assertNoBugs() 默认必须失败', async ({ browser }) => {
        const context = await browser.newContext();
        const harness = await attachPwaHarness(context);
        const page = await context.newPage();

        await harness.registerAndEnter(page, uniqueUser('mon_401'));
        const resStatus = await page.evaluate(async () => {
            await fetch('/api/auth/logout', { method: 'POST' });
            const res = await fetch('/api/notes');
            return res.status;
        });
        expect(resStatus).toBe(401);
        await page.waitForTimeout(100);

        expect(
            () => harness.assertNoBugs('登录后异常 401 阻断校验'),
            '默认 assertNoBugs() 必须因登录后 401 失败'
        ).toThrow(/401 after login|\/api\/notes/);

        await context.close();
    });

    test('正向校验 3：登录前正常的 /api/auth/me 401 不应被误判为业务故障', async ({ browser }) => {
        const context = await browser.newContext();
        const harness = await attachPwaHarness(context);
        const page = await context.newPage();

        const me401Promise = page.waitForResponse(
            (r) => new URL(r.url()).pathname === '/api/auth/me' && r.status() === 401
        );
        await page.goto(harness.runtime.appOrigin + '/', { waitUntil: 'load' });
        await me401Promise;
        await expect(page.locator('#auth-overlay')).toBeVisible();

        harness.assertNoBugs('登录前 /api/auth/me 401 正常流');
        expect(harness.state.postAuth401s).toEqual([]);
        expect(harness.state.allowedEvents.some((e) => e.includes('/api/auth/me'))).toBe(true);

        await context.close();
    });

    test('正向校验 4：主动断网产生的浏览器网络错误不应被误判为应用故障', async ({ browser }) => {
        const context = await browser.newContext();
        const harness = await attachPwaHarness(context);
        const page = await context.newPage();

        await harness.registerAndEnter(page, uniqueUser('mon_off'));
        await context.setOffline(true);

        await page.evaluate(async () => {
            try {
                await fetch('/api/notes');
            } catch {
                // expected network disconnect error
            }
        });
        await page.waitForTimeout(100);

        harness.assertNoBugs('主动断网网络错误放行校验');
        await context.setOffline(false);
        await context.close();
    });

    test('反向+正向校验 5：声明允许特定上游故障时放行预期错误，但仍阻断非预期错误', async ({ browser }) => {
        const context = await browser.newContext();
        const harness = await attachPwaHarness(context);
        const page = await context.newPage();

        await harness.registerAndEnter(page, uniqueUser('mon_fault'));

        // 先构造花园语料以便触发上游 LLM 请求
        const marker = `FaultProbe_${Date.now()}`;
        await page.locator('.mobile-tab-item[data-view="feeds"]').click();
        await page.locator('#feed-input-text').fill(`测试 ${marker}`);
        await Promise.all([
            page.waitForResponse((r) => r.url().includes('/api/feeds') && r.ok()),
            page.locator('#btn-send-feed').click(),
        ]);

        // 仅允许 /api/ai/chat 的预期 5xx 故障注入
        if (typeof harness.allowExpectedFault === 'function') {
            harness.allowExpectedFault({
                pathname: '/api/ai/chat',
                statusMin: 500,
                statusMax: 599,
                reason: 'fake-externals error500 fault injection',
            });
        } else {
            harness.setAllowServerErrors(true);
            harness.setAllowConsoleErrors(true);
        }
        await setExternalFaultMode({ mode: 'error500', delayMs: 0 });

        await page.locator('#btn-open-ai-chat').click();
        await page.locator('#ai-chat-input').fill(`结合 ${marker} 测试故障注入`);
        await Promise.all([
            page.waitForResponse((r) => r.url().includes('/api/ai/chat')),
            page.locator('#btn-send-ai-chat').click(),
        ]);

        harness.assertNoBugs('预期上游 /api/ai/chat 500 故障注入');

        // 同一故障注入窗口内，若出现非预期的 console.error（非 /api/ai/chat 500），仍必须失败
        await page.evaluate(() => {
            console.error('[unexpected-during-fault-injection] unrelated bug');
        });
        await page.waitForTimeout(100);

        expect(
            () => harness.assertNoBugs('故障注入期间非预期 console.error 仍应阻断'),
            '白名单不能过宽，非预期 console.error 必须仍然失败'
        ).toThrow(/unexpected-during-fault-injection|console\.error/);

        await context.close();
    });

    test('隔离校验 6：恢复正常状态后，后续测试不应继承上一个测试的错误状态', async ({ browser }) => {
        const context = await browser.newContext();
        const harness = await attachPwaHarness(context);
        const page = await context.newPage();

        await harness.registerAndEnter(page, uniqueUser('mon_clean'));
        harness.assertNoBugs('新测试上下文应保持干净状态');

        await context.close();
    });
});
