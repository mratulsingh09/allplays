import { publicReportTerminalStatus } from '../../js/final-game-lock.js';
// Regression fixtures promoted from the read-only investigation; original red artifact is preserved in its checkout.
// No Firebase, network, credentials, or production writes. Includes badge master integration.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { createOverlayState, reconcileOverlayLiveEvents, replaceOverlayChat,
    formatOverlayChatMessageHtml } from '../../js/live-game-overlay-model.js';
import { createOverlayEventHistory, createOverlayFeedController } from '../../js/live-game-overlay-feed.js';
import * as stateTools from '../../js/live-game-state.js';
import { filterPlayingTimeStatEntries, isPlayingTimeExcluded } from '../../js/playing-time-visibility.js';

const oldSource = readFileSync(new URL('../../js/live-game.js', import.meta.url), 'utf8');
const overlaySource = readFileSync(new URL('../../js/live-game-overlay.js', import.meta.url), 'utf8');

// Extract actual page functions, replacing only their DOM/announcement dependencies.
// Function boundaries are top-level declarations, not a reimplementation of their logic.
function pageFunction(source, name) {
    const sentinel = `function ${name}(`;
    const start = source.indexOf(sentinel);
    if (start < 0 || source.indexOf(sentinel, start + 1) !== -1 ||
        (start > 0 && source[start - 1] !== '\n')) {
        throw new Error(`Missing, duplicate, or non-top-level function ${name}`);
    }
    const end = source.indexOf('\n}', start);
    if (end < start || !/^\r?\n/.test(source.slice(end + 2))) {
        throw new Error(`Missing top-level end for ${name}`);
    }
    const extracted = source.slice(start, end + 2);
    // Fail closed if formatting drift makes the sentinel terminate inside a body.
    const compiled = new Function(`${extracted}\nreturn ${name};`)();
    if (typeof compiled !== 'function' || compiled.name !== name) {
        throw new Error(`Invalid extracted function ${name}`);
    }
    return extracted;
}

function oldViewer() {
    const state = createOverlayState({ game: { liveStatus: 'live' } });
    const noop = () => {};
    const dependencies = {
        state, ...stateTools, ACTIVE_LIVE_EVENTS_LIMIT: 20, els: {},
        getTimestampMs: value => value || 0,
        renderScoreboard: noop, renderStats: noop, renderLineup: noop,
        renderPlayByPlay: noop, announcePlayEvent: noop, showScoreCelebration: noop,
        updateMomentum: noop, showEventCelebration: noop, rerenderPlayFeed: noop, syncViewerClock: noop
    };
    const deliver = new Function(...Object.keys(dependencies), `
        ${pageFunction(oldSource, 'processNewEvents')}
        ${pageFunction(oldSource, 'retainActiveLiveEventWindow')}
        return events => { processNewEvents(events); retainActiveLiveEventWindow(); };
    `)(...Object.values(dependencies));
    return { state, deliver };
}

function overlayViewer() {
    const state = createOverlayState({ game: { liveStatus: 'live' } });
    const history = createOverlayEventHistory();
    return { state, deliver: events => reconcileOverlayLiveEvents(state, history.window(events), stateTools) };
}

const event = n => ({ id: `play-${n}`, type: 'stat', playerId: 'fixture-player',
    statKey: 'pts', value: 1, homeScore: n, awayScore: 0,
    createdAt: 1000 + n, description: `Fixture play ${n}` });
const firstWindow = Array.from({ length: 20 }, (_, i) => event(i + 1));
const nextWindow = [...firstWindow.slice(1), event(21)];

