import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { JSDOM } from 'jsdom';
import { parseAst } from 'vitest/node';
import { resolveVersionedModulePath } from '../../scripts/cache-bust-graph.mjs';
import { current, releaseVersion } from './browser-release.js';

// [consumer, exact path form, required bindings, kind (default static)]
export const entries = [
    ...'admin badge-controller live-game live-game-overlay live-tracker team-media track-basketball'.split(' ')
        .map(name => [`${name}.html`, `js/${name}.js`, '', 'src']),
    ['certificates.html', './js/certificates/studio.js', '', 'src'],
    ['team-fees.html', './js/team-fees-admin.js', '', 'src'],
    ['tracking-items.html', './js/tracking-items-admin.js', '', 'src']
];
export const generator = 'scripts/build-help-workflow-html-loop.mjs';
const workflows = `admin-ops awards-certificates choose-home-dashboard communication family-sharing fees-payments
    game-day getting-started join-team live-tracker live-watch-replay postgame registration roster schedule
    team-media team-setup track-game`.split(/\s+/);
const chromeImports = path =>
    [[path, './js/auth.js', 'checkAuth'], [path, './js/utils.js', 'renderHeader renderFooter']];
export const chrome = [generator, 'help.html', ...workflows.map(name => `workflow-${name}.html`)].flatMap(chromeImports);

export const database = [
    ...Object.entries({ 'accept-invite': 'validateAccessCode', calendar: 'getGames', 'edit-schedule': 'getTeam',
        'game-day': 'getRsvpBreakdownByPlayer', login: 'getUserProfile', 'parent-dashboard': 'getRsvpSummaries',
        team: '*teamDatabase', 'team-chat': 'getTeam', profile: 'getUserProfile' }).map(([page, binding]) => [page + '.html', './js/db.js', binding]),
    ['js/auth.js', './db.js', 'validateAccessCode'], ['js/team-media.js', './db.js', 'getTeamMediaFolders'],
    ['js/db.js', './rsvp-summary.js', 'computeEffectiveRsvpSummary'],
    ['js/db.js', './game-day-rsvp-breakdown.js', 'buildGameDayRsvpBreakdown'],
    ['js/game-day-rsvp-breakdown.js', './rsvp-summary.js', 'selectLatestRsvpByPlayer']
];
export const auth = [
    ...'accept-invite dashboard edit-team login profile parent-dashboard'.split(' ').map(page => [page + '.html', './js/auth.js', 'checkAuth']),
    ...['admin', 'live-game', 'live-tracker', 'team-media'].map(name => [`js/${name}.js`, './auth.js', 'checkAuth']),
    ['js/utils.js', './auth.js', 'logout', 'dynamic']
];
export const shared = [
    ['js/utils.js', './global-search.js', 'setupHeaderSearch', 'dynamic'],
    ['js/db.js', './utils.js', 'resolveZip'], ['js/live-game.js', './live-game-state.js', 'resolveLiveStatColumns'],
    ['team.html', './js/team-staff-permissions.js', 'renderTeamStaffPermissionsSection'],
    ['drills.html', './js/team-admin-banner.js', 'renderTeamAdminBanner'],
    ['game-day.html', './js/team-admin-banner.js', 'renderTeamAdminBanner'],
    ['js/certificates/studio.js', '../team-admin-banner.js', 'renderTeamAdminBanner getTeamAccessInfo']
];
export const calendar = [
    ...['edit-schedule', 'parent-dashboard'].map(page => [page + '.html', './js/utils.js', 'getCalendarEventTrackingId isTrackedCalendarEvent']),
    ...['team', 'game-plan', 'calendar'].map(page => [page + '.html', './js/utils.js', 'isTrackedCalendarEvent']),
    ['family.html', './js/utils.js', 'expandRecurrence']
];
const search = [
    ['js/global-search.js', './db.js', 'discoverPublicTeams'], ['js/global-search.js', './utils.js', 'escapeHtml'],
    ['js/global-search.js', './firebase.js', 'db collection getDocs getDoc doc query where orderBy limit'],
    ['js/global-search.js', './global-search-visibility.js', 'canUserDiscoverPlayerInSearch filterSearchableTeams'],
    ['js/global-search.js', './team-visibility.js', 'isTeamActive'],
    ['js/db.js', './firebase.js', 'db auth storage collection getDocs getDoc doc addDoc updateDoc deleteDoc setDoc query where orderBy ' +
        'Timestamp increment arrayUnion arrayRemove deleteField limit startAfter getCountFromServer onSnapshot serverTimestamp ' +
        'collectionGroup documentId writeBatch runTransaction functions httpsCallable ref uploadBytes getDownloadURL deleteObject'],
    ['js/db.js', './firebase-images.js', 'imageStorage ensureImageAuth requireImageAuth'],
    ['js/db.js', './team-visibility.js', 'isTeamActive filterTeamsByActive shouldIncludeTeamInLiveOrUpcoming shouldIncludeTeamInReplay'],
    ...['game', 'player', 'team'].flatMap(page =>
        ['preload', 'src'].map(kind => [page + '.html', './js/firebase.js', '', kind]))
];

export function readSnapshot(paths, read = readFileSync) {
    paths ??= [...execFileSync('git', ['ls-files', '*.html', 'js/*.js', 'js/**/*.js'], { encoding: 'utf8' })
        .trim().split('\n').filter(path => !path.endsWith('.test.js')), generator];
    return Object.fromEntries(paths.map(path => {
        try { return [path, read(path, 'utf8')]; }
        catch (error) { throw Error(`${path}: read failed: ${error.message}`); }
    }));
}

