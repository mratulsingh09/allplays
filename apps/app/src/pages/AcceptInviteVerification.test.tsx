// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HashRouter, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AuthState } from '../lib/types';
import { rememberPendingInvite, readPendingInvite } from '../lib/authService';
import { AcceptInvite } from './AcceptInvite';
import { VerifyPending } from './VerifyPending';

const mocks = vi.hoisted(() => ({
  identity: { currentUser: { uid: 'parent', reload: vi.fn() } },
  queue: vi.fn(),
  redeem: vi.fn()
}));

vi.mock('../lib/firebaseAuthRuntime', () => ({
  auth: mocks.identity,
  isSignInWithEmailLink: () => false
}));
vi.mock('../lib/nativeRuntime', () => ({ isNativeRuntime: () => false }));
vi.mock('../lib/adapters/legacyAuth', () => ({
  loadLegacyAuthEmail: async () => ({ queueCurrentUserVerificationEmail: mocks.queue })
}));
vi.mock('../lib/inviteRedemption', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/inviteRedemption')>()),
  redeemSignedInInvite: mocks.redeem
}));

const auth = {
  user: { uid: 'parent', emailVerified: false },
  loading: false,
  refresh: vi.fn()
} as unknown as AuthState;

function verificationRequired() {
  return Object.assign(new Error('Verify your email.'), { details: { reason: 'email-verification-required' } });
}

function NewInviteLink() {
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <>
      <span data-testid="current-invite-url">
        {location.pathname}
        {location.search}
      </span>
      <button onClick={() => navigate('/accept-invite?code=NEWCODE1&type=household')}>Open newer invite</button>
      <button onClick={() => navigate('/accept-invite')}>Open blank invite</button>
    </>
  );
}

function openInvite(path = '/accept-invite?code=abcdefgh&type=parent') {
  return render(<MemoryRouter initialEntries={[path]}>{inviteRoutes()}</MemoryRouter>);
}

function inviteRoutes(inviteAuth = auth) {
  return (
    <Routes>
      <Route
        path="/accept-invite"
        element={
          <>
            <NewInviteLink />
            <AcceptInvite auth={inviteAuth} />
          </>
        }
      />
      <Route path="/verify-pending" element={<VerifyPending auth={auth} />} />
    </Routes>
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.identity.currentUser.uid = 'parent';
  localStorage.clear();
  mocks.redeem.mockRejectedValue(verificationRequired());
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

it.each(['/accept-invite/', '/ACCEPT-INVITE'])('queues verification from the hash route %s', async (pathname) => {
  window.history.replaceState(null, '', `/app/#${pathname}?code=abcdefgh`);
  render(<HashRouter>{inviteRoutes()}</HashRouter>);

  expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeVisible();
  await waitFor(() => expect(mocks.queue).toHaveBeenCalledExactlyOnceWith('', '/accept-invite?code=ABCDEFGH&type=parent'));
});

it.each([
  ['', '/accept-invite?code=ABCDEFGH&type=parent'],
  ['&next=%2Fteams', '/accept-invite?code=ABCDEFGH&type=parent&next=%2Fteams'],
  ['&next=https%3A%2F%2Fexample.test', '/accept-invite?code=ABCDEFGH&type=parent'],
  ['&next=%2Faccept-invite%3Fcode%3DOTHER123', '/accept-invite?code=ABCDEFGH&type=parent']
])('queues the first email without blocking and retains the invite on retry (%s)', async (suffix, continuation) => {
  rememberPendingInvite('STALE123', 'friend', 'parent');
  let rejectFirst!: (error: Error) => void;
  mocks.queue.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectFirst = reject;
      })
  );
  openInvite('/accept-invite?code=abcdefgh' + suffix);
  expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeVisible();
  await waitFor(() => expect(mocks.queue).toHaveBeenNthCalledWith(1, '', continuation));

  await act(async () => rejectFirst(new Error('Offline')));
  fireEvent.click(screen.getByRole('button', { name: 'Need another option?' }));
  const resend = screen.getByRole('button', { name: 'Resend verification email' });
  mocks.queue.mockRejectedValueOnce(new Error('Offline'));
  fireEvent.click(resend);
  expect(resend).toBeDisabled();
  expect(await screen.findByText('Offline')).toBeVisible();
  fireEvent.click(resend);
  expect(await screen.findByText(/Verification email queued/)).toBeVisible();
  expect(mocks.queue.mock.calls).toEqual(Array.from({ length: 3 }, () => ['', continuation]));
});