describe.each([['old viewer', oldViewer], ['overlay', overlayViewer]])('%s realtime parity', (_, factory) => {
    it('updates latest play and score independently when the limited window advances', () => {
        const viewer = factory();
        viewer.deliver(firstWindow);
        viewer.deliver(nextWindow);
        const ids = viewer.state.events.map(row => row.id);
        const chronological = nextWindow.map(row => row.id);
        expect(ids).toEqual(factory === overlayViewer ? [...firstWindow, event(21)].reverse().map(row => row.id) : chronological);
        if (factory === overlayViewer) expect(viewer.state.latestEvent.id).toBe('play-21');
        else expect(ids.at(-1)).toBe('play-21');
        expect(viewer.state.homeScore).toBe(21);
        expect(viewer.state.awayScore).toBe(0);
    });

    it('preserves accumulated player totals when an event leaves the query window, not the game', () => {
        const viewer = factory();
        viewer.deliver(firstWindow);
        expect(viewer.state.stats['fixture-player'].pts).toBe(20);
        // Synthetic newest-20 snapshot: play-1 still exists, merely outside the query.
        viewer.deliver(nextWindow);
        expect(viewer.state.stats['fixture-player'].pts).toBe(21);
    });

    it('does not double-count an identical delivery', () => {
        const viewer = factory();
        viewer.deliver(firstWindow);
        viewer.deliver(firstWindow);
        expect(viewer.state.stats['fixture-player'].pts).toBe(20);
    });

    it('keeps a basketball basket after 20 clock events evict every stat from the query window', () => {
        const viewer = factory();
        const basket = { ...event(1), value: 2, homeScore: 2 };
        const clocks = Array.from({ length: 20 }, (_, index) => ({
            id: `clock-${index}`, type: 'clock_sync', createdAt: 1002 + index,
            homeScore: 2, awayScore: 0, gameClockMs: (index + 1) * 1000
        }));
        viewer.deliver([basket]);
        for (let count = 1; count <= clocks.length; count += 1) {
            viewer.deliver([basket, ...clocks.slice(0, count)].slice(-20));
            expect(viewer.state.homeScore).toBe(2);
            expect(viewer.state.stats['fixture-player'].pts).toBe(2);
        }
        viewer.deliver(clocks);
        expect(viewer.state.stats['fixture-player'].pts).toBe(2);
        // An explicit new epoch must still clear the retained basket.
        viewer.deliver([{ id: 'basket-reset', type: 'reset', createdAt: 2000,
            homeScore: 0, awayScore: 0 }]);
        expect(viewer.state.homeScore).toBe(0);
        expect(viewer.state.stats['fixture-player']?.pts || 0).toBe(0);
    });

    it('honors an explicit reset epoch instead of retaining every prior event', () => {
        const viewer = factory();
        viewer.deliver(firstWindow);
        viewer.deliver([{ id: 'reset-1', type: 'reset', createdAt: 2000,
            homeScore: 0, awayScore: 0 }, { ...event(22), createdAt: 2001, homeScore: 1 }]);
        expect(viewer.state.stats['fixture-player'].pts).toBe(1);
        expect(viewer.state.homeScore).toBe(1);
        expect(viewer.state.events.some(row => row.id === 'play-1')).toBe(false);
    });

    it('documents the shared history gap: joining with 20 records cannot expose record 1 of 21', () => {
        const viewer = factory();
        viewer.deliver(nextWindow);
        expect(viewer.state.events).toHaveLength(20);
        expect(viewer.state.events.some(row => row.id === 'play-1')).toBe(false);
        // Initial join totals cannot be inferred from unseen history, even in the old viewer.
        expect(viewer.state.stats['fixture-player'].pts).toBe(20);
    });
});

function chatSession(surface) {
    const dom = new JSDOM('<ul id="chat"></ul>');
    const document = dom.window.document;
    const container = document.querySelector('#chat');
    const state = createOverlayState({});
    const dependencies = {
        document, state, uiState: { game: state },
        elements: { chatList: container }, els: { chatMessages: container },
        createTextElement: (tag, className, text) => {
            const element = document.createElement(tag);
            element.className = className;
            element.textContent = text;
            return element;
        },
        createSafeImageElement: () => null, resolveSafeProfilePhotoUrl: () => null,
        formatOverlayChatMessageHtml,
        // Plain fixture messages only; formatting parity is covered by the existing suites.
        formatChatMessage: text => text,
        updateChatUnread: () => {}, updateChatBadge: () => {}
    };
    const render = new Function(...Object.keys(dependencies), `
        ${pageFunction(surface === 'overlay' ? overlaySource : oldSource, 'renderChat')}
        return renderChat;
    `)(...Object.values(dependencies));
    return {
        state, container,
        update(rows) {
            if (surface === 'overlay') replaceOverlayChat(state, rows);
            else state.chatMessages = rows;
            render();
            return {
                text: container.textContent,
                ownCount: [...container.querySelectorAll('p')]
                    .filter(row => row.textContent === 'OWN-FIXTURE').length
            };
        },
        close: () => dom.window.close()
    };
}

function chatDom(surface, rows) {
    const session = chatSession(surface);
    try { return session.update(rows); } finally { session.close(); }
}

describe.each(['old viewer', 'overlay'])('%s chat DOM', surface => {
    const older = Array.from({ length: 24 }, (_, i) => ({
        id: `older-${i}`, text: `older ${i}`, createdAt: 1000 + i
    })).reverse();
    it('keeps a pending own message visible with 24 existing messages', () => {
        expect(chatDom(surface, [{ id: 'own', text: 'OWN-FIXTURE', createdAt: null }, ...older]).ownCount).toBe(1);
    });
    it('reconciles pending to acknowledged on the same state and DOM without duplicate echo', () => {
        const session = chatSession(surface);
        const initialState = session.state;
        const initialContainer = session.container;
        try {
            session.update([{ id: 'own', text: 'OWN-FIXTURE', createdAt: null }, ...older]);
            const acknowledged = [{ id: 'own', text: 'OWN-FIXTURE', createdAt: 2000 }, ...older];
            expect(session.update(acknowledged).ownCount).toBe(1);
            expect(session.update(acknowledged).ownCount).toBe(1);
            expect(session.state).toBe(initialState);
            expect(session.container).toBe(initialContainer);
            expect(session.state.chatMessages.filter(row => row.id === 'own')).toHaveLength(1);
        } finally { session.close(); }
    });
});

