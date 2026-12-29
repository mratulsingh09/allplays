// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAppDataCache, getTeamsSummaryBootstrapCacheKey, invalidateCachedAppData } from '../lib/appDataCache';
import { Teams } from './Teams';
import type { ParentHomeModel } from '../lib/homeLogic';
import type { AuthState } from '../lib/types';

const countMocks = vi.hoisted(() => ({
  loadTeamRosterCount: vi.fn(async (_teamId: string, _user: unknown): Promise<number | null> => null),
  loadTeamUpcomingCount: vi.fn(async (_teamId: string, _user: unknown): Promise<number | null> => null)
}));

vi.mock('../lib/teamDetailService', () => ({ loadTeamRosterCount: countMocks.loadTeamRosterCount }));
const transports = vi.hoisted(() => ({
  loadParentScheduleScope: vi.fn(),
  loadParentSchedule: vi.fn(),
  loadChatInbox: vi.fn()
}));
vi.mock('../lib/scheduleService', () => ({ ...transports, loadTeamUpcomingCount: countMocks.loadTeamUpcomingCount }));
vi.mock('../lib/chatService', () => ({ loadChatInbox: transports.loadChatInbox }));
vi.mock('../lib/adapters/legacyHomeFees', () => ({}));
vi.mock('../lib/parentFeeRecipientsService', () => ({}));

const homeServiceMocks = vi.hoisted(() => ({
  loadParentHomeSummary: vi.fn(),
  loadParentTeamsSummaryBootstrap: vi.fn()
}));

const publicActionMocks = vi.hoisted(() => ({
  openPublicUrl: vi.fn()
}));

vi.mock('../lib/homeService', () => homeServiceMocks);
vi.mock('../lib/publicActions', () => ({
  openPublicUrl: publicActionMocks.openPublicUrl
}));
vi.mock('../lib/useShellLayout', () => ({
  useShellLayout: () => ({ isDesktopWeb: false })
}));
vi.mock('lucide-react', () => {
  const Icon = () => null;
  return {
    BarChart3: Icon,
    CalendarDays: Icon,
    CheckCircle2: Icon,
    ChevronDown: Icon,
    ChevronRight: Icon,
    ClipboardCheck: Icon,
    ClipboardList: Icon,
    Dumbbell: Icon,
    ExternalLink: Icon,
    FileText: Icon,
    Images: Icon,
    Loader2: Icon,
    MessageCircle: Icon,
    Radio: Icon,
    RefreshCw: Icon,
    Settings: Icon,
    Shield: Icon,
    SlidersHorizontal: Icon,
    Ticket: Icon,
    UserRound: Icon,
    Users: Icon,
    WalletCards: Icon
  };
});

const auth: AuthState = {
  user: {
    uid: 'parent-1',
    email: 'parent@example.com',
    displayName: 'Pat Parent',
    roles: ['parent'],
    parentOf: []
  } as AuthState['user'],
  profile: null,
  loading: false,
  error: null,
  roles: ['parent'],
  isParent: true,
  isCoach: false,
  isAdmin: false,
  isPlatformAdmin: false,
  refresh: vi.fn(),
  signOut: vi.fn()
};

const emptyHome: ParentHomeModel = {
  players: [],
  teams: [],
  upcomingEvents: [],
  actionItems: [],
  fees: [],
  metrics: {
    players: 0,
    teams: 0,
    rsvpNeeded: 0,
    unreadMessages: 0,
    packetsReady: 0
  }
};

function renderTeams({ strictMode = false, initialEntry = '/teams' }: { strictMode?: boolean; initialEntry?: string } = {}) {
  const tree = (
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/teams" element={<Teams auth={auth} />} />
        <Route path="/teams/new" element={<div>Create team route</div>} />
        <Route path="/accept-invite" element={<div>Accept invite route</div>} />
        <Route path="/teams/browse" element={<div>Browse public teams route</div>} />
      </Routes>
    </MemoryRouter>
  );

  return render(strictMode ? <StrictMode>{tree}</StrictMode> : tree);
}

function TeamHubRoute() {
  const { teamId } = useParams<{ teamId: string }>();
  const location = useLocation();
  return <div data-testid="team-hub">Team hub: {teamId}{location.search}</div>;
}

function TeamsLocation() {
  const location = useLocation();
  const navigate = useNavigate();
  return <>
    <div data-testid="teams-location">{location.pathname}{location.search}</div>
    {['fees', 'roster', 'plain', 'selected'].map((query) => (
      <button key={query} onClick={() => navigate(query === 'plain' ? '/teams' :
        query === 'selected' ? '/teams?workflow=fees&selectedTeamId=team-solo' : `/teams?workflow=${query}`)}>{query}</button>
    ))}
  </>;
}

function TeamFeesRoute() {
  const { teamId } = useParams();
  return <div data-testid="team-fees-route">Team fees: {teamId}</div>;
}

function renderTeamsWithNav(initialEntry = '/teams', initialAuth = auth) {
  const tree = (viewer: AuthState) => (
    <MemoryRouter initialEntries={['/previous', initialEntry]} initialIndex={1}>
      <Routes>
        <Route path="/previous" element={<div>Previous plain page</div>} />
        <Route path="/teams" element={<><Teams auth={viewer} /><TeamsLocation /></>} />
        <Route path="/teams/:teamId" element={<><TeamHubRoute /><Back /></>} />
        <Route path="/teams/:teamId/fees" element={<><TeamFeesRoute /><Back /></>} />
      </Routes>
    </MemoryRouter>
  );
  const view = render(tree(initialAuth));
  return { ...view, setViewer: (viewer: AuthState) => view.rerender(tree(viewer)) };
}

