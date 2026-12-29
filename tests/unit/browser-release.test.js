import { expect, it, vi } from 'vitest';
import { browserSpecifier, releaseVersion, current } from '../helpers/browser-release.js';
import { checkRelease, readSnapshot, chrome, generator, entries } from '../helpers/browser-release-edges.js';

const db = 'js/db.js';
const id = browserSpecifier(db);
const next = { ...current, [db]: String(Number(current[db]) + 1) };

it('checks the complete release before serving singleton, shared and isolated mock IDs', () => {
    expect(browserSpecifier('js/admin.js')).toBe(`js/admin.js?v=${current['js/admin.js']}`);
    expect(browserSpecifier(db, '../../')).toBe(`../../js/db.js?v=${current[db]}`);
    expect(() => releaseVersion('other/db.js')).toThrow();
    const { [db]: omitted, ...partial } = current;
    const invalid = ['0', '04433236', '4433236.5', '9007199254740992', '4433235'];
    for (const versions of [partial, { ...current, extra: '1' }, ...invalid.map(v => ({ ...current, [db]: v }))]) {
        expect(() => releaseVersion('js/admin.js', versions)).toThrow();
    }
    const mock = vi.fn();
    const mocks = new Map([[`../../${id}`, mock]]);
    function importer(key) {
        if (!mocks.has(key)) throw Error('unregistered mock');
        return mocks.get(key)();
    }
    expect(() => importer(browserSpecifier(db, '../../', next))).toThrow('unregistered mock');
    expect(mock).not.toHaveBeenCalled();
    importer(browserSpecifier(db, '../../'));
    expect(mock).toHaveBeenCalledOnce();
});

it('requires real edges, full paths, bindings, targets and entire queries on every occurrence', () => {
    const page = 'page.html', nested = 'js/sub/file.js';
    const required = [[page, './js/db.js', 'load'], [page, 'js/db.js', '', 'src'],
        [page, './js/db.js', '', 'preload'], [nested, '../db.js', '', 'dynamic']];
    const declaration = `import { load } from './${id}';`;
    const html = `<script type="module">${declaration}</script><script type="module" src="${id}"></script><link rel="modulepreload" href="./${id}">`;
    const source = `import('../db.js?v=${current[db]}')`;
    const good = { [db]: '', [page]: html, [nested]: source };
    const check = (changes, versions) => checkRelease({ ...good, ...changes }, required, versions);
    check();
    for (const bad of ['', `/*${declaration}*/`, declaration.replace('load', 'other'), `import('./${id}')`,
        declaration.replace('./js', './wrong')]) {
        expect(() => check({ [page]: html.replace(declaration, bad) })).toThrow(/page.html.*db.js/);
    }
    const redirect = declaration.replace('./js/db.js', './wrong/redirect.js');
    expect(() => check({ [page]: html + `<script type="module">${redirect}</script>` })).toThrow(/page.html.*wrong\/redirect/);
    for (const bad of ['js/db.js', id + '0', id + '-old', id + '&x', id + '#x', 'wrong/db.js']) {
        expect(() => check({ [page]: html + `<script type="module" src="${bad}"></script>` })).toThrow(/page.html.*db.js/);
    }
    expect(() => check({ [page]: html.split('<link')[0] })).toThrow(/preload/);
    expect(() => check({ [nested]: source.replace(current[db], '1') })).toThrow(/file.js.*db.js.*1/);
    expect(() => check({ [nested]: 'import(' })).toThrow(/file.js/);
    expect(() => checkRelease({ [page]: html, [nested]: source }, required)).toThrow(/page.html.*missing.*db.js/);
    expect(() => check({ 'other.html': html.replace(id, id + '1') })).toThrow(/other.html.*static.*db.js/);
    check({ 'other.html': html.replaceAll(id, 'other/db.js?v=1') });
    expect(() => check({ [nested]: '' })).toThrow(/file.js.*dynamic.*missing/);
    expect(() => check({}, next)).toThrow(/page.html.*db.js/);
    const bump = version => ({ [page]: html.replaceAll(id, `${db}?v=${version}`), [nested]: source.replace(current[db], version) });
    expect(() => check(bump('1'), { ...current, [db]: '1' })).toThrow();
    // Match every fixture reference to the candidate expectation so only the floor can reject it.
    const beforeAdoption = '4433237';
    expect(() => check(bump(beforeAdoption), { ...current, [db]: beforeAdoption }))
        .toThrow('js/db.js: expected release >= 4433238, got 4433237');
    check(bump(next[db]), next);
    expect(browserSpecifier('js/admin.js', '', next)).toBe(browserSpecifier('js/admin.js'));
});

it('checks the tracked browser snapshot and all release entry points', () => {
    checkRelease(readSnapshot());
}, 30000);

it('requires both templates and every mirror even during a coordinated update', () => {
    const admin = entries.find(([path]) => path === 'admin.html');
    const files = readSnapshot([...new Set(chrome.map(([path]) => path)), 'admin.html']);
    const mirror = 'workflow-family-sharing.html', utils = 'js/utils.js';
    const snapshot = { ...Object.fromEntries(Object.keys(current).map(path => [path, ''])), ...files };
    const check = (changes, versions) => checkRelease({ ...snapshot, ...changes }, [...chrome, admin], versions);
    for (const pattern of [/import .*auth\.js.*/, /import .*utils\.js.*/, /\$\{standardChromeScript\(\)\}/, /\$\{standardChromeScript\(\)\}(?=\s*<script>\s*const manifest)/]) {
        expect(() => check({ [generator]: files[generator].replace(pattern, '') })).toThrow(/build-help/);
    }
    const commented = files[generator].replace('${standardChromeScript()}', '<!-- ${standardChromeScript()} -->');
    expect(() => check({ [generator]: commented })).toThrow(/build-help.*renderArticle/);
    const { 'js/admin.js': leaf, ...withoutEntry } = snapshot;
    expect(() => checkRelease(withoutEntry, [admin])).toThrow(/admin.html.*missing src.*js\/admin/);
    expect(() => check({ 'admin.html': '' })).toThrow(/admin.html.*src/);
    expect(() => check({ 'admin.html': files['admin.html'].replace('src="js/', 'src="./js/') })).toThrow(/admin.html.*src/);
    expect(() => check({ [mirror]: files[mirror].replace('renderHeader, renderFooter', 'renderHeader') })).toThrow(/family-sharing.*utils/);
    const { [mirror]: removed, ...withoutMirror } = snapshot;
    expect(() => checkRelease(withoutMirror, chrome)).toThrow(/family-sharing.*missing/);
    expect(() => check({ [mirror]: files[mirror].replace(/import .*auth\.js.*/, '') })).toThrow(/family-sharing.*auth/);
    const versions = { ...current, [utils]: String(Number(current[utils]) + 1) };
    const updated = Object.fromEntries(Object.entries(files).map(([path, text]) =>
        [path, text.replaceAll(browserSpecifier(utils), browserSpecifier(utils, '', versions))]));
    expect(() => check({ ...updated, [mirror]: files[mirror] }, versions)).toThrow(/family-sharing.*utils/);
    expect(() => readSnapshot([mirror], () => { throw Error('unreadable'); })).toThrow(/family-sharing/);
    check(updated, versions);
    check({ [mirror]: readSnapshot([mirror])[mirror] });
}, 30000);
