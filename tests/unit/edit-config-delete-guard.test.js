import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

function readDbSource() {
    return readFileSync(new URL('../../js/db.js', import.meta.url), 'utf8');
}

function readEditConfigSource() {
    return readFileSync(new URL('../../edit-config.html', import.meta.url), 'utf8');
}

function readFirestoreIndexes() {
    return JSON.parse(readFileSync(new URL('../../firestore.indexes.json', import.meta.url), 'utf8'));
}

describe('edit config delete guard', () => {
    it('delegates deletion to the server-authoritative reference guard', () => {
        const source = readDbSource();

        const start = source.indexOf('export async function deleteConfig(teamId, configId) {');
        const end = source.indexOf('// Stats', start);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(end).toBeGreaterThan(start);

        const block = source.slice(start, end);
        expect(block).toContain("httpsCallable(functions, 'deleteStatConfig')");
        expect(block).toContain('await callable({ teamId, configId })');
        expect(block).toContain("httpsCallable(functions, 'resetTeamStatConfigs')");
        expect(block).not.toContain("collectionGroup(db, 'sharedGames')");
        expect(block).not.toContain('Promise.allSettled');
    });

    it('surfaces a clear alert when deletion is blocked', () => {
        const source = readEditConfigSource();

        expect(source).toContain("await mutate('delete', teamId => deleteConfig(teamId, id), id)");
        const block = source.slice(source.indexOf('async function mutate('), source.indexOf("form.addEventListener('submit'"));
        expect(block).toContain('try {');
        expect(block).toContain('await write(owner.teamId)');
        expect(block).toContain('await loadConfigs(');
        expect(block).toContain('} catch (error) {');
        expect(block).toContain("alert(error?.message || 'Error deleting config.');");
    });

    it('declares the collection-group indexes used by the server reference transaction', () => {
        const indexConfig = readFirestoreIndexes();
        const sharedOverrides = indexConfig.fieldOverrides
            .filter((entry) => entry.collectionGroup === 'sharedGames');

        expect(sharedOverrides).toEqual(expect.arrayContaining([
            expect.objectContaining({
                fieldPath: 'teamIds',
                indexes: expect.arrayContaining([
                    expect.objectContaining({ arrayConfig: 'CONTAINS', queryScope: 'COLLECTION_GROUP' })
                ])
            }),
            expect.objectContaining({
                fieldPath: 'statTrackerConfigId',
                indexes: expect.arrayContaining([
                    expect.objectContaining({ order: 'ASCENDING', queryScope: 'COLLECTION_GROUP' })
                ])
            })
        ]));
        const sharedCompositeIndexes = indexConfig.indexes
            .filter((entry) => entry.collectionGroup === 'sharedGames')
            .map((entry) => entry.fields.map((field) => `${field.fieldPath}:${field.arrayConfig || field.order}`));
        expect(sharedCompositeIndexes).toEqual(expect.arrayContaining([
            ['statTrackerConfigId:ASCENDING', 'homeTeamId:ASCENDING'],
            ['statTrackerConfigId:ASCENDING', 'awayTeamId:ASCENDING'],
            ['teamIds:CONTAINS', 'statTrackerConfigId:ASCENDING']
        ]));
    });
});

it('keeps malformed callable replies distinct from an already completed action', async () => {
    const db = readDbSource();
    const source = db.slice(db.indexOf('export async function deleteConfig('), db.indexOf('// Stats\nexport async function logStatEvent'));
    const run = new Function('httpsCallable', 'functions', source.replaceAll('export async', 'async') + '\nreturn { deleteConfig, resetTeamStatConfigs };');
    const actions = data => run(() => async () => ({ data }), {});
    await expect(actions({ deleted: false }).deleteConfig('a', 'first')).resolves.toBe(false);
    await expect(actions({ resetCount: '0' }).resetTeamStatConfigs('a')).resolves.toBe(0);
    await expect(actions({ deleted: 'false' }).deleteConfig('a', 'first')).rejects.toThrow('deletion response is invalid');
    await expect(actions({ resetCount: -1 }).resetTeamStatConfigs('a')).rejects.toThrow('reset response is invalid');
});