describe('overlay identity protection and state initialization', () => {
    it('does not grant official AI identity from an arbitrary message ai flag', () => {
        const rendered = chatDom('overlay', [{ id: 'untrusted', senderName: 'Fixture Fan',
            text: 'fixture message', ai: true, createdAt: 2000 }]);
        expect(rendered.text).toContain('Fixture Fan');
        expect(rendered.text).not.toContain('ALL PLAYS');
    });

    it('initializes a separate viewer state without inherited data (not route-switch coverage)', () => {
        const previous = overlayViewer();
        previous.deliver(firstWindow);
        const next = overlayViewer();
        expect(next.state.events).toEqual([]);
        expect(next.state.stats).toEqual({});
        expect(next.state.homeScore).toBe(0);
    });

    // Snapshot absence is ambiguous: rows alone cannot distinguish query-limit
    // eviction from deletion. This is an acceptance constraint, not a behavioral
    // test. SDK/rules emulator and real boot/transport coverage remain unexecuted.

});

function leaderDom(state) {
    const dom = new JSDOM('<ul id="leaders"></ul>');
    const document = dom.window.document;
    const container = document.querySelector('#leaders');
    const dependencies = {
        document, uiState: { game: state }, elements: { leaderList: container },
        filterPlayingTimeStatEntries,
        isPlayingTimeExcluded,
        setLinkedText: (container, text) => { container.textContent = text; },
        trackedPlayerHref: () => null,
        createTextElement: (tag, className, text) => {
            const element = document.createElement(tag);
            element.className = className;
            element.textContent = text;
            return element;
        }
    };
    new Function(...Object.keys(dependencies), `
        ${['shouldExcludePlayingTime', 'getStatSummary', 'renderPlayerRow', 'renderLineupList', 'renderLeaders']
            .map(name => pageFunction(overlaySource, name)).join('\n')}
        renderLeaders();
    `)(...Object.values(dependencies));
    const rows = [...container.children].map(row => row.textContent);
    dom.window.close();
    return rows;
}

describe.each([['old viewer', oldViewer], ['overlay', overlayViewer]])('%s totals in real overlay leaderboard DOM', (_, factory) => {
    it('keeps the true leader after their plays leave both 20- and 60-event windows', () => {
        const viewer = factory();
        viewer.state.players = [
            { id: 'early', name: 'Early Leader', number: '1' },
            { id: 'recent', name: 'Recent Player', number: '2' }
        ];
        const all = Array.from({ length: 81 }, (_, index) => ({
            ...event(index + 1), playerId: index < 10 ? 'early' : 'recent',
            value: index < 10 ? 10 : 1,
            homeScore: index < 10 ? (index + 1) * 10 : 100 + index - 9
        }));
        // Every event was observed during this uninterrupted session.
        for (let count = 1; count <= all.length; count += 1) {
            viewer.deliver(all.slice(Math.max(0, count - 20), count));
        }
        expect(viewer.state.homeScore).toBe(171);
        expect(viewer.state.events.some(row => row.id === 'play-81')).toBe(true);
        const rows = leaderDom(viewer.state);
        expect(rows[0]).toContain('Early Leader');
        expect(rows[0]).toContain('100 PTS');
        expect(rows[1]).toContain('71 PTS');
    });
});

describe('overlay terminal listener/auth recovery contract (mock transport, not incident reproduction)', () => {
    it('reattaches failed feeds after an authenticated principal change', () => {
        const callbacks = {};
        const counts = { events: 0, chat: 0 };
        const active = { events: false, chat: false };
        let onAuth;
        const database = Object.fromEntries(['events', 'chat'].map(kind => [
            kind === 'events' ? 'subscribeLiveEvents' : 'subscribeLiveChat',
            (...args) => {
                counts[kind] += 1;
                active[kind] = true;
                callbacks[kind] = { error: args.at(-1), next: args.at(-2) };
                return () => { active[kind] = false; };
            }
        ]));
        const controller = createOverlayFeedController({
            subscribeEvents: (next, error) => database.subscribeLiveEvents('fixture-team', 'fixture-game', next, error),
            subscribeChat: (next, error) => database.subscribeLiveChat('fixture-team', 'fixture-game', {}, next, error),
            loadHistory: async () => [], onEvents: () => {}, onChat: () => {},
            onError: () => {}, onReady: () => {}, onInvalidate: () => {},
            schedule: () => 0, unschedule: () => {}
        });
        onAuth = uid => controller.authChanged(uid.uid);
        onAuth({ uid: 'fixture-before' });
        expect(counts).toEqual({ events: 1, chat: 1 });
        onAuth({ uid: 'fixture-before' });
        expect(counts).toEqual({ events: 1, chat: 1 });
        // Deliberately model terminal errors; this does not assert why Firebase
        // rejected any actual game, nor that ordinary transient reconnect needs this.
        for (const kind of ['events', 'chat']) {
            active[kind] = false;
            callbacks[kind].error(Object.assign(new Error('fixture denial'), { code: 'permission-denied' }));
        }
        onAuth({ uid: 'fixture-after' });
        expect(active).toEqual({ events: true, chat: true });
        expect(counts).toEqual({ events: 2, chat: 2 });
        controller.stop();
    });
});

