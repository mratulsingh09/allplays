import { it, expect, vi } from 'vitest';
import { browserSpecifier, releaseVersion, current } from '../helpers/browser-release.js';
import { checkRelease, readSnapshot, compatibility } from '../helpers/browser-release-edges.js';

it('accepts complete forward releases and enforces independent floors and safe integers', () => {
    const next = Object.fromEntries(Object.entries(current).map(([key, v]) => [key, String(Number(v) + 1)]));
    for (const [name, floor] of Object.entries({ 'stat-leaderboards': 4, 'stat-config-presets': 4, 'team-stat-config-migration': 4, 'track-finish': 9 })) {
        const path = `js/${name}.js`, { [path]: omitted, ...partial } = current;
        expect(releaseVersion(path, next)).toBe(next[path]);
        for (const bad of [partial, { ...next, [path]: String(floor - 1) }, { ...next, extra: '1' }])
            expect(() => releaseVersion('js/db.js', bad)).toThrow();
    }
    const auth = 'js/auth.js';
    expect(releaseVersion(auth, { ...next, [auth]: '9007199254740991' })).toBe('9007199254740991');
    expect(() => releaseVersion('js/db.js', { ...next, [auth]: '9007199254740992' })).toThrow(auth);
});

it('only mocks the registered query on an inert module', async () => {
    const version = Number(releaseVersion('js/db.js')), id = v => `../helpers/browser-release.js?v=${v}`;
    const spy = vi.fn();
    vi.doMock(id(version), () => ({ releaseVersion: spy }));
    try {
        expect((await import(id(version + 1))).releaseVersion('js/db.js')).toBe(String(version));
        expect(spy).not.toHaveBeenCalled();
        (await import(id(version))).releaseVersion('js/db.js');
        expect(spy).toHaveBeenCalledExactlyOnceWith('js/db.js');
    } finally { vi.doUnmock(id(version)); vi.resetModules(); }
});

it('checks each real declaration, not comments, other kinds or the combined binding set', () => {
    const overlay = 'js/live-game-overlay.js', game = 'game.html', consumer = 'js/track-finish.js';
    const files = [overlay, game, consumer], sources = readSnapshot([...Object.keys(current), game]);
    const required = compatibility.filter(([file]) => files.includes(file));
    const check = changes => checkRelease({ ...sources, ...changes }, required, current, files);
    const reject = (file, source, error) => expect(() => check({ [file]: source })).toThrow(error);
    const state = browserSpecifier('js/live-game-state.js').slice(3), call = `import('./${state}')`;
    const parts = sources[overlay].split(call);
    expect(parts).toHaveLength(3);
    for (const index of [0, 1]) {
        const replace = value => parts.map((part, i) => part + (i === 2 ? '' : i === index ? value : call)).join('');
        for (const omit of ['null', `null /* ${call} */`])
            reject(overlay, replace(omit), /live-game-overlay.js.*live-game-state.js.*expected 2.*got 1/);
        reject(overlay, `import './${state}';\n` + replace('null'), /live-game-state.js.*expected 2.*got 1/);
        reject(overlay, replace(call.replace(/v=\d+/, 'v=1')), './live-game-state.js?v=1');
    }
    reject(overlay, sources[overlay] + `\n${call};`, /live-game-overlay.js.*live-game-state.js.*expected 2.*got 3/);
    const page = sources[game], db = `import { db } from './${browserSpecifier('js/firebase.js')}';`;
    reject(game, page.replace(db, ''), /game.html.*firebase.js.*expected 2.*got 1/);
    for (const change of [page.replace(db, db.replace(' db ', ' other ')), page.replace('collection, deleteField', 'deleteField').replace(db, db.replace(' db ', ' db, collection '))])
        reject(game, change, /game.html.*firebase.js.*bindings/);
    const target = 'js/stat-leaderboards.js', path = browserSpecifier(target).slice(3);
    const line = `import { splitPlayerStatsByVisibility } from './${path}';`;
    for (const bad of ['', `/*${line}*/`, line.replace('splitPlayer', 'other'), line.replace('./', '../'), `import('./${path}')`,
        line.replace(path, path + '-old'), line.replace(path, path.split('?')[0]), line.replace(path, path + '0')])
        reject(consumer, sources[consumer].replace(line, bad), /track-finish.js.*stat-leaderboards.js/);
    reject(consumer, sources[consumer] + `\nimport './${path}';`, /track-finish.js.*expected 1.*got 2/);
    expect(() => check({ [target]: undefined })).toThrow(/missing static target.*stat-leaderboards/);
    check();
});
