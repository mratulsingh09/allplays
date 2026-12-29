import { checkFiles, entries, shared } from '../helpers/browser-release-edges.js';
import { releaseVersion } from '../helpers/browser-release.js';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function read(relativePath) {
    return readFileSync(resolve(process.cwd(), relativePath), 'utf8');
}

describe('player profile cache delivery', () => {
    it('bumps externally loaded entry modules whose Firebase imports changed', () => {
        checkFiles(entries);
    });

    it('delivers updated shared utility and nested entry-module imports', () => {
        checkFiles(shared);
        expect(read('js/utils.js')).toContain(`import('./global-search.js?v=${releaseVersion('js/global-search.js')}')`);
    });
});