it('preserves badge away-game orientation and clock anchors through retained history and deletion refresh', () => {
    const epoch = 1800000000000;
    const state = createOverlayState({ team: { name: 'Managed', photoUrl: 'managed.png' }, game: {
        isHome: false, scoreOrientation: 'venue', opponent: 'Opponent', opponentTeamPhoto: 'opponent.png',
        liveStatus: 'live', homeScore: 3, awayScore: 7, liveClockMs: 0,
        liveClockRunning: true, liveClockUpdatedAt: epoch
    } });
    const history = createOverlayEventHistory();
    const start = { id: 'badge-start', type: 'clock_start', source: 'badge-score-controller',
        homeScore: 3, awayScore: 7, gameClockMs: 0, createdAt: epoch };
    const early = { id: 'early-stat', type: 'stat', playerId: 'leader', statKey: 'pts', value: 10,
        scoreOrientation: 'venue', homeScore: 3, awayScore: 7, createdAt: epoch + 1 };
    const notes = Array.from({ length: 21 }, (_, i) => ({ id: `note-${i}`, type: 'note', createdAt: epoch + i + 2 }));
    const rows = [start, early, ...notes];
    for (let n = 1; n <= rows.length; n++) {
        reconcileOverlayLiveEvents(state, history.window(rows.slice(Math.max(0, n - 20), n)), stateTools);
    }
    expect([state.homeName, state.awayName]).toEqual(['Opponent', 'Managed']);
    expect([state.homePhoto, state.awayPhoto]).toEqual(['opponent.png', 'managed.png']);
    expect([state.homeScore, state.awayScore]).toEqual([3, 7]);
    expect(state.clockSnapshotAt).toBe(epoch);
    expect(state.clockRunning).toBe(true);
    expect(state.stats.leader.pts).toBe(10);
    const pause = { id: 'badge-pause', type: 'clock_pause', source: 'badge-score-controller',
        homeScore: 4, awayScore: 9, gameClockMs: 600000, createdAt: epoch + 600000 };
    reconcileOverlayLiveEvents(state, history.window([...notes.slice(-19), pause]), stateTools);
    expect([state.homeScore, state.awayScore]).toEqual([4, 9]);
    expect(state.gameClockMs).toBe(600000);
    expect(state.clockSnapshotAt).toBe(epoch + 600000);
    expect(state.clockRunning).toBe(false);
    reconcileOverlayLiveEvents(state, history.replace([start, ...notes, pause], history.revision), stateTools);
    expect(state.stats.leader?.pts || 0).toBe(0);
    expect([state.homeScore, state.awayScore, state.gameClockMs, state.clockRunning]).toEqual([4, 9, 600000, false]);
});

const managedTeam = { name: 'QA Managed', photoUrl: 'https://allplays.ai/test-assets/managed.png' };
const legacyGame = {
    status: 'completed', liveStatus: 'live', sport: 'Baseball', isHome: false,
    awayTeamName: managedTeam.name, teamName: managedTeam.name, teamPhotoUrl: managedTeam.photoUrl,
    opponent: 'QA Opponent', opponentTeamPhoto: 'https://allplays.ai/test-assets/opponent.png',
    scoreOrientation: 'team-opponent', homeScore: 3, awayScore: 1, liveBaseballState: {}
};
const baseballPlay = {
    id: 'baseball-play', type: 'baseball', baseballAction: 'single', scoreOrientation: 'team-opponent',
    description: 'Fixture single', homeScore: 2, awayScore: 0, createdAt: 1000, gameClockMs: 2000
};

