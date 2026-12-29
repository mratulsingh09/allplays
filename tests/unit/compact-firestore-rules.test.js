import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildCertificateDefaultsCompatibilityRules } from '../../scripts/build-certificate-defaults-compat-rules.mjs';
import { compactFirestoreRules, prepareFirestoreRulesForRenaming } from '../../scripts/compact-firestore-rules.mjs';

describe('compact Firestore rules', () => {
    it('removes formatting without changing rule expressions or string contents', () => {
        const source = `
            // full-line comment
            match /teams/{teamId} {
                allow read: if value == "https://example.com/a//b"; // inline comment

                allow write: if true;
            }
        `;

        expect(compactFirestoreRules(source)).toBe(
            'match /teams/{teamId}{allow read:if value=="https://example.com/a//b";allow write:if true;}\n'
        );
    });

    it('shortens custom function declarations and calls without changing strings or field names', () => {
        const source = `
            function isVeryLongHelperName(data) {
                return data.isVeryLongHelperName == "isVeryLongHelperName(";
            }
            match /teams/{teamId} {
                allow read: if isVeryLongHelperName(resource.data);
            }
        `;

        expect(compactFirestoreRules(source)).toBe(
            'function A(data){return data.isVeryLongHelperName=="isVeryLongHelperName(";}match /teams/{teamId}{allow read:if A(resource.data);}\n'
        );
    });

    it('drops only exact no-op deny statements from the artifact', () => {
        const source = `
            match /a/{id} {
                allow read: if true;
                allow update: if false;
                allow create, delete: if false;
                allow list: if falseFlag;
                allow get: if false || isOwner();
            }
            match /b/{id} {
                allow read, write: if false;
                match /c/{document=**} {
                    allow write: if false;
                }
            }
            match /d/{id} {
                allow read: if true;
                match /e/{eid} {
                    allow delete: if false;
                }
            }
        `;

        expect(compactFirestoreRules(source)).toBe(
            'match /a/{id}{allow read:if true;allow list:if falseFlag;allow get:if false||isOwner();}match /d/{id}{allow read:if true;}\n'
        );
    });

    it('keeps the production artifact comfortably below the deploy budget', () => {
        const source = readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8');
        const compact = compactFirestoreRules(source);

        expect(Buffer.byteLength(compact, 'utf8')).toBeLessThanOrEqual(132 * 1024);
        expect(compact).toContain('function A(');
        expect(compact).toContain('match /chatConversations/{conversationId}');
        expect(compact).not.toContain('function isTeamOwnerOrAdmin(teamId)');
    });
});

it('spends the first available letter on the most-called helper', () => {
    expect(compactFirestoreRules('function cold(A){return hot(A);} function hot(x){return x;} function tie(){return hot(hot(true));}'))
        .toBe('function C(A){return B(A);}function B(x){return x;}function D(){return B(B(true));}' + '\n');
});

it('does not prune rule-like text inside literals', () => {
    const source = String.raw`function check(){return 'escaped\' {allow read:if false;}' == "match /a{}";}`;
    expect(compactFirestoreRules(source)).toBe(source.replace('check', 'A').replace(' == ', '==').replace('return ', 'return') + '\n');
});

it('counts only bare calls and shares aliases across scopes without leaking state', () => {
    const source = [
        'match /a/{A}{function first(){return second();}function second(){return true;}',
        'allow read:if first() && data.second() && data.second() && $second() && data.first && "second()" != ""; }',
        'match /b/{id}{function first(){return true;} function unused(){return false;}',
        'allow read:if first() && exists(/a/$(first()));}'
    ].join('');
    const expected = [
        'match /a/{A}{function B(){return C();}function C(){return true;}',
        'allow read:if B()&&data.second()&&data.second()&&$second()&&data.first&&"second()"!="";}',
        'match /b/{id}{function B(){return true;}function D(){return false;}',
        'allow read:if B()&&exists(/a/$(B()));}'
    ].join('') + '\n';
    expect(compactFirestoreRules(source)).toBe(expected);
    expect(compactFirestoreRules('function fresh(){return true;}')).toBe('function A(){return true;}\n');
    expect(compactFirestoreRules(source)).toBe(expected);
    expect(compactFirestoreRules('match /b/{id} { allow read: if true; }'))
        .toBe('match /b/{id}{allow read:if true;}\n');
});

it('reserves all source identifiers, even in pruned paths and existing short helpers', () => {
    const letters = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i));
    const filled = Array.from({ length: 37 }, (_, i) => 'f' + i.toString(36));
    const source = 'match /' + [...letters, ...filled].join('/') + '{allow read:if false;}' +
        'function f11(f12){return f12;}function cold(){return f11(true);}';
    expect(compactFirestoreRules(source)).toBe('function f13(f12){return f12;}function f14(){return f13(true);}\n');
});

// Independent comparison: split out quoted text, pair declarations by position,
// then expand only bare calls and declarations in code chunks.
const codeChunks = (text) => text.split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/s);
const declarations = (text) => codeChunks(text).filter((_, i) => i % 2 === 0)
    .flatMap((code) => [...code.matchAll(/\bfunction (\w+)\(/g)].map((match) => match[1]));
const restore = (text, names) => codeChunks(text).map((chunk, i) => i % 2 === 1 ? chunk :
    chunk.replace(/(?<![\w.$])([A-Za-z_]\w*)(?=\()/g, (word) => names.get(word) ?? word)).join('');

const rawRules = readFileSync(new URL('../../firestore.rules', import.meta.url), 'utf8');
it.each([
    ['final', rawRules],
    ['compatibility', buildCertificateDefaultsCompatibilityRules(rawRules)]
])('recovers exactly the prepared %s source after reversing aliases', (_, source) => {
    const prepared = prepareFirestoreRulesForRenaming(source) + '\n';
    const compact = compactFirestoreRules(source);
    const original = declarations(prepared);
    const aliases = declarations(compact);
    expect(aliases).toHaveLength(original.length);
    const expand = new Map(aliases.map((alias, i) => [alias, original[i]]));
    expect(expand.size).toBe(new Set(original).size);
    expect(new Set(expand.values())).toEqual(new Set(original));
    const sourceIdentifiers = new Set(codeChunks(source.replace(/^\s*\/\/.*$/gm, ''))
        .filter((_, i) => i % 2 === 0).join(' ').match(/[A-Za-z_]\w*/g));
    expect([...expand.keys()].filter((alias) => sourceIdentifiers.has(alias))).toEqual([]);
    expect(restore(compact, expand)).toBe(prepared);
    expect(restore(compact.replace('service cloud.firestore', 'service cloud.storage'), expand))
        .not.toBe(prepared);
});