function Back() {
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>Test back</button>;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTeamSummaryBootstrap(home: ParentHomeModel) {
  return {
    home,
    scheduleScope: {
      profile: { id: 'profile-parent-1' },
      children: home.teams.flatMap((team) => team.players)
    }
  };
}

describe('Teams empty state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    countMocks.loadTeamRosterCount.mockReset();
    countMocks.loadTeamUpcomingCount.mockReset();
    Object.defineProperty(window, 'scrollTo', {
      value: vi.fn(),
      writable: true
    });
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockResolvedValue(makeTeamSummaryBootstrap(emptyHome));
    homeServiceMocks.loadParentHomeSummary.mockResolvedValue(emptyHome);
  });

  afterEach(() => {
    cleanup();
  });

  it.each(['success', 'failure', 'explicit'] as const)('restarts obsolete bootstrap (%s) without enriching its scope', async (outcome) => {
    const key = 'allplays:team-create-revision:' + auth.user!.uid;
    const obsolete = deferred<ReturnType<typeof makeTeamSummaryBootstrap>>();
    const current = makeTeamSummaryBootstrap(emptyHome);
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockReturnValueOnce(obsolete.promise).mockResolvedValue(current);
    renderTeams();
    try {
      if (outcome === 'explicit') invalidateCachedAppData(getTeamsSummaryBootstrapCacheKey(auth.user!.uid));
      else localStorage.setItem(key, 'new');
      await act(async () => {
        if (outcome === 'failure') obsolete.reject(new Error('obsolete offline'));
        else obsolete.resolve({ ...current, scheduleScope: { profile: { id: 'old' }, children: [] } });
      });
      await waitFor(() => expect(homeServiceMocks.loadParentHomeSummary).toHaveBeenCalledTimes(1));
      expect(homeServiceMocks.loadParentHomeSummary.mock.lastCall?.[1].scheduleScope).toBe(current.scheduleScope);
      expect(homeServiceMocks.loadParentTeamsSummaryBootstrap.mock.lastCall?.[1].force).toBe(false);
      await act(async () => window.dispatchEvent(new StorageEvent('storage', { key })));
      expect(homeServiceMocks.loadParentTeamsSummaryBootstrap).toHaveBeenCalledTimes(2);
      expect(screen.queryByText(/obsolete offline/)).toBeNull();
    } finally {
      localStorage.removeItem(key);
    }
  });

  it('renders a verified streamed team while complete scope discovery is still pending', async () => {
    const completeLoad = deferred<ReturnType<typeof makeTeamSummaryBootstrap>>();
    const streamedHome: ParentHomeModel = {
      ...emptyHome,
      teams: [{
        teamId: 'team-streamed',
        teamName: 'Streamed Stars',
        role: 'Coach',
        sport: null,
        photoUrl: null,
        players: [],
        nextEvent: null,
        eventCount: 0,
        upcomingEventCount: 0,
        unreadCount: 0,
        openActions: 0
      }],
      metrics: { ...emptyHome.metrics, teams: 1 }
    };
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockImplementationOnce(async (_user, options) => {
      options?.onPartial?.(streamedHome);
      return completeLoad.promise;
    });

    renderTeams();

    expect(await screen.findByRole('link', { name: 'Open Streamed Stars' })).toHaveAttribute(
      'href',
      '/teams/team-streamed'
    );
    expect(screen.queryByText('Loading teams')).toBeNull();

    completeLoad.resolve(makeTeamSummaryBootstrap(streamedHome));
    await waitFor(() => expect(homeServiceMocks.loadParentHomeSummary).toHaveBeenCalledTimes(1));
  });

  it('preserves a streamed team if slower complete scope discovery fails', async () => {
    const streamedHome: ParentHomeModel = {
      ...emptyHome,
      teams: [{
        teamId: 'team-streamed',
        teamName: 'Streamed Stars',
        role: 'Coach',
        sport: null,
        photoUrl: null,
        players: [],
        nextEvent: null,
        eventCount: 0,
        upcomingEventCount: 0,
        unreadCount: 0,
        openActions: 0
      }],
      metrics: { ...emptyHome.metrics, teams: 1 }
    };
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockImplementationOnce(async (_user, options) => {
      options?.onPartial?.(streamedHome);
      throw new Error('Family scope timed out');
    });

    renderTeams();

    expect(await screen.findByRole('link', { name: 'Open Streamed Stars' })).toBeVisible();
    expect(screen.queryByText('Teams could not load')).toBeNull();
    expect(screen.getByText('Unable to load teams while offline. Check your connection and try again.')).toBeVisible();
  });

  it('merges a streamed refresh slice without erasing the existing chooser when completion fails', async () => {
    const existingHome: ParentHomeModel = {
      ...emptyHome,
      teams: [{
        teamId: 'team-existing',
        teamName: 'Existing Eagles',
        role: 'Parent',
        sport: 'Soccer',
        photoUrl: null,
        players: [{
          teamId: 'team-existing',
          teamName: 'Existing Eagles',
          playerId: 'player-1',
          playerName: 'Alex Eagle'
        }],
        nextEvent: null,
        eventCount: 2,
        upcomingEventCount: 1,
        unreadCount: 1,
        openActions: 1
      }],
      metrics: { ...emptyHome.metrics, teams: 1, players: 1, unreadMessages: 1 }
    };
    const streamedHome: ParentHomeModel = {
      ...emptyHome,
      teams: [{
        teamId: 'team-streamed',
        teamName: 'Streamed Stars',
        role: 'Coach',
        sport: null,
        photoUrl: null,
        players: [],
        nextEvent: null,
        eventCount: 0,
        upcomingEventCount: 0,
        unreadCount: 0,
        openActions: 0
      }],
      metrics: { ...emptyHome.metrics, teams: 1 }
    };
    homeServiceMocks.loadParentTeamsSummaryBootstrap
      .mockResolvedValueOnce(makeTeamSummaryBootstrap(existingHome))
      .mockImplementationOnce(async (_user, options) => {
        options?.onPartial?.(streamedHome);
        throw new Error('Family scope timed out');
      });
    homeServiceMocks.loadParentHomeSummary.mockResolvedValueOnce(existingHome);

    renderTeams();
    expect(await screen.findByRole('link', { name: 'Open Existing Eagles' })).toBeVisible();
    await waitFor(() => expect(homeServiceMocks.loadParentHomeSummary).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Refresh teams' }));

    expect(await screen.findByRole('link', { name: 'Open Streamed Stars' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open Existing Eagles' })).toBeVisible();
    expect(screen.getByText('Alex Eagle')).toBeVisible();
    expect(screen.queryByText('Teams could not load')).toBeNull();
  });

  it('opens the native Browse Teams route from the empty state recovery action', async () => {
    renderTeams();

    await screen.findByRole('heading', { name: 'No teams linked yet' });
    const browseLink = screen.getAllByRole('link', { name: 'Browse teams' })[0];
    expect(browseLink.getAttribute('href')).toBe('/teams/browse');
    fireEvent.click(browseLink);

    expect(await screen.findByText('Browse public teams route')).toBeTruthy();
    expect(publicActionMocks.openPublicUrl).not.toHaveBeenCalled();
  });

  it('opens the native create team route from the empty state primary action', async () => {
    renderTeams();

    await screen.findByRole('heading', { name: 'No teams linked yet' });
    fireEvent.click(screen.getByRole('link', { name: 'Create team' }));

    expect(await screen.findByText('Create team route')).toBeTruthy();
    expect(publicActionMocks.openPublicUrl).not.toHaveBeenCalled();
  });

  it('shows retryable blocking error UI instead of the empty state when the first team load fails', async () => {
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockRejectedValueOnce(new Error('Team service down'));

    renderTeams();

    expect(await screen.findByText('Teams could not load')).toBeTruthy();
    expect(screen.getByText('Try loading teams again to restore your team dashboard.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry team load' })).toBeTruthy();
    expect(screen.queryByText('No teams available')).toBeNull();
    expect(screen.queryByText('Loading teams')).toBeNull();
  });

  it('keeps the fast team launcher visible when enrichment fails after the initial team summary loads', async () => {
    const fastTeamHome = {
      players: [],
      teams: [{
        teamId: 'team-fast',
        teamName: 'Fast Falcons',
        role: 'Parent' as const,
        sport: 'Basketball',
        photoUrl: null,
        players: [{ teamId: 'team-fast', teamName: 'Fast Falcons', playerId: 'player-1', playerName: 'Avery Ace' }],
        nextEvent: null,
        eventCount: 4,
        upcomingEventCount: 2,
        unreadCount: 1,
        openActions: 0
      }],
      upcomingEvents: [],
      actionItems: [],
      fees: [],
      metrics: { players: 1, teams: 1, rsvpNeeded: 0, unreadMessages: 1, packetsReady: 0 }
    };
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockResolvedValueOnce(makeTeamSummaryBootstrap(fastTeamHome));
    homeServiceMocks.loadParentHomeSummary.mockRejectedValueOnce(new Error('Enrichment outage'));

    renderTeams({ initialEntry: '/teams?selectedTeamId=team-fast&from=home' });

    expect(await screen.findByRole('heading', { name: '1 team ready' })).toBeTruthy();
    expect(screen.getByText('Choose a team')).toBeTruthy();
    expect(screen.getByText('Unable to refresh teams. Showing the last loaded teams. Try again.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Fast Falcons' }).getAttribute('href')).toBe('/teams/team-fast');
    expect(screen.queryByText('Teams could not load')).toBeNull();
    expect(screen.queryByText('No teams available')).toBeNull();
  });

  it('does not let a nonempty enrichment subset erase an authoritative fast team', async () => {
    const authoritativeTeam = {
      teamId: 'team-authoritative', teamName: 'Authoritative Aces', role: 'Coach' as const, sport: 'Soccer', photoUrl: null,
      players: [], nextEvent: null, eventCount: 0, upcomingEventCount: 0, unreadCount: 0, openActions: 0
    };
    const otherTeam = {
      teamId: 'team-other', teamName: 'Other Owls', role: 'Coach' as const, sport: 'Soccer', photoUrl: null,
      players: [], nextEvent: null, eventCount: 0, upcomingEventCount: 0, unreadCount: 0, openActions: 0
    };
    const fastHome = {
      ...emptyHome,
      teams: [authoritativeTeam, otherTeam],
      metrics: { ...emptyHome.metrics, teams: 2 }
    };
    const incompleteEnrichment = {
      ...emptyHome,
      teams: [{ ...otherTeam, eventCount: 2 }],
      metrics: { ...emptyHome.metrics, teams: 1 }
    };
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockResolvedValueOnce(makeTeamSummaryBootstrap(fastHome));
    homeServiceMocks.loadParentHomeSummary.mockResolvedValueOnce(incompleteEnrichment);

    renderTeams();

    expect(await screen.findByRole('link', { name: 'Open Authoritative Aces' })).toBeTruthy();
    await waitFor(() => expect(homeServiceMocks.loadParentHomeSummary).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('link', { name: 'Open Authoritative Aces' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Other Owls' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '2 teams ready' })).toBeTruthy();
  });

  it('preserves the complete team chooser when a refresh returns incomplete access', async () => {
    const completeHome = {
      players: [],
      teams: [
        {
          teamId: 'team-1', teamName: 'Vipers', role: 'Coach' as const, sport: 'Soccer', photoUrl: null,
          players: [], nextEvent: null, eventCount: 0, upcomingEventCount: 0, unreadCount: 0, openActions: 0
        },
        {
          teamId: 'team-2', teamName: 'Current', role: 'Coach' as const, sport: 'Soccer', photoUrl: null,
          players: [], nextEvent: null, eventCount: 0, upcomingEventCount: 0, unreadCount: 0, openActions: 0
        }
      ],
      upcomingEvents: [],
      actionItems: [],
      fees: [],
      metrics: { players: 0, teams: 2, rsvpNeeded: 0, unreadMessages: 0, packetsReady: 0 }
    };
    homeServiceMocks.loadParentTeamsSummaryBootstrap
      .mockResolvedValueOnce(makeTeamSummaryBootstrap(completeHome))
      .mockRejectedValueOnce(new Error('Team access discovery is incomplete'));
    homeServiceMocks.loadParentHomeSummary.mockResolvedValueOnce(completeHome);

    renderTeams();

    expect(await screen.findByRole('heading', { name: '2 teams ready' })).toBeTruthy();
    await waitFor(() => expect(homeServiceMocks.loadParentHomeSummary).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh teams' }));

    expect(await screen.findByText('Unable to refresh teams. Showing the last loaded teams. Try again.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Vipers' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Current' })).toBeTruthy();
    expect(screen.queryByText('No teams linked yet')).toBeNull();
  });

  it('reuses the fast summary scope when loading the enriched team cards', async () => {
    const fastTeamHome = {
      players: [],
      teams: [{
        teamId: 'team-fast',
        teamName: 'Fast Falcons',
        role: 'Parent' as const,
        sport: 'Basketball',
        photoUrl: null,
        players: [{ teamId: 'team-fast', teamName: 'Fast Falcons', playerId: 'player-1', playerName: 'Avery Ace' }],
        nextEvent: null,
        eventCount: 3,
        upcomingEventCount: 0,
        unreadCount: 1,
        openActions: 0
      }],
      upcomingEvents: [],
      actionItems: [],
      fees: [],
      metrics: { players: 1, teams: 1, rsvpNeeded: 0, unreadMessages: 1, packetsReady: 0 }
    };
    const scheduleScope = {
      profile: { id: 'profile-parent-1' },
      children: fastTeamHome.teams[0].players
    };
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockResolvedValueOnce({
      home: fastTeamHome,
      scheduleScope
    });
    homeServiceMocks.loadParentHomeSummary.mockResolvedValueOnce({
      ...fastTeamHome,
      teams: [{
        ...fastTeamHome.teams[0],
        eventCount: 2,
        upcomingEventCount: 2
      }]
    });

    renderTeams({ initialEntry: '/teams?selectedTeamId=team-fast' });

    expect(await screen.findByRole('heading', { name: '1 team ready' })).toBeTruthy();
    await waitFor(() => {
      expect(homeServiceMocks.loadParentHomeSummary).toHaveBeenCalledWith(auth.user, {
        force: true,
        scheduleScope
      });
    });
    expect(homeServiceMocks.loadParentTeamsSummaryBootstrap).toHaveBeenCalledTimes(1);
  });

  it('keeps the loading state bound to the latest initial request under StrictMode before showing the retryable error UI', async () => {
    const firstLoad = deferred<ReturnType<typeof makeTeamSummaryBootstrap>>();
    const secondLoad = deferred<ReturnType<typeof makeTeamSummaryBootstrap>>();
    homeServiceMocks.loadParentTeamsSummaryBootstrap
      .mockImplementationOnce(() => firstLoad.promise)
      .mockImplementationOnce(() => secondLoad.promise);

    renderTeams({ strictMode: true });

    expect(await screen.findByText('Loading teams')).toBeTruthy();

    firstLoad.reject(new Error('First request failed'));
    await waitFor(() => {
      expect(screen.getByText('Loading teams')).toBeTruthy();
    });

    secondLoad.reject(new Error('Second request failed'));

    expect(await screen.findByText('Teams could not load')).toBeTruthy();
    expect(screen.getByText('Try loading teams again to restore your team dashboard.')).toBeTruthy();
    expect(screen.queryByText('Loading teams')).toBeNull();
  });
});

describe('Teams launcher navigation', () => {
  const twoTeamHome = {
    players: [],
    teams: [
      {
        teamId: 'team-fast',
        teamName: 'Fast Falcons',
        role: 'Parent' as const,
        sport: 'Basketball',
        photoUrl: null,
        players: [{ teamId: 'team-fast', teamName: 'Fast Falcons', playerId: 'player-1', playerName: 'Avery Ace' }],
        nextEvent: null,
        eventCount: 4,
        upcomingEventCount: 2,
        unreadCount: 1,
        openActions: 0
      },
      {
        teamId: 'team-slow',
        teamName: 'Slow Sharks',
        role: 'Coach' as const,
        sport: 'Soccer',
        photoUrl: null,
        players: [],
        nextEvent: null,
        eventCount: 3,
        upcomingEventCount: 0,
        unreadCount: 0,
        openActions: 0
      }
    ],
    upcomingEvents: [],
    actionItems: [],
    fees: [],
    metrics: { players: 1, teams: 2, rsvpNeeded: 0, unreadMessages: 1, packetsReady: 0 }
  };

  beforeEach(() => {
    vi.clearAllMocks();
    countMocks.loadTeamRosterCount.mockReset();
    countMocks.loadTeamUpcomingCount.mockReset();
    Object.defineProperty(window, 'scrollTo', { value: vi.fn(), writable: true });
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockResolvedValue(makeTeamSummaryBootstrap(twoTeamHome));
    homeServiceMocks.loadParentHomeSummary.mockResolvedValue(twoTeamHome);
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps one team-page action per launcher row', async () => {
    renderTeamsWithNav();

    const fastFalcons = await screen.findByRole('link', { name: 'Open Fast Falcons' });
    const slowSharks = screen.getByRole('link', { name: 'Open Slow Sharks' });
    expect(fastFalcons.getAttribute('href')).toBe('/teams/team-fast');
    expect(slowSharks.getAttribute('href')).toBe('/teams/team-slow');
    expect(fastFalcons.getAttribute('title')).toBe('Open Fast Falcons');
    expect(slowSharks.getAttribute('title')).toBe('Open Slow Sharks');
    expect(fastFalcons).toHaveAccessibleDescription(/Players .* Upcoming /);
    expect(slowSharks).toHaveAccessibleDescription(/Players .* Upcoming /);
    expect(screen.getByText('Choose a team to open its page and tools.')).toBeTruthy();

    const fastFalconsRow = fastFalcons.closest<HTMLElement>('.team-launcher-row');
    const slowSharksRow = slowSharks.closest<HTMLElement>('.team-launcher-row');
    expect(fastFalconsRow).not.toBeNull();
    expect(slowSharksRow).not.toBeNull();
    expect(within(fastFalconsRow!).getAllByRole('link')).toEqual([fastFalcons]);
    expect(within(slowSharksRow!).getAllByRole('link')).toEqual([slowSharks]);
    expect(screen.queryByRole('link', { name: 'Fast Falcons messages' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Fast Falcons schedule' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Fast Falcons team hub' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Slow Sharks messages' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Slow Sharks schedule' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Slow Sharks team hub' })).toBeNull();

    expect(screen.queryByRole('link', { name: 'Chat' })).toBeNull();
    expect(screen.queryByRole('link', { name: /^Schedule/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /^Messages/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /^Practice packets/ })).toBeNull();

    fireEvent.click(fastFalcons);

    expect((await screen.findByTestId('team-hub')).textContent).toBe('Team hub: team-fast');
  });

  it('reports the filtered team count next to the filter instead of the unfiltered total (#5417)', async () => {
    renderTeamsWithNav();

    await screen.findByRole('link', { name: 'Open Fast Falcons' });
    expect(screen.getByText('2 teams')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('Search teams or players'), { target: { value: 'Falcons' } });

    expect(screen.queryByRole('link', { name: 'Open Slow Sharks' })).toBeNull();
    expect(screen.getByText('1 of 2 teams')).toBeTruthy();
    expect(screen.queryByText('2 teams')).toBeNull();

    fireEvent.change(screen.getByPlaceholderText('Search teams or players'), { target: { value: '' } });
    expect(screen.getByText('2 teams')).toBeTruthy();
  });

  it('shows independently confirmed counts instead of family-summary placeholders', async () => {
    const roster = deferred<number>();
    countMocks.loadTeamRosterCount.mockImplementationOnce(() => roster.promise);
    countMocks.loadTeamUpcomingCount.mockResolvedValueOnce(3);
    renderTeams({ initialEntry: '/teams?selectedTeamId=team-fast' });

    const link = await screen.findByRole('link', { name: 'Open Fast Falcons' });
    await waitFor(() => expect(link).toHaveAccessibleDescription('Currently selected team Players loading… 3 upcoming'));
    expect(within(link).queryByText('1 player')).toBeNull();

    roster.resolve(6);
    await waitFor(() => expect(link).toHaveAccessibleDescription('Currently selected team 6 players 3 upcoming'));
    expect(countMocks.loadTeamRosterCount.mock.calls.filter(([id]) => id === 'team-fast')).toHaveLength(1);
  });

  it('refreshes both metrics and ignores a late result from an older refresh', async () => {
    const old = deferred<number>();
    countMocks.loadTeamRosterCount.mockImplementation((id) => id === 'team-fast' ? old.promise : Promise.resolve(0));
    countMocks.loadTeamUpcomingCount.mockImplementation(async (id) => id === 'team-fast' ? null : 0);
    renderTeams();

    const link = await screen.findByRole('link', { name: 'Open Fast Falcons' });
    const empty = screen.getByRole('link', { name: 'Open Slow Sharks' });
    await waitFor(() => expect(link).toHaveAccessibleDescription('Players loading… Upcoming unavailable'));
    await waitFor(() => expect(empty).toHaveAccessibleDescription('0 players 0 upcoming'));

    countMocks.loadTeamRosterCount.mockResolvedValue(7);
    countMocks.loadTeamUpcomingCount.mockResolvedValue(4);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh teams' }));
    await waitFor(() => expect(link).toHaveAccessibleDescription('7 players 4 upcoming'));
    old.resolve(99);
    await old.promise;
    expect(link).toHaveAccessibleDescription('7 players 4 upcoming');
  });

  it('clears the previous viewer counts on an account switch', async () => {
    const next = { ...auth, user: { ...auth.user!, uid: 'parent-2' } };
    const route = (viewer: AuthState) => <MemoryRouter><Teams auth={viewer} /></MemoryRouter>;
    countMocks.loadTeamRosterCount.mockImplementation(async (_id, user) => user && (user as { uid: string }).uid === 'parent-1' ? 6 : 1);
    const view = render(route(auth));

    const getCard = () => screen.getByRole('link', { name: 'Open Fast Falcons' });
    await waitFor(() => expect(getCard()).toHaveAccessibleDescription('6 players Upcoming unavailable'));
    view.rerender(route(next));
    expect(screen.queryByText('6 players')).toBeNull();
    await waitFor(() => expect(getCard()).toHaveAccessibleDescription('1 player Upcoming unavailable'));
  });

  it('keeps team stats informational on launcher rows', async () => {
    countMocks.loadTeamRosterCount.mockImplementation(async (id) => id === 'team-fast' ? 1 : 0);
    countMocks.loadTeamUpcomingCount.mockImplementation(async (id) => id === 'team-fast' ? 2 : 0);
    renderTeamsWithNav();

    await screen.findByText('2 upcoming');
    const fastFalcons = screen.getByRole('link', { name: 'Open Fast Falcons' });
    const selectedRow = fastFalcons.closest('article');
    expect(selectedRow).not.toBeNull();

    expect(within(selectedRow!).getByText('1 player')).toBeTruthy();
    expect(within(selectedRow!).getByText('2 upcoming')).toBeTruthy();
    expect(within(selectedRow!).getByText('1 unread')).toBeTruthy();
    expect(within(selectedRow!).getAllByRole('link')).toEqual([fastFalcons]);
    expect(await within(screen.getByRole('link', { name: 'Open Slow Sharks' }).closest('article')!).findByText('0 upcoming')).toBeTruthy();
  });
});

describe('Teams single-team navigation', () => {
  const singleTeam = {
    teamId: 'team-solo',
    teamName: 'Solo Bears',
    role: 'Parent' as const,
    sport: 'Basketball',
    photoUrl: null,
    players: [{ teamId: 'team-solo', teamName: 'Solo Bears', playerId: 'player-1', playerName: 'Alex Star' }],
    nextEvent: null,
    eventCount: 3,
    upcomingEventCount: 3,
    unreadCount: 0,
    openActions: 0
  };

  const singleTeamHome = {
    players: [],
    teams: [singleTeam],
    upcomingEvents: [],
    actionItems: [],
    fees: [],
    metrics: { players: 1, teams: 1, rsvpNeeded: 0, unreadMessages: 0, packetsReady: 0 }
  };

  beforeEach(() => {
    vi.clearAllMocks();
    countMocks.loadTeamRosterCount.mockReset();
    countMocks.loadTeamUpcomingCount.mockReset();
    Object.defineProperty(window, 'scrollTo', { value: vi.fn(), writable: true });
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockResolvedValue(makeTeamSummaryBootstrap(singleTeamHome));
    homeServiceMocks.loadParentHomeSummary.mockResolvedValue(singleTeamHome);
  });

  afterEach(() => {
    cleanup();
  });

  const otherTeam: ParentHomeModel['teams'][number] = { ...singleTeam, teamId: 'team-new', teamName: 'New team with a long name', players: [] };
  const otherHome = { ...emptyHome, teams: [otherTeam] };
  const bothHome = { ...emptyHome, teams: [singleTeam, otherTeam] };
  const refresh = () => screen.getByRole('button', { name: 'Refresh teams' });
  const choose = (query: string) => fireEvent.click(screen.getByRole('button', { name: query }));
  const link = (team: ParentHomeModel['teams'][number] = singleTeam) => screen.getByRole('link', { name: `Open ${team.teamName}` });
  const chooser = (workflow: string) => expect(screen.getByTestId('teams-location')).toHaveTextContent(`/teams?workflow=${workflow}`);
  const opened = async (workflow: string, team = otherTeam) => {
    if (workflow === 'fees') expect(await screen.findByTestId('team-fees-route')).toHaveTextContent(`Team fees: ${team.teamId}`);
    else expect(await screen.findByTestId('team-hub')).toHaveTextContent(`Team hub: ${team.teamId}?tab=roster`);
  };
  const workflows = ['fees', 'roster'];
  const incomplete = 'Could not confirm the full team list. Refresh teams to try again.';

  it.each(workflows.flatMap((workflow) => ['multiple', 'replacement', 'unchanged', 'empty'].map((result) => [workflow, result])))(
    '%s waits for streamed and fast cards before using a complete %s result', async (workflow, result) => {
      renderTeamsWithNav();
      await act(async () => {});
      const discovery = deferred<ReturnType<typeof makeTeamSummaryBootstrap>>();
      const enrichment = deferred<ParentHomeModel>();
      homeServiceMocks.loadParentTeamsSummaryBootstrap.mockReturnValueOnce(discovery.promise);
      homeServiceMocks.loadParentHomeSummary.mockReturnValueOnce(enrichment.promise);
      fireEvent.click(refresh());
      choose(workflow);
      chooser(workflow);
      expect(link()).toBeVisible();

      const { onPartial } = homeServiceMocks.loadParentTeamsSummaryBootstrap.mock.lastCall![1];
      await act(async () => onPartial(singleTeamHome));
      chooser(workflow);
      const fast = result === 'empty' ? emptyHome : result === 'replacement' ? otherHome :
        workflow === 'roster' && result === 'multiple' ? bothHome : singleTeamHome;
      await act(async () => discovery.resolve(makeTeamSummaryBootstrap(fast)));
      chooser(workflow);
      const final = result === 'multiple' ? (workflow === 'roster' ? singleTeamHome : bothHome) : fast;
      await act(async () => enrichment.resolve(final));

      if (result === 'empty') {
        expect(screen.getByText('No teams linked yet')).toBeVisible();
        expect(screen.queryByRole('link', { name: 'Open Solo Bears' })).toBeNull();
      } else if (result === 'multiple') {
        const suffix = workflow === 'fees' ? '/fees' : '?tab=roster';
        expect(link()).toHaveAttribute('href', `/teams/team-solo${suffix}`);
        expect(link(otherTeam)).toHaveAttribute('href', `/teams/team-new${suffix}`);
        fireEvent.change(screen.getByLabelText('Filter teams'), { target: { value: 'New team' } });
        expect(screen.queryByRole('link', { name: 'Open Solo Bears' })).toBeNull();
        chooser(workflow);
        fireEvent.click(link(otherTeam));
        await opened(workflow);
      } else {
        await opened(workflow, result === 'unchanged' ? singleTeam : otherTeam);
        fireEvent.click(screen.getByRole('button', { name: 'Test back' }));
        expect(screen.getByTestId('teams-location')).toHaveTextContent(/^\/teams$/);
      }
    }
  );

  it.each(['discovery', 'enrichment'])('keeps manual links and blocks workflow switches after %s failure', async (stage) => {
    renderTeamsWithNav();
    await act(async () => {});
    const load = deferred<never>();
    (stage === 'discovery' ? homeServiceMocks.loadParentTeamsSummaryBootstrap :
      homeServiceMocks.loadParentHomeSummary).mockReturnValueOnce(load.promise);
    fireEvent.click(refresh());
    choose('fees');
    await act(async () => load.reject(new Error('network error')));
    if (stage === 'discovery') {
      const { onPartial } = homeServiceMocks.loadParentTeamsSummaryBootstrap.mock.lastCall![1];
      await act(async () => onPartial(otherHome));
      expect(screen.queryByRole('link', { name: `Open ${otherTeam.teamName}` })).toBeNull();
    }
    choose('roster');
    chooser('roster');
    expect(link()).toHaveAttribute('href', '/teams/team-solo?tab=roster');
    expect(screen.getByText('Unable to refresh teams while offline. Showing the last loaded teams.')).toBeVisible();
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockResolvedValueOnce(makeTeamSummaryBootstrap(otherHome));
    homeServiceMocks.loadParentHomeSummary.mockResolvedValueOnce(otherHome);
    fireEvent.click(refresh());
    await opened('roster');
  });

  it.each(['scope', 'staff', 'home', 'enrichment'])('does not confirm a partial %s result', async (flag) => {
    const bootstrap = makeTeamSummaryBootstrap({ ...singleTeamHome, isPartial: flag === 'home' });
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockResolvedValueOnce({
      ...bootstrap,
      scheduleScope: { ...bootstrap.scheduleScope, isPartial: flag === 'scope', staffTeamsPartial: flag === 'staff' }
    });
    homeServiceMocks.loadParentHomeSummary.mockResolvedValueOnce({ ...singleTeamHome, isPartial: flag === 'enrichment' });
    renderTeamsWithNav('/teams?workflow=fees');
    expect(await screen.findByText(incomplete)).toBeVisible();
    chooser('fees');
    choose('roster');
    chooser('roster');
    expect(link()).toHaveAttribute('href', '/teams/team-solo?tab=roster');
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockResolvedValueOnce(makeTeamSummaryBootstrap(bothHome));
    fireEvent.click(refresh());
    expect(await screen.findByRole('link', { name: `Open ${otherTeam.teamName}` })).toBeVisible();
    expect(screen.queryByText(incomplete)).toBeNull();
    chooser('roster');
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockResolvedValueOnce(makeTeamSummaryBootstrap(otherHome));
    homeServiceMocks.loadParentHomeSummary.mockResolvedValueOnce(otherHome);
    fireEvent.click(refresh());
    await opened('roster');
  });

  describe('with the real bootstrap and app cache', () => {
    const scope = { profile: {}, children: [], staffTeams: [singleTeam] as ParentHomeModel['teams'] };
    beforeEach(async () => {
      clearAppDataCache();
      const service = await vi.importActual<typeof import('../lib/homeService')>('../lib/homeService');
      homeServiceMocks.loadParentTeamsSummaryBootstrap.mockImplementation(service.loadParentTeamsSummaryBootstrap);
      homeServiceMocks.loadParentHomeSummary.mockImplementation(service.loadParentHomeSummary);
      transports.loadParentScheduleScope.mockReset().mockResolvedValue(scope);
      transports.loadParentSchedule.mockReset().mockResolvedValue({ ...scope, events: [] });
      transports.loadChatInbox.mockReset().mockResolvedValue({ teams: [] });
    });

    afterEach(() => {
      clearAppDataCache();
      vi.restoreAllMocks();
    });

    const entries = ['initial', 'resume'].flatMap((entry) => [true, false].map((empty) => ({ entry, empty })));
    it.each(workflows.flatMap((workflow) => entries.map((options) => ({ workflow, ...options }))))(
      'waits for fresh $entry discovery for $workflow despite a warm cache (empty: $empty)', async ({ workflow, entry, empty }) => {
        if (entry === 'resume') {
          renderTeamsWithNav();
          await act(async () => {});
          vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 360_000);
          fireEvent.click(refresh());
          await act(async () => {});
        } else {
          await homeServiceMocks.loadParentTeamsSummaryBootstrap(auth.user, { force: true });
        }
        const calls = transports.loadParentScheduleScope.mock.calls.length;
        const cached = await homeServiceMocks.loadParentTeamsSummaryBootstrap(auth.user);
        expect(cached.home.teams[0].teamId).toBe(singleTeam.teamId);
        expect(transports.loadParentScheduleScope).toHaveBeenCalledTimes(calls);
        const fresh = deferred<typeof scope>();
        const details = deferred<typeof scope & { events: never[] }>();
        transports.loadParentScheduleScope.mockReturnValueOnce(fresh.promise);
        transports.loadParentSchedule.mockReturnValueOnce(details.promise);
        if (entry === 'resume') {
          await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
          choose(workflow);
        } else renderTeamsWithNav('/teams?workflow=' + workflow);
        expect(transports.loadParentScheduleScope).toHaveBeenCalledTimes(calls + 1);
        chooser(workflow);
        const next = { ...scope, staffTeams: empty ? [] : [otherTeam] };
        await act(async () => fresh.resolve(next));
        chooser(workflow);
        await act(async () => details.resolve({ ...next, events: [] }));
        if (empty) expect(screen.getByText('No teams linked yet')).toBeVisible();
        else await opened(workflow);
      }
    );

    it.each(['partial', 'rejected'])('keeps %s chat fallback manual until complete discovery', async (failure) => {
      if (failure === 'partial') transports.loadChatInbox.mockResolvedValueOnce({ teams: [], isPartial: true });
      else transports.loadChatInbox.mockRejectedValueOnce(new Error('network error'));
      renderTeamsWithNav('/teams?workflow=roster');
      expect(await screen.findByText(incomplete)).toBeVisible();
      expect(screen.getByRole('status')).toHaveTextContent(incomplete);
      chooser('roster');
      choose('fees');
      chooser('fees');
      expect(link()).toHaveAttribute('href', '/teams/team-solo/fees');
      if (failure === 'partial') {
        transports.loadChatInbox.mockResolvedValueOnce({ teams: [{ id: otherTeam.teamId, name: otherTeam.teamName }] });
      }
      fireEvent.click(refresh());
      await act(async () => {});
      expect(screen.queryByText(incomplete)).toBeNull();
      if (failure === 'partial') {
        expect(link(otherTeam)).toBeVisible();
        expect(link()).toBeVisible();
      } else await opened('fees', singleTeam);
    });
  });

  it.each(['plain', 'selected', 'manual', 'switch'])('honors %s while a refresh is pending', async (action) => {
    renderTeamsWithNav();
    await act(async () => {});
    const discovery = deferred<ReturnType<typeof makeTeamSummaryBootstrap>>();
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockReturnValueOnce(discovery.promise);
    fireEvent.click(refresh());
    choose('fees');
    chooser('fees');
    if (action === 'manual') {
      fireEvent.click(link());
      await opened('fees', singleTeam);
      await act(async () => discovery.resolve(makeTeamSummaryBootstrap(otherHome)));
      await opened('fees', singleTeam);
      return;
    }
    choose(action === 'switch' ? 'roster' : action);
    homeServiceMocks.loadParentHomeSummary.mockResolvedValueOnce(otherHome);
    await act(async () => discovery.resolve(makeTeamSummaryBootstrap(otherHome)));
    if (action === 'switch') await opened('roster');
    else expect(link(otherTeam)).toBeVisible();
  });

  async function resume() {
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60 * 1000);
    try {
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    } finally {
      dateNow.mockRestore();
    }
  }

  it.each(workflows.flatMap((workflow) => [false, true].map((reject) => ({ workflow, reject }))))(
    'keeps $workflow on the chooser while resume enrichment is pending (reject: $reject)', async ({ workflow, reject }) => {
      renderTeamsWithNav();
      await act(async () => {});
      const live = deferred<ParentHomeModel>();
      homeServiceMocks.loadParentHomeSummary.mockReturnValueOnce(live.promise);
      await resume();
      choose(workflow);
      chooser(workflow);
      await act(async () => reject ? live.reject(new Error('network error')) : live.resolve(bothHome));
      chooser(workflow);
      if (reject) expect(screen.getByText(/Unable to refresh teams while offline/)).toBeVisible();
      else expect(link(otherTeam)).toBeVisible();
      expect(link()).toBeVisible();
    }
  );

  it.each([false, true])('retires held enrichment when newer discovery fails (old rejects: %s)', async (reject) => {
    renderTeamsWithNav();
    await act(async () => {});
    const old = deferred<ParentHomeModel>();
    homeServiceMocks.loadParentHomeSummary.mockReturnValueOnce(old.promise);
    fireEvent.click(refresh());
    await act(async () => {});
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockRejectedValueOnce(new Error('network error'));
    await resume();
    expect(refresh()).toBeEnabled();
    expect(screen.getByText(/Unable to refresh teams while offline/)).toBeVisible();
    await act(async () => reject ? old.reject(new Error('old failure')) : old.resolve(otherHome));
    expect(refresh()).toBeEnabled();
    expect(screen.getByText(/Unable to refresh teams while offline/)).toBeVisible();
    choose('fees');
    chooser('fees');
    expect(link()).toBeVisible();
  });

  it.each([
    { reverse: false, reject: false, late: false },
    { reverse: true, reject: true, late: false },
    { reverse: false, reject: true, late: true },
    { reverse: true, reject: false, late: true }
  ])('isolates a previous account load: $reverse/$reject/$late', async ({ reverse, reject, late }) => {
    const second = { ...auth, user: { ...auth.user!, uid: 'second-account' } };
    const old = deferred<ReturnType<typeof makeTeamSummaryBootstrap>>();
    const current = deferred<ReturnType<typeof makeTeamSummaryBootstrap>>();
    const { setViewer } = renderTeamsWithNav('/teams', reverse ? second : auth);
    await act(async () => {});
    expect(link()).toBeVisible();
    homeServiceMocks.loadParentTeamsSummaryBootstrap
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise);
    fireEvent.click(refresh());
    const { onPartial } = homeServiceMocks.loadParentTeamsSummaryBootstrap.mock.lastCall![1];
    setViewer(reverse ? auth : second);
    const stream = homeServiceMocks.loadParentTeamsSummaryBootstrap.mock.lastCall![1].onPartial;
    await act(async () => stream(otherHome));
    expect(link(otherTeam)).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Open Solo Bears' })).toBeNull();
    const settleOld = () => act(async () => {
      onPartial(singleTeamHome);
      if (reject) old.reject(new Error('old failure'));
      else old.resolve(makeTeamSummaryBootstrap(singleTeamHome));
    });
    if (!late) {
      choose('selected');
      await settleOld();
      expect(screen.queryByRole('link', { name: 'Open Solo Bears' })).toBeNull();
    }
    homeServiceMocks.loadParentHomeSummary.mockResolvedValueOnce(otherHome);
    await act(async () => current.resolve(makeTeamSummaryBootstrap(otherHome)));
    if (late) await settleOld();
    expect(link(otherTeam)).toBeVisible();
    choose('roster');
    await opened('roster');
  });

  it('keeps the My Teams chooser open when the initial load contains one linked team', async () => {
    renderTeamsWithNav();

    expect(await screen.findByRole('heading', { name: '1 team ready' })).toBeTruthy();
    expect(screen.getByText('Choose a team')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Solo Bears' })).toHaveAttribute('href', '/teams/team-solo');
    expect(screen.queryByTestId('team-hub')).toBeNull();
    expect(screen.queryByText('Loading teams')).toBeNull();
  });

  it('opens team fees directly when the fees workflow targets a single linked team', async () => {
    renderTeamsWithNav('/teams?workflow=fees');

    await waitFor(() => {
      expect(screen.getByTestId('team-fees-route')).toBeTruthy();
    });

    expect(screen.queryByTestId('team-hub')).toBeNull();
    expect(screen.queryByText('Choose a team')).toBeNull();
  });

  it('opens the roster tab directly when the roster workflow targets a single linked team', async () => {
    renderTeamsWithNav('/teams?workflow=roster');

    await waitFor(() => {
      expect(screen.getByTestId('team-hub')).toHaveTextContent('Team hub: team-solo?tab=roster');
    });

    expect(screen.queryByText('Choose a team')).toBeNull();
  });

  it('keeps the chooser open when the only loaded team has no linked players yet', async () => {
    homeServiceMocks.loadParentTeamsSummaryBootstrap.mockResolvedValue(makeTeamSummaryBootstrap({
      ...singleTeamHome,
      teams: [{
        ...singleTeam,
        players: []
      }],
      metrics: { ...singleTeamHome.metrics, players: 0 }
    }));
    homeServiceMocks.loadParentHomeSummary.mockResolvedValue({
      ...singleTeamHome,
      teams: [{
        ...singleTeam,
        players: []
      }],
      metrics: { ...singleTeamHome.metrics, players: 0 }
    });

    renderTeamsWithNav();

    expect(await screen.findByRole('heading', { name: '1 team ready' })).toBeTruthy();
    expect(screen.getByText('Choose a team')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Solo Bears' })).toHaveAttribute('href', '/teams/team-solo');
    expect(screen.queryByTestId('team-hub')).toBeNull();
  });

  it('forces fresh discovery and enrichment on foreground resume and manual Refresh', async () => {
    renderTeamsWithNav();

    await waitFor(() => {
      expect(homeServiceMocks.loadParentTeamsSummaryBootstrap).toHaveBeenCalledTimes(1);
      expect(homeServiceMocks.loadParentHomeSummary).toHaveBeenCalledTimes(1);
    });
    expect(homeServiceMocks.loadParentTeamsSummaryBootstrap).toHaveBeenLastCalledWith(
      auth.user,
      expect.objectContaining({ force: true })
    );

    const resumeAt = Date.now() + (6 * 60 * 1000);
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(resumeAt);
    try {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    } finally {
      dateNow.mockRestore();
    }

    await waitFor(() => {
      expect(homeServiceMocks.loadParentTeamsSummaryBootstrap).toHaveBeenCalledTimes(2);
      expect(homeServiceMocks.loadParentHomeSummary).toHaveBeenCalledTimes(2);
    });
    expect(homeServiceMocks.loadParentTeamsSummaryBootstrap).toHaveBeenLastCalledWith(
      auth.user,
      expect.objectContaining({ force: true })
    );
    expect(homeServiceMocks.loadParentHomeSummary).toHaveBeenLastCalledWith(
      auth.user,
      expect.objectContaining({ force: true })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Refresh teams' }));

    await waitFor(() => {
      expect(homeServiceMocks.loadParentTeamsSummaryBootstrap).toHaveBeenCalledTimes(3);
      expect(homeServiceMocks.loadParentHomeSummary).toHaveBeenCalledTimes(3);
    });
    expect(homeServiceMocks.loadParentTeamsSummaryBootstrap).toHaveBeenLastCalledWith(
      auth.user,
      expect.objectContaining({ force: true })
    );
    expect(homeServiceMocks.loadParentHomeSummary).toHaveBeenLastCalledWith(
      auth.user,
      expect.objectContaining({ force: true })
    );
  });

  it('forces fresh discovery when Retry team load is clicked after an initial load failure', async () => {
    homeServiceMocks.loadParentTeamsSummaryBootstrap
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce(makeTeamSummaryBootstrap(singleTeamHome));

    renderTeamsWithNav();

    const retryButton = await screen.findByRole('button', { name: 'Retry team load' });
    fireEvent.click(retryButton);

    await waitFor(() => {
      expect(homeServiceMocks.loadParentTeamsSummaryBootstrap).toHaveBeenCalledTimes(2);
    });
    expect(homeServiceMocks.loadParentTeamsSummaryBootstrap).toHaveBeenLastCalledWith(
      auth.user,
      expect.objectContaining({ force: true })
    );
    expect(await screen.findByRole('link', { name: 'Open Solo Bears' })).toBeTruthy();
  });
});