async function finalOverlay(initial, { initialHistory = [], params = {} } = {}) {
    const dom = new JSDOM(readFileSync(new URL('../../live-game-overlay.html', import.meta.url), 'utf8'),
        { url: 'https://fixture.test/live-game-overlay.html', pretendToBeVisual: true });
    const { window } = dom;
    window.matchMedia = () => ({ matches: false });
    window.HTMLMediaElement.prototype.pause = window.HTMLMediaElement.prototype.load = () => {};
    const callbacks = {};
    let history = initialHistory;
    const db = {
        getGame: async () => initial,
        getGameDayTeamContext: async () => managedTeam,
        getPlayers: async () => [],
        getGameEvents: async () => [],
        getLiveEvents: async () => history,
        getLiveChatHistory: async () => [],
        subscribeGame: (_team, _game, next, error, options) => {
            Object.assign(callbacks, { game: next, error, options });
            return () => {};
        },
        subscribeLiveEvents: (_team, _game, next) => { callbacks.events = next; return () => {}; },
        subscribeAggregatedStats: () => () => {},
        subscribeLiveChat: () => () => {},
        subscribeReactions: () => () => {}
    };
    const modules = {
        'db.js': db,
        'utils.js': { shareOrCopy: () => {} },
        'auth.js': { checkAuth: (next) => next(initial?.isPublicProjection ? null : { uid: 'fixture-coach' }) },
        'game-replay-playback.js': { observeReplayPlaybackAuth: async () => () => {} },
        'live-game-overlay-history.js': {
            getOverlayLiveEventHistory: async () => history,
            readOverlayLiveEvents: async ids => ids.map(id => ({ id, row: history.find(row => row.id === id) || null }))
        }
    };
    const load = async path => modules[path.slice(2).split('?')[0]] ??
        import(new URL('../../js/' + path.slice(2).split('?')[0], import.meta.url).href);
    const imports = [];
    const { setLinkedText } = await load("./live-game-overlay-links.js");
    modules["live-game-overlay-links.js"] = { ...await load("./live-game-overlay-links.js"),
        setLinkedText: (...args) => setLinkedText(...args, window.document) };
    const source = overlaySource.replace(/^import\s+(\{[^}]+\})\s+from '([^']+)';/gm, (_, names, path) => {
        imports.push(load(path));
        return `const ${names} = imports[${imports.length - 1}];`;
    }).replace(/\bimport\(/g, 'load(').split('\ninit().catch(')[0];
    const run = new Function('window', 'document', 'imports', 'load', `
        ${source}
        return {
            startRealMode, renderScoreboard, buildAiPrompt, uiState,
            seek: (ms, tools) => resetReplayToElapsed(ms, tools)
        };
    `)(window, window.document, await Promise.all(imports), load);
    await run.startRealMode({ teamId: 'fixture-team', gameId: 'fixture-game', ...params });
    await new Promise(setImmediate);
    const text = id => window.document.getElementById(id).textContent;
    return {
        ...run, ...callbacks, text, node: id => window.document.getElementById(id),
        scores: () => [text('home-score'), text('away-score')],
        names: () => [text('home-team-name'), text('away-team-name')],
        async history(rows) {
            history = rows;
            await run.uiState.liveFeeds.refresh();
        },
        close() {
            run.uiState.unsubscribers.forEach(fn => fn());
            window.close();
        }
    };
}

function publicLegacyGame(overrides = {}) {
    const dbSource = readFileSync(new URL('../../js/db.js', import.meta.url), 'utf8');
    const map = new Function('mapExactPublicDiamondEnvelope', 'publicReportTerminalStatus', `
        ${pageFunction(dbSource, 'mapPublicGameProjection')}
        return mapPublicGameProjection;
    `)(() => null, publicReportTerminalStatus);
    return map({
        id: 'fixture-game', status: 'completed', sourceStatus: 'completed', liveStatus: 'live',
        isHome: false, teamScore: 3, opponentScore: 1, sport: 'Baseball',
        teamName: managedTeam.name, teamPhotoUrl: managedTeam.photoUrl,
        opponent: legacyGame.opponent, opponentTeamPhoto: legacyGame.opponentTeamPhoto,
        ...overrides
    }, 'fixture-team');
}

describe.each([false, true])('committed overlay final (public projection: %s)', projected => {
    it.each([false, true])('keeps the displayed final across callback order and a late play (fresh: %s)', async fresh => {
        const game = projected ? publicLegacyGame() : legacyGame;
        const final = projected ? ['1', '3'] : ['3', '1'];
        const historical = projected ? ['0', '2'] : ['2', '0'];
        const overlay = await finalOverlay(fresh ? game : { ...game, status: 'live', homeScore: 0, awayScore: 0 });
        try {
            expect(overlay.options.publicProjection).toBe(projected);
            expect(overlay.names()).toEqual(projected ? ['QA Opponent', 'QA Managed'] : ['QA Managed', 'QA Opponent']);
            expect(overlay.scores()).toEqual(fresh ? final : ['0', '0']);
            overlay.events([baseballPlay]);
            expect(overlay.scores()).toEqual(fresh ? final : historical);
            overlay.game(game);
            expect(overlay.scores()).toEqual(final);
            expect(overlay.node(projected ? 'away-team-photo' : 'home-team-photo').src).toBe(managedTeam.photoUrl);
            overlay.events([baseballPlay, baseballPlay]);
            await overlay.history([{ ...baseballPlay, id: 'earlier', createdAt: 500 }, baseballPlay]);
            expect(overlay.scores()).toEqual(final);
            expect(overlay.uiState.game.events.map(row => row.id)).toEqual(['baseball-play', 'earlier']);
            overlay.renderScoreboard();
            expect(overlay.scores()).toEqual(final);
            expect(overlay.uiState.game.events).toHaveLength(2);
            const { homeScore, awayScore, liveBaseline } = overlay.uiState.game;
            expect([homeScore, awayScore].map(String)).toEqual(historical);
            expect([liveBaseline.homeScore, liveBaseline.awayScore].map(String)).toEqual(fresh ? final : ['0', '0']);
            overlay.error(new Error('fixture transport failure'));
            expect(overlay.text('connection-message')).toContain('Live score refresh is delayed');
            expect(overlay.scores()).toEqual(final);
        } finally {
            overlay.close();
        }
    });
});