it('ignores an older verification failure after a newer link queues its own invite', async () => {
  let rejectOlder!: (error: Error) => void;
  mocks.redeem.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectOlder = reject;
      })
  );
  openInvite();
  expect(await screen.findByText('Processing invite...')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Open newer invite' }));
  expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeVisible();
  await act(async () => rejectOlder(verificationRequired()));
  expect(readPendingInvite('parent')).toEqual({ code: 'NEWCODE1', type: 'household' });
  expect(mocks.queue.mock.calls).toEqual([['', '/accept-invite?code=NEWCODE1&type=household']]);
});

it('does not replace an invite saved while redemption is in flight', async () => {
  let reject!: (error: Error) => void;
  mocks.redeem.mockImplementationOnce(
    () =>
      new Promise((_resolve, rejectPromise) => {
        reject = rejectPromise;
      })
  );
  openInvite();
  await screen.findByText('Processing invite...');
  rememberPendingInvite('NEWCODE1', 'household', 'parent');
  await act(async () => reject(verificationRequired()));
  expect(screen.getByRole('heading', { name: 'Join ALL PLAYS' })).toBeVisible();
  expect(readPendingInvite('parent')).toEqual({ code: 'NEWCODE1', type: 'household' });
  expect(mocks.queue).not.toHaveBeenCalled();
});

function deferRedemption() {
  let finish!: { resolve: (value: unknown) => void; reject: (error: Error) => void };
  mocks.redeem.mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        finish = { resolve, reject };
      })
  );
  return {
    resolve: () => finish.resolve({ message: 'Old invite accepted.', redirectPath: '/home' }),
    reject: (error: Error = verificationRequired()) => finish.reject(error)
  };
}