function generatorHtml(source) {
    const functions = parseAst(source).body.filter(node => node.type === 'FunctionDeclaration');
    const template = name => functions.find(node => node.id.name === name)?.body.body.find(node => node.type === 'ReturnStatement')?.argument;
    for (const name of ['renderArticle', 'renderIndex']) {
        const output = template(name);
        const html = output?.quasis?.map(({ value }, i) => {
            const call = output.expressions[i];
            return value.cooked + (call?.type === 'CallExpression' && call.callee.name === 'standardChromeScript' ? '<script data-chrome></script>' : '');
        }).join('');
        if (!html || !JSDOM.fragment(html).querySelector('script[data-chrome]')) throw Error(`missing ${name} render site`);
    }
    const script = template('standardChromeScript');
    if (script?.quasis?.length !== 1) throw Error('missing standardChromeScript template');
    return script.quasis[0].value.cooked;
}

function resolve(consumer, path, kind) {
    const url = kind === 'src' || kind === 'preload';
    if (path.startsWith('/') && !path.startsWith('//')) return resolveVersionedModulePath('index.html', '.' + path);
    return resolveVersionedModulePath(consumer === generator ? 'help.html' : consumer, url && !path.startsWith('.') ? './' + path : path);
}

function scan(consumer, source) {
    const edges = [];
    function add(kind, raw, bindings = []) {
        const path = raw.split(/[?#]/)[0];
        edges.push({ kind, raw, path, bindings, target: resolve(consumer, path, kind) });
    }
    function walk(node, parent, grand) {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'ImportDeclaration') {
            add('static', node.source.value, node.specifiers.map(s => s.imported?.name === s.local.name ? s.local.name :
                s.type === 'ImportNamespaceSpecifier' ? '*' + s.local.name : `${s.imported?.name} as ${s.local.name}`));
        }
        if (node.type === 'ImportExpression') {
            const raw = node.source.quasis?.length === 1 ? node.source.quasis[0].value.cooked : node.source.value;
            const pattern = parent.type === 'AwaitExpression' ? grand.id : parent.property?.name === 'then' && grand.arguments?.[0]?.params?.[0];
            if (typeof raw === 'string') add('dynamic', raw, pattern?.properties
                ?.filter(p => p.key && p.key.name === p.value?.name).map(p => p.key.name));
        }
        for (const child of Object.values(node)) walk(child, node, parent);
    }
    if (consumer.endsWith('.js')) walk(parseAst(source));
    else {
        const fragment = JSDOM.fragment(consumer === generator ? generatorHtml(source) : source);
        for (const script of fragment.querySelectorAll('script[type="module" i]')) {
            if (script.hasAttribute('src')) add('src', script.getAttribute('src'));
            else walk(parseAst(script.textContent));
        }
        for (const link of fragment.querySelectorAll('link[rel~="modulepreload" i][href]')) add('preload', link.getAttribute('href'));
    }
    return edges;
}

const all = [...entries, ...chrome, ...database, ...auth, ...shared, ...calendar, ...search];
export function checkRelease(sources, required = all, versions = current, consumers = Object.keys(sources)) {
    // Keep the independent inventory and also cover new tracked workflows.
    if (required === all) {
        const extra = consumers.filter(path => /^workflow-.*\.html$/.test(path) && !chrome.some(([file]) => file === path));
        required = [...all, ...extra.flatMap(chromeImports)];
    }
    const graph = new Map(consumers.map(path => {
        const kind = path === generator ? 'template' : path.endsWith('.html') ? 'page module' : 'JS module';
        try { return [path, scan(path, sources[path])]; }
        catch (error) { throw Error(`${path}: ${kind} parse failed: ${error.message}`); }
    }));
    for (const [consumer, path, names, kind = 'static'] of required) {
        const target = resolve(consumer, path, kind);
        const expected = `${path}?v=${releaseVersion(target, versions)}`;
        const bindings = names.split(' ').filter(Boolean);
        const edges = graph.get(consumer) ?? [];
        const matches = edges.filter(edge => (edge.kind === kind && posix.basename(edge.path) === posix.basename(path))
            || bindings.some(binding => edge.bindings.includes(binding)));
        const mirror = consumer === generator || /^(help|workflow-.*)\.html$/.test(consumer);
        const bad = matches.find(edge => edge.kind !== kind || edge.raw !== expected ||
            !bindings.every(binding => edge.bindings.includes(binding)) || (mirror && edge.bindings.length !== bindings.length));
        if (!matches.length || bad) {
            const observed = bad ? JSON.stringify(bad) : 'missing; saw ' + edges.map(e => e.kind + ' ' + e.raw).join(', ');
            throw Error(`${consumer}: expected ${kind} ${expected} ${names}, got ${observed}`);
        }
        if (typeof sources[target] !== 'string') throw Error(`${consumer}: missing ${kind} target ${expected}`);
    }
    for (const [consumer, edges] of graph) for (const { raw, target, path, kind } of edges) {
        if (!Object.hasOwn(current, target)) continue;
        const expected = `${path}?v=${releaseVersion(target, versions)}`;
        if (raw !== expected) throw Error(`${consumer}: expected ${kind} ${expected}, got ${raw}`);
        if (typeof sources[target] !== 'string') throw Error(`${consumer}: missing ${kind} target ${expected}`);
    }
}

export function checkFiles(required) {
    const consumers = [...new Set(required.map(([path]) => path))];
    checkRelease(readSnapshot([...new Set([...consumers, ...Object.keys(current)])]), required, current, consumers);
}