it('shows zero on a home softball final, flashes only the correction, and announces the displayed score', async () => {
    const game = { ...legacyGame, sport: 'Softball', isHome: true, status: 'final', homeScore: 0, awayScore: 3 };
    const overlay = await finalOverlay(game);
    try {
        expect(overlay.names()).toEqual(['QA Managed', 'QA Opponent']);
        expect(overlay.scores()).toEqual(['0', '3']);
        overlay.game({ ...game, awayScore: 4 });
        overlay.events([baseballPlay]);
        expect(overlay.scores()).toEqual(['0', '4']);
        expect(overlay.node('home-score').dataset.flash).not.toBe('true');
        expect(overlay.node('away-score').dataset.flash).toBe('true');
        expect(overlay.text('screen-reader-update')).toBe('Fixture single. Score 0 to 4.');
        expect(overlay.buildAiPrompt('Fixture question')).toContain('Current score: 0 - 4');
        expect(overlay.uiState.game.latestEvent.homeScore).toBe(2);
        expect(overlay.uiState.game.latestEvent.gameClockMs).toBe(2000);
    } finally { overlay.close(); }
});

it.each([undefined, null, '7', Infinity, NaN])('revokes an incomplete final (%s) with or without score history', async awayScore => {
    const overlay = await finalOverlay(legacyGame);
    try {
        expect(overlay.scores()).toEqual(['3', '1']);
        overlay.game({ ...legacyGame, homeScore: 4, awayScore });
        expect(overlay.scores()).toEqual(['4', '0']);
        await overlay.history([]);
        expect(overlay.scores()).toEqual(['4', '0']);
        overlay.events([baseballPlay]);
        overlay.game(legacyGame);
        expect(overlay.scores()).toEqual(['3', '1']);
        overlay.game({ ...legacyGame, awayScore });
        expect(overlay.scores()).toEqual(['2', '0']);
    } finally { overlay.close(); }
});

it('revokes on missing lifecycle, missing legacy evidence, null and reopening, and accepts a new final', async () => {
    const overlay = await finalOverlay(legacyGame, { initialHistory: [baseballPlay] });
    try {
        for (const snapshot of [{ ...legacyGame, status: undefined },
            { ...legacyGame, liveBaseballState: [] }, null, { ...legacyGame, status: 'live', liveStatus: 'final' }]) {
            overlay.game(legacyGame);
            expect(overlay.scores()).toEqual(['3', '1']);
            overlay.game(snapshot);
            expect(overlay.scores()).toEqual(['2', '0']);
        }
        overlay.events([{ ...baseballPlay, id: 'next', createdAt: 1100, homeScore: 4 }]);
        expect(overlay.scores()).toEqual(['4', '0']);
        overlay.game({ ...legacyGame, homeScore: 5 });
        expect(overlay.scores()).toEqual(['5', '1']);
    } finally { overlay.close(); }
});

it('does not infer legacy evidence from projected status, sport, badge, app-live IDs or Diamond', async () => {
    const game = publicLegacyGame();
    const overlay = await finalOverlay(publicLegacyGame({ sourceStatus: 'scheduled' }));
    try {
        overlay.events([baseballPlay]);
        expect(overlay.scores()).toEqual(['0', '2']);
        const nonLegacy = [{ type: 'goal' }, { baseballAction: ' ' }, { source: 'badge-score-controller' },
            { id: 'app-live-fixture' }, { eventId: 'app-live-fixture' }, { trackingEngine: 'diamond-v2' }];
        for (const [index, fields] of nonLegacy.entries()) {
            await overlay.history([{ ...baseballPlay, id: `excluded-${index}`, ...fields }]);
            overlay.game(game);
            expect(overlay.scores()).toEqual(['0', '2']);
        }
        await overlay.history([baseballPlay]);
        expect(overlay.scores()).toEqual(['1', '3']);
        await overlay.history([{ ...baseballPlay, type: 'goal' }]);
        expect(overlay.scores()).toEqual(['0', '2']);
        overlay.game({ ...game, trackingEngine: 'diamond-v2' });
        await overlay.history([baseballPlay]);
        expect(overlay.scores()).toEqual(['2', '0']);
    } finally { overlay.close(); }
});

