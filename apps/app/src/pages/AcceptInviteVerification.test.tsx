// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HashRouter, MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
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
  return <button onClick={() => navigate('/accept-invite?code=NEWCODE1&type=household')}>Open newer invite</button>;
}

function openInvite(path = '/accept-invite?code=abcdefgh&type=parent') {
  return render(<MemoryRouter initialEntries={[path]}>{inviteRoutes()}</MemoryRouter>);
}

function inviteRoutes() {
  return (
    <Routes>
      <Route
        path="/accept-invite"
        element={
          <>
            <NewInviteLink />
            <AcceptInvite auth={auth} />
          </>
        }
      />
      <Route path="/verify-pending" element={<VerifyPending auth={auth} />} />
    </Routes>
  );
}

beforeEach(() => {
  vi.resetAllMocks();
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
