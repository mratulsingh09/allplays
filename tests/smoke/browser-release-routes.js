import { expect } from '@playwright/test';
import { browserSpecifier } from '../helpers/browser-release.js';

export async function openConfig(page, baseURL, leaderboard, presets, navigate, timeout = 5000) {
    const url = `${baseURL}/edit-config.html#teamId=team-a`;
    const moduleUrl = name => new URL(browserSpecifier(`js/${name}.js`), url).href;
    const bodies = new Map([[moduleUrl('stat-leaderboards'), leaderboard], [moduleUrl('stat-config-presets'), presets]]);
    const served = new Set(), finished = new Set();
    let documents = 0;
    const commit = frame => { if (frame === page.mainFrame() && frame.url() === url) documents++; };
    const complete = request => finished.add(request);
    const match = target => bodies.has(target.href);
    const serve = async route => {
        const request = route.request();
        if (documents !== 1 || request.frame() !== page.mainFrame() || page.url() !== url) return route.fallback();
        await route.fulfill({ contentType: 'application/javascript', body: bodies.get(request.url()) });
        served.add(request);
    };
    page.on('framenavigated', commit).on('requestfinished', complete);
    try {
        await page.route(match, serve);
        await (navigate ? navigate() : page.goto(url, { waitUntil: 'domcontentloaded' }));
        await expect.poll(() => documents === 1 && new Set([...served].filter(r => finished.has(r)).map(r => r.url())),
            { timeout, message: 'completed stat fixtures' }).toEqual(new Set(bodies.keys()));
    } finally {
        page.off('framenavigated', commit).off('requestfinished', complete);
        await page.unroute(match, serve);
    }
}
