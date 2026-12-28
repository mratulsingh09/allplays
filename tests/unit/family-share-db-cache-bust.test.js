import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

// Keep the viewer on the shared versioned database module without importing source readers.

function read(rel) {
    return readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
}

describe('family-share db.js cache-busting', () => {
    const html = read('family.html');

    it('family.html imports only getFamilyShareView from db.js', () => {
        expect(html).toMatch(/import\s*\{\s*getFamilyShareView\s*\}\s*from\s*'\.\/js\/db\.js\?v=\d+'/);
        expect(html).not.toContain('getFamilyShareToken');
        expect(html).not.toContain('resolveFamilyShareTokenChildren');
    });

    it('the db.js import is not pinned to a pre-export cache version', () => {
        const match = html.match(/getFamilyShareView[^}]*\}\s*from\s*'\.\/js\/db\.js\?v=(\d+)'/);
        expect(match, 'db.js import with getFamilyShareView should exist').toBeTruthy();
        const version = Number(match[1]);
        const parentVersion = read('parent-dashboard.html').match(/\.\/js\/db\.js\?v=(\d+)'/)?.[1];
        expect(parentVersion).toBeTruthy();
        expect(version).toBe(Number(parentVersion));
    });

    it('the export actually exists in js/db.js', () => {
        expect(read('js/db.js')).toMatch(/export\s+(async\s+)?function\s+getFamilyShareView\b|export\s*\{[^}]*\bgetFamilyShareView\b/);
    });
});