function applyCode(code: string) {
  fireEvent.change(screen.getByRole('textbox', { name: 'Join code' }), { target: { value: code } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply code' }));
}

it.each(['manual', 'saved'])('does not automatically apply a replacement saved during %s redemption', async (source) => {
  const old = deferRedemption();
  if (source === 'saved') rememberPendingInvite('ABCDEFGH', 'parent', 'parent');
  openInvite('/accept-invite');
  if (source === 'manual') applyCode('ABCDEFGH');
  await screen.findByText('Processing invite...');
  rememberPendingInvite('NEWCODE1', 'household', 'parent');

  await act(async () => old.reject());
  expect(mocks.redeem).toHaveBeenCalledTimes(1);
  expect(mocks.queue).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Apply code' })).toBeEnabled();
  expect(readPendingInvite('parent')).toEqual({ code: 'NEWCODE1', type: 'household' });

  applyCode('NEWCODE1');
  expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeVisible();
  await waitFor(() => expect(mocks.queue).toHaveBeenCalledExactlyOnceWith('', '/accept-invite?code=NEWCODE1&type=household'));
});

it.each(['verification failure', 'success', 'terminal failure'])('resets a blank route and ignores an older %s', async (outcome) => {
  const old = deferRedemption();
  openInvite();
  await screen.findByText('Processing invite...');
  fireEvent.click(screen.getByRole('button', { name: 'Open blank invite' }));
  await act(async () => {
    if (outcome === 'success') old.resolve();
    else old.reject(outcome === 'terminal failure' ? new Error('Code has expired.') : undefined);
  });

  expect(screen.getByTestId('current-invite-url')).toHaveTextContent(/^\/accept-invite$/);
  expect(screen.getByRole('textbox', { name: 'Join code' })).toHaveValue('');
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(mocks.queue).not.toHaveBeenCalled();
  expect(readPendingInvite('parent').code).toBe('');
  applyCode('NEWCODE1');
  expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeVisible();
});

it.each(['/accept-invite', '/ACCEPT-INVITE/?code=ABCDEFGH&next=%2Fteams'])(
  'ignores an old response as soon as the hash changes to %s',
  async (replacement) => {
    const old = deferRedemption();
    window.history.replaceState(null, '', '/app/#/accept-invite?code=ABCDEFGH&next=%2Fhome');
    render(<HashRouter>{inviteRoutes()}</HashRouter>);
    await screen.findByText('Processing invite...');

    // Update the address before notifying React Router.
    window.history.replaceState(null, '', '/app/#' + replacement);
    await act(async () => old.reject());
    expect(readPendingInvite('parent').code).toBe('');
    expect(mocks.queue).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('#' + replacement);

    await act(async () => window.dispatchEvent(new PopStateEvent('popstate')));
    if (replacement.includes('?')) {
      expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeVisible();
      await waitFor(() =>
        expect(mocks.queue).toHaveBeenCalledExactlyOnceWith('', '/accept-invite?code=ABCDEFGH&type=parent&next=%2Fteams')
      );
    } else {
      expect(screen.getByRole('button', { name: 'Apply code' })).toBeEnabled();
      expect(mocks.redeem).toHaveBeenCalledTimes(1);
    }
  }
);

it('starts only one automatic redemption under StrictMode', async () => {
  const old = deferRedemption();
  render(
    <StrictMode>
      <MemoryRouter initialEntries={['/accept-invite?code=ABCDEFGH']}>{inviteRoutes()}</MemoryRouter>
    </StrictMode>
  );
  await screen.findByText('Processing invite...');
  expect(mocks.redeem).toHaveBeenCalledTimes(1);
  await act(async () => old.reject());
  expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeVisible();
  await waitFor(() => expect(mocks.queue).toHaveBeenCalledTimes(1));
});

it('ignores the default-key invite after a direct hash change has rendered', async () => {
  const old = deferRedemption();
  window.history.replaceState(null, '', '/app/#/accept-invite?code=ABCDEFGH');
  render(<HashRouter>{inviteRoutes()}</HashRouter>);
  await screen.findByText('Processing invite...');
  window.location.hash = '#/accept-invite';
  await waitFor(() => expect(screen.getByTestId('current-invite-url')).toHaveTextContent(/^\/accept-invite$/));
  await act(async () => old.reject());
  expect(readPendingInvite('parent').code).toBe('');
  expect(mocks.queue).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Apply code' })).toBeEnabled();
});

it.each(['success', 'failure'])('ignores late %s after the signed-in account changes', async (outcome) => {
  rememberPendingInvite('ABCDEFGH', 'parent', 'parent');
  const old = deferRedemption();
  const view = openInvite('/accept-invite');
  await screen.findByText('Processing invite...');
  mocks.identity.currentUser.uid = 'another-parent';
  const anotherAuth = { ...auth, user: { ...auth.user!, uid: 'another-parent' } };
  view.rerender(<MemoryRouter initialEntries={['/accept-invite']}>{inviteRoutes(anotherAuth)}</MemoryRouter>);
  await act(async () => {
    if (outcome === 'success') old.resolve();
    else old.reject();
  });
  expect(screen.getByRole('textbox', { name: 'Join code' })).toHaveValue('');
  expect(screen.getByRole('button', { name: 'Apply code' })).toBeEnabled();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  expect(mocks.queue).not.toHaveBeenCalled();
  expect(readPendingInvite('parent')).toEqual({ code: 'ABCDEFGH', type: 'parent' });
});
