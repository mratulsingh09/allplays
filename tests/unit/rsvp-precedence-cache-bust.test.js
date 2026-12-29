import { auth, calendar, checkFiles, chrome, database, entries, shared } from '../helpers/browser-release-edges.js';
import { releaseVersion } from '../helpers/browser-release.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readRepoFile(path) {
    return readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
}

describe('RSVP precedence cache delivery', () => {
    it('uses the public-boundary db module key and versions the indirect staff breakdown graph', () => {
        const dbSource = readRepoFile('js/db.js');
        const breakdownSource = readRepoFile('js/game-day-rsvp-breakdown.js');
        checkFiles(database);
        expect(dbSource).toContain(`from './rsvp-summary.js?v=${releaseVersion('js/rsvp-summary.js')}';`);
        expect(dbSource).toContain(`from './game-day-rsvp-breakdown.js?v=${releaseVersion('js/game-day-rsvp-breakdown.js')}';`);
        expect(breakdownSource).toContain(`from './rsvp-summary.js?v=${releaseVersion('js/rsvp-summary.js')}';`);
    });

    it('versions every deployed auth consumer after auth adopts the fresh db key', () => {
        checkFiles([...auth, ...chrome]);
    });

    it('propagates fresh keys through cached wrapper and shared utility entry modules', () => {
        checkFiles([...entries, ...shared, ...calendar]);
        expect(readRepoFile('js/utils.js')).toContain(`import('./global-search.js?v=${releaseVersion('js/global-search.js')}')`);
        expect(readRepoFile('js/db.js')).toContain(`from './utils.js?v=${releaseVersion('js/utils.js')}';`);
        expect(readRepoFile('parent-dashboard.html')).toContain(`js/utils.js?v=${releaseVersion('js/utils.js')}`);
        expect(readRepoFile('js/live-game.js')).toContain(`from './live-game-state.js?v=${releaseVersion('js/live-game-state.js')}';`);
    });

    it('guards the shared utils cache key and all of its production consumers', () => {
        const guard = readRepoFile('scripts/check-critical-cache-bust.mjs');

        expect(guard).toContain("changedFile: 'js/utils.js'");
        expect(guard).toContain('js/utils.js changed but production consumers do not share one cache version.');
        expect(guard).toContain('js/utils.js changed without increasing the shared production utils.js cache version.');
        expect(guard).toContain("execGit(['show', `${ref}:${file}`])");
        expect(guard).toContain("execGit(['merge-base', diffBase.split('...')[0], 'HEAD'])");
        expect(guard).not.toContain("diffText.matchAll(/^\\+(?!\\+\\+\\+).*\\/utils\\.js");
    });
});