it.each([true, false])('fences a prior final during reset (marker first: %s)', async markerFirst => {
    const game = publicLegacyGame({ liveResetAt: 500, liveResetEventId: 'reset-a' });
    const reset = { id: 'reset-b', type: 'reset', createdAt: 2000, homeScore: 0, awayScore: 0 };
    const epoch = { liveResetAt: 2100, liveResetEventId: reset.id };
    const reopened = publicLegacyGame({ ...epoch, sourceStatus: 'live', teamScore: 0, opponentScore: 0 });
    const nextFinal = publicLegacyGame({ ...epoch, teamScore: 6, opponentScore: 2 });
    const nextPlay = { ...baseballPlay, id: 'new-play', createdAt: 2200, homeScore: 4 };
    const overlay = await finalOverlay(game, { initialHistory: [baseballPlay] });
    try {
        expect(overlay.scores()).toEqual(['1', '3']);
        if (markerFirst) overlay.events([reset]);
        else overlay.game(reopened);
        expect(overlay.scores()).toEqual(['0', '0']);
        overlay.game(game);
        await overlay.history([{ ...baseballPlay, id: 'undated', createdAt: undefined }]);
        expect(overlay.scores()).toEqual(['0', '0']);
        await overlay.history([
            { ...baseballPlay, id: 'undated', createdAt: undefined },
            { ...nextPlay, id: 'new-nonlegacy-play', type: 'goal' }
        ]);
        overlay.game(nextFinal);
        expect(overlay.scores()).toEqual(['0', '4']);
        overlay.events([nextPlay]);
        expect(overlay.scores()).toEqual(['2', '6']);
        overlay.events([reset, nextPlay, baseballPlay]);
        expect(overlay.scores()).toEqual(['2', '6']);
        overlay.game(nextFinal);
        expect(overlay.scores()).toEqual(['2', '6']);
    } finally { overlay.close(); }
});

it('replays the event scores and seeks back rather than replaying the document final', async () => {
    const start = { ...baseballPlay, id: 'start', homeScore: 0, createdAt: 500, gameClockMs: 0 };
    const overlay = await finalOverlay(publicLegacyGame(), {
        initialHistory: [start, baseballPlay], params: { replay: 'true' }
    });
    try {
        expect(overlay.scores()).toEqual(['0', '0']);
        overlay.seek(2000, stateTools);
        expect(overlay.scores()).toEqual(['0', '2']);
        overlay.seek(0, stateTools);
        expect(overlay.scores()).toEqual(['0', '0']);
    } finally { overlay.close(); }
});

const { scoreOrientation: _orientation, ...unmarkedAway } = {
    ...legacyGame, status: 'live', homeScore: 0, awayScore: 0, opponentTeamId: 'fixture-opponent'
};
const firstHr = { ...baseballPlay, id: 'first-hr', baseballAction: 'home_run',
    description: 'Fixture home run', homeScore: 1, awayScore: 0 };
const teamFirst = { scoreOrientation: 'team-opponent', homeScore: 1, awayScore: 0 };

function expectScoreboard(overlay, visitorFirst, visitor, host) {
    const expected = [
        [managedTeam.name, visitor, managedTeam.photoUrl, 'fixture-team'],
        [legacyGame.opponent, host, legacyGame.opponentTeamPhoto, 'fixture-opponent']
    ];
    if (!visitorFirst) expected.reverse();
    for (const [index, side] of ['home', 'away'].entries()) {
        const [name, score, photo, linkId] = expected[index];
        const nameNode = overlay.node(side + '-team-name');
        const scoreNode = overlay.node(side + '-score');
        const image = overlay.node(side + '-team-photo');
        expect([nameNode.textContent, scoreNode.textContent, image.src, image.alt]).toEqual(
            [name, String(score), photo, name + ' team photo']);
        expect(nameNode.querySelector('a')?.getAttribute('href')).toBe('team.html#teamId=' + linkId);
        const group = scoreNode.closest('[role="group"]');
        expect(group?.getAttribute('aria-labelledby').split(' ').map(id => overlay.text(id)).join(' '))
            .toBe(name + ' ' + score);
    }
}

it.each([true, false])('pairs the first away HR with the visitor after each callback (event first: %s)', async eventFirst => {
    const overlay = await finalOverlay(unmarkedAway);
    try {
        expectScoreboard(overlay, false, 0, 0);
        if (eventFirst) {
            overlay.events([firstHr]);
            expectScoreboard(overlay, false, 1, 0);
        }
        const announcement = overlay.text('screen-reader-update');
        overlay.game(teamFirst);
        expectScoreboard(overlay, true, 1, 0);
        expect(overlay.text('screen-reader-update')).toBe(announcement);
        expect(overlay.uiState.game.events).toHaveLength(eventFirst ? 1 : 0);
        if (!eventFirst) {
            overlay.events([]);
            expectScoreboard(overlay, true, 1, 0);
            overlay.events([firstHr]);
            expectScoreboard(overlay, true, 1, 0);
        }
        expect(overlay.uiState.game.events.map(row => row.id)).toEqual([firstHr.id]);
    } finally { overlay.close(); }
});

