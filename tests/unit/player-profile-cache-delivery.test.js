import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function read(relativePath) {
    return readFileSync(resolve(process.cwd(), relativePath), 'utf8');
}

describe('player profile cache delivery', () => {
    it('bumps externally loaded entry modules whose Firebase imports changed', () => {
        const entryModules = {
            'admin.html': 'js/admin.js?v=443383',
            'badge-controller.html': 'js/badge-controller.js?v=8',
            'certificates.html': 'js/certificates/studio.js?v=443406',
            'live-game.html': 'js/live-game.js?v=443405',
            'live-game-overlay.html': 'js/live-game-overlay.js?v=111',
            'live-tracker.html': 'js/live-tracker.js?v=443362',
            'team-fees.html': 'js/team-fees-admin.js?v=443402',
            'team-media.html': 'js/team-media.js?v=44565',
            'track-basketball.html': 'js/track-basketball.js?v=443358',
            'tracking-items.html': 'js/tracking-items-admin.js?v=443400'
        };

        for (const [pagePath, expectedEntryModule] of Object.entries(entryModules)) {
            expect(read(pagePath)).toContain(expectedEntryModule);
        }
    });

    it('delivers updated shared utility and nested entry-module imports', () => {
        expect(read('js/utils.js')).toContain("import('./global-search.js?v=443393')");
        expect(read('drills.html')).toContain('js/team-admin-banner.js?v=443387');
        expect(read('game-day.html')).toContain('js/team-admin-banner.js?v=443387');
        expect(read('js/certificates/studio.js')).toContain('team-admin-banner.js?v=443387');
        expect(read('team.html')).toContain('js/team-staff-permissions.js?v=443385');
    });
});
