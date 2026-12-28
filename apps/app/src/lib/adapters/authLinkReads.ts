// Unlike the display-only helpers in legacy db.js, these auth reads retain
// whether Firestore confirmed the result. Cached positive data still flows
// through the existing parent-link merge and panel validation.
export type AuthReadResult<T> = { value: T; serverConfirmed: boolean };

type ReadMetadata = { fromCache: boolean; hasPendingWrites: boolean };
type MembershipRequest = Record<string, unknown> & {
  id: string;
  createdAt?: string | number | Date | { toMillis: () => number };
};

function isServerConfirmed(metadata?: ReadMetadata) {
  return metadata?.fromCache === false && metadata.hasPendingWrites === false;
}

export async function readUserProfile(uid: string): Promise<AuthReadResult<Record<string, unknown> | null>> {
  const { db, doc, getDoc } = await import('@legacy/firebase.js');
  const snapshot = await getDoc(doc(db, 'users', uid));
  return {
    value: snapshot.exists() ? snapshot.data() : null,
    serverConfirmed: isServerConfirmed(snapshot.metadata)
  };
}

function createdAtMillis({ createdAt }: MembershipRequest) {
  return createdAt && typeof createdAt === 'object' && 'toMillis' in createdAt ? createdAt.toMillis() : new Date(createdAt || 0).getTime();
}

export async function readMyParentMembershipRequests(uid: string): Promise<AuthReadResult<MembershipRequest[]>> {
  if (!uid) return { value: [], serverConfirmed: false };
  const { db, collectionGroup, getDocs, query, where } = await import('@legacy/firebase.js');
  const snapshot = await getDocs(query(collectionGroup(db, 'membershipRequests'), where('requesterUserId', '==', uid)));
  const value = snapshot.docs.map((row: { id: string; data: () => Record<string, unknown> }) => ({
    id: row.id,
    ...row.data()
  }));
  // Match the legacy membership read: merge the newest duplicate first.
  value.sort((a: MembershipRequest, b: MembershipRequest) => createdAtMillis(b) - createdAtMillis(a));
  return { value, serverConfirmed: isServerConfirmed(snapshot.metadata) };
}