it.each(['venue', 'team-opponent'])('keeps event totals and restores the asymmetric baseline in %s order', async lastOrder => {
    const overlay = await finalOverlay({ ...unmarkedAway, sport: 'Softball', homeScore: 2, awayScore: 3 });
    const hr = Object.freeze({ ...firstHr, homeScore: 4, awayScore: 2 });
    try {
        overlay.events([hr]);
        expectScoreboard(overlay, false, 4, 2);
        const announcement = overlay.text('screen-reader-update');
        for (const [patch, visitorFirst] of [
            [{ opponentStats: null }, true], [{ opponentStats: null }, true],
            [{ scoreOrientation: 'venue' }, false], [{ homeScore: 99, awayScore: 98 }, false],
            [{ scoreOrientation: 'venue' }, false], [{ scoreOrientation: 'team-opponent' }, true],
            [{ scoreOrientation: lastOrder }, lastOrder !== 'venue']
        ]) {
            overlay.game(patch);
            expectScoreboard(overlay, visitorFirst, 4, 2);
            const { liveBaseline } = overlay.uiState.game;
            expect([liveBaseline.homeScore, liveBaseline.awayScore]).toEqual(visitorFirst ? [3, 2] : [2, 3]);
            overlay.events([hr, hr]);
            expectScoreboard(overlay, visitorFirst, 4, 2);
            expect(overlay.uiState.game.events.map(row => row.id)).toEqual([hr.id]);
            expect(overlay.text('screen-reader-update')).toBe(announcement);
        }
        const visitorFirst = lastOrder !== 'venue';
        await overlay.history([{ ...hr, homeScore: 5 }]);
        expectScoreboard(overlay, visitorFirst, 5, 2);
        expect(overlay.uiState.game.events.map(row => row.id)).toEqual([hr.id]);
        await overlay.history([]);
        expectScoreboard(overlay, visitorFirst, 3, 2);
        expect(overlay.uiState.game.events).toHaveLength(0);
        overlay.game({ homeScore: 6, awayScore: 7 });
        expectScoreboard(overlay, visitorFirst, visitorFirst ? 6 : 7, visitorFirst ? 7 : 6);
        expect(hr).toEqual({ ...firstHr, homeScore: 4, awayScore: 2 });
    } finally { overlay.close(); }
});

it('carries omitted document scores by team through order changes with no events', async () => {
    const overlay = await finalOverlay({ ...unmarkedAway, homeScore: 2, awayScore: 3 });
    try {
        for (const [patch, visitorFirst, visitor, host] of [
            [{ scoreOrientation: 'team-opponent' }, true, 3, 2],
            [{ scoreOrientation: 'venue', homeScore: 0 }, false, 3, 0],
            [{ scoreOrientation: 'team-opponent', awayScore: 4 }, true, 3, 4],
            [{ scoreOrientation: 'venue', homeScore: 5, awayScore: 6 }, false, 6, 5]
        ]) {
            overlay.game(patch);
            expectScoreboard(overlay, visitorFirst, visitor, host);
            overlay.events([]);
            expectScoreboard(overlay, visitorFirst, visitor, host);
        }
    } finally { overlay.close(); }
});

it('does not transpose a home game when its orientation marker changes', async () => {
    const overlay = await finalOverlay({ ...unmarkedAway, isHome: true, homeScore: 3, awayScore: 2 });
    try {
        overlay.events([{ ...firstHr, homeScore: 4, awayScore: 2 }]);
        overlay.game({ scoreOrientation: 'venue', homeScore: 98, awayScore: 99 });
        expectScoreboard(overlay, true, 4, 2);
        await overlay.history([]);
        expectScoreboard(overlay, true, 3, 2);
    } finally { overlay.close(); }
});

it('uses reset totals in the new order and accepts the first play of the new epoch', async () => {
    const overlay = await finalOverlay({ ...unmarkedAway, homeScore: 2, awayScore: 3 });
    try {
        overlay.events([{ ...firstHr, homeScore: 4, awayScore: 2 }]);
        expectScoreboard(overlay, false, 4, 2);
        overlay.game({ scoreOrientation: 'team-opponent', homeScore: 0, awayScore: 1, liveResetAt: 2000 });
        expectScoreboard(overlay, true, 0, 1);
        expect(overlay.uiState.game.events).toHaveLength(0);
        const next = { ...firstHr, id: 'new-epoch-hr', createdAt: 2001, homeScore: 2, awayScore: 1 };
        overlay.events([firstHr, next]);
        expectScoreboard(overlay, true, 2, 1);
        expect(overlay.uiState.game.events.map(row => row.id)).toEqual([next.id]);
    } finally { overlay.close(); }
});
