import { expect, it, vi } from 'vitest';
import { validatePlayerStatConfig as validate, PLAYER_STAT_CONFIG_ERROR } from '../../js/player-stat-config-validation.js';
import { normalizeStatTrackerConfig as normalize } from '../../js/stat-leaderboards.js';
import * as presets from '../../js/stat-config-presets.js';
import * as app from '../../apps/app/src/lib/adapters/legacyStatConfig.ts';
import cases from '../fixtures/player-stat-visibility.json';

function check(config, valid) {
    expect(validate(config, normalize)).toBe(valid);
    expect(app.validatePlayerStatConfig(config)).toBe(valid);
}
function freeze(value) {
    if (value && typeof value === 'object') Object.values(value).forEach(freeze);
    return Object.freeze(value);
}

it('agrees on frozen shared settings, presets and full catalogs', () => {
    expect(PLAYER_STAT_CONFIG_ERROR).toBe(app.PLAYER_STAT_CONFIG_ERROR);
    for (const { config, valid } of Object.values(cases)) check(freeze(config), valid);
    const configs = presets.getStatConfigPresetOptions().map(({ id }) => presets.getStatConfigPresetById(id));
    for (const config of configs.concat(['Baseball', 'Softball', 'Fastpitch'].map(presets.getDefaultDiamondStatConfigForSport))) {
        check(freeze(config), true);
        check(freeze(JSON.parse(JSON.stringify(config))), true);
    }
});

const row = { id: 'rate_1', label: 'Rate', acronym: 'R' };
const rows = (...statDefinitions) => ({ statDefinitions });
it('checks every supplied field and index without evaluating getters', () => {
    for (const bad of [undefined, null, 0, false, 'x', [], new Date(), new Map()]) {
        check(bad, false);
        if (!Array.isArray(bad)) check({ statDefinitions: bad }, false);
        for (const list of [[bad, row], [row, bad, row], [row, bad]]) check(rows(...list), false);
        for (const key of ['id', 'label', 'acronym']) check(rows({ ...row, [key]: bad }), typeof bad === 'string');
        for (const key of ['scope', 'visibility']) check(rows({ ...row, [key]: bad }), false);
        check(rows({ ...row, formula: bad }), bad === null || typeof bad === 'string');
    }
    const get = vi.fn();
    check({ statDefinitions: [row, , row] }, false);
    check({ statDefinitions: Object.setPrototypeOf(new Array(1), [row]) }, false);
    check(Object.defineProperty({}, 'statDefinitions', { get }), false);
    check({ statDefinitions: Object.defineProperty([], 0, { get }) }, false);
    for (const key of ['id', 'precision']) check(rows(Object.defineProperty({ ...row }, key, { get })), false);
    expect(get).not.toHaveBeenCalled();
    check({ statDefinitions: {} }, false);
    check(Object.create(null), true);
    check(rows(Object.assign(Object.create(null), row)), true);
    for (const value of ['', ' ']) {
        for (const key of ['scope', 'visibility']) check(rows({ ...row, [key]: value }), false);
        check(rows({ ...row, formula: value }), true);
    }
    for (const bad of [{}, { id: ' ', label: 'R' }, { acronym: '!', label: 'R' }]) check(rows(bad), false);
    for (const good of [{ label: 'Stat' }, { id: '', acronym: 'R' }, { acronym: ' ', label: 'R' },
        { ...row, scope: ' TEAM ', visibility: ' PRIVATE ', formula: ' ' }]) check(rows(good), true);
});

it('compares canonical peers before merging, in both orders', () => {
    const first = { ...row, formula: 'PTS/MIN' };
    const canonical = r => normalize(rows(r)).statDefinitions[0];
    for (const delta of [{}, { label: 'Other' }, { acronym: 'X' }, { scope: 'team' }, { visibility: 'private' },
        { formula: 'PTS' }, { formula: null }, { group: 'A' }, { format: 'percentage' },
        { precision: 0 }, { rankingOrder: 'asc' }, { topStat: true }]) {
        const second = { ...first, id: 'Ra-te_1', precision: 2, ...delta };
        const a = canonical(first);
        const b = canonical(second);
        const changed = Object.keys(a).filter(k => a[k] !== b[k]);
        expect(changed).toEqual(delta.formula === null ? ['type', 'formula'] : Object.keys(delta));
        check(rows(first, second), !changed.length);
        check(rows(second, first), !changed.length);
        check(rows(first, { ...second, id: 'rate1' }), true);
    }
});

it('requires a usable isolated result', () => {
    const [canonical] = normalize(rows(row)).statDefinitions;
    for (const result of [null, {}, rows(), rows(canonical, canonical), rows({}), rows(row), rows({ ...canonical, id: 'other' })]) {
        expect(validate(rows(row), () => result)).toBe(false);
    }
    const get = vi.fn(() => row.id);
    expect(validate(rows(row), () => rows(Object.defineProperty(canonical, 'id', { get })))).toBe(false);
    expect(get).not.toHaveBeenCalled();
    expect(validate(rows(row), () => { throw new Error('unavailable'); })).toBe(false);
});
