/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  InMemoryTransport,
  createInMemoryNetwork,
} from 'core/transport/InMemoryTransport';
import { RoomConfig } from 'core/transport/TrysteroTransport';
import { StorageManager } from '../../storage/indexedDB.ts';
import { InMemoryIdbFactory } from '../../storage/__tests__/inMemoryIdb.ts';
import {
  createNewIdentity,
  generateSharedInviteCode,
  prepareReplacementDeviceCandidate,
  validateSharedInviteCode,
} from '../../crypto/cryptoUtils.ts';
import {
  ChitchatterFamilyBridge,
  ActiveCallSession,
  ActiveVerifiedFamilyOverwriteError,
} from '../chitchatterFamilyBridge.ts';
import { formatInviteInputWithStage2Rules } from '../familyProtocol.ts';
import { ChatMessage, RosterSnapshot, UserIdentity } from '../../types.ts';
import { PeerStreamType } from 'core/transport/types';

const makeIdb = (): IDBFactory => new InMemoryIdbFactory().createFactory();

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

interface MockMediaPeerTransport extends InMemoryTransport {
  addStream: (
    stream: MediaStream,
    options?: { target?: string; metadata?: unknown }
  ) => void;
  removeStream: (stream: MediaStream, options?: { target?: string }) => void;
  onPeerStream: (
    type: PeerStreamType,
    cb: (stream: MediaStream, peerId: string, metadata?: unknown) => void
  ) => void;
}

class InMemoryRoomHub {
  private networks = new Map<string, ReturnType<typeof createInMemoryNetwork>>();
  private streamHub = new Map<
    string,
    Map<
      string,
      (stream: MediaStream, peerId: string, metadata?: unknown) => void
    >
  >();
  public streamDeliveries: Array<{
    from: string;
    target?: string;
    metadata?: unknown;
  }> = [];
  private seq = 0;

  createFactory(peerPrefix: string) {
    return (_config: RoomConfig, roomId: string) => {
      let net = this.networks.get(roomId);
      if (!net) {
        net = createInMemoryNetwork();
        this.networks.set(roomId, net);
      }
      if (!this.streamHub.has(roomId)) {
        this.streamHub.set(roomId, new Map());
      }
      const roomStreams = this.streamHub.get(roomId)!;
      this.seq += 1;
      const peerId = `${peerPrefix}-peer-${this.seq}`;
      const transport = new InMemoryTransport(net, peerId) as MockMediaPeerTransport;

      transport.onPeerStream = (_type, cb) => {
        roomStreams.set(peerId, cb);
      };
      transport.addStream = (stream, options) => {
        this.streamDeliveries.push({
          from: peerId,
          target: options?.target,
          metadata: options?.metadata,
        });
        if (options?.target) {
          const targetCb = roomStreams.get(options.target);
          targetCb?.(stream, peerId, options?.metadata);
        }
      };
      transport.removeStream = () => {};
      return transport;
    };
  }
}

describe('Stage 3 Part A — Chitchatter Web Bridge, Identity Binding, Onboarding & DM Outbox (InMemoryTransport)', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', makeMemoryStorage());
    vi.stubGlobal('sessionStorage', makeMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('authenticates valid invite onboarding via pendingAdoptions -> permanent room proof -> finalizePendingAdoption, seeds <=5 messages, and cleans up rendezvous room', async () => {
    const hub = new InMemoryRoomHub();
    const logLines: string[] = [];
    const safeLogger = {
      warn: (msg: string) => logLines.push(msg),
      error: (msg: string) => logLines.push(msg),
    };

    const aliceIdb = makeIdb();
    const bobIdb = makeIdb();
    const aliceStorage = new StorageManager({ idbFactory: aliceIdb });
    const bobStorage = new StorageManager({ idbFactory: bobIdb });

    const aliceIdentity = await createNewIdentity('Alice', 'Miller');
    const bobIdentity = await createNewIdentity('Bob', 'Miller');

    const aliceSavedIds: UserIdentity[] = [];
    const bobSavedIds: UserIdentity[] = [];

    const alice = new ChitchatterFamilyBridge({
      storageManager: aliceStorage,
      transportFactory: hub.createFactory('alice'),
      disableFileTransfer: true,
      logger: safeLogger,
      saveIdentityFn: (id) => aliceSavedIds.push(id),
    });

    await alice.init(aliceIdentity);

    // Seed 7 group messages on Alice so only the last 5 are sent on onboarding
    for (let i = 1; i <= 7; i++) {
      await alice.sendGroupMessage('global', `SecretFamilyHistoryLine-${i}`);
    }

    const bob = new ChitchatterFamilyBridge({
      storageManager: bobStorage,
      transportFactory: hub.createFactory('bob'),
      disableFileTransfer: true,
      autoListenInvite: false,
      onboardingTimeoutMs: 6_000,
      logger: safeLogger,
      saveIdentityFn: (id) => bobSavedIds.push(id),
    });
    await bob.init(bobIdentity);

    const bobDefaultFamilyId = bob.getActiveFamily()!.familyId;
    expect(bob.getActiveFamily()!.isUnusedDefault).toBe(true);

    // Automatic valid-code admission (no manual moderator approval click)
    const adopted = await bob.joinFamilyByInviteCode(aliceIdentity.inviteCode);

    expect(adopted.familyId).toBe(alice.getActiveFamily()!.familyId);
    expect(adopted.familyId).not.toBe(bobDefaultFamilyId);
    expect(adopted.authorityState).toBe('verified_current');
    expect(adopted.isUnusedDefault).toBe(false);

    // Old default family removed atomically; pendingAdoptions cleared; max 5 onboarding msgs
    expect(await bobStorage.getFamilyConfigById(bobDefaultFamilyId)).toBeNull();
    expect(await bobStorage.getPendingAdoptions()).toHaveLength(0);
    const bobGroupMsgs = await bobStorage.getMessages('global');
    expect(bobGroupMsgs).toHaveLength(5);
    expect(bobGroupMsgs.map((m) => m.content)).toEqual([
      'SecretFamilyHistoryLine-3',
      'SecretFamilyHistoryLine-4',
      'SecretFamilyHistoryLine-5',
      'SecretFamilyHistoryLine-6',
      'SecretFamilyHistoryLine-7',
    ]);
    expect(bobGroupMsgs.every((m) => m.isOnboardingContext === true)).toBe(true);

    // Rendezvous room was cleaned up after adoption completed
    expect(bob.hasActiveRendezvous()).toBe(false);

    // Live bidirectional Chitchatter ChatRoom group message delivery works after cutover
    const receivedByAlice: ChatMessage[] = [];
    alice.addEventListener('group_message_received', (e) => {
      receivedByAlice.push((e as CustomEvent<ChatMessage>).detail);
    });
    await bob.sendGroupMessage('global', 'Bob joined permanent Chitchatter room!');

    await vi.waitFor(() => {
      expect(
        receivedByAlice.some(
          (m) => m.content === 'Bob joined permanent Chitchatter room!'
        )
      ).toBe(true);
    });

    // Zero private keys, passphrases, or invite codes in diagnostics
    const allLogs = logLines.join('\n');
    expect(allLogs).not.toContain(aliceIdentity.inviteCode);
    expect(allLogs).not.toContain(aliceIdentity.secretKey);
    expect(allLogs).not.toContain(bobIdentity.secretKey);

    await alice.destroy();
    await bob.destroy();
  }, 20_000);

  it('aborts failed/unauthenticated onboarding cleanly, cleans rendezvous, and preserves existing active family', async () => {
    const hub = new InMemoryRoomHub();
    const { deriveInviteRendezvousId } = await import(
      '../../crypto/cryptoUtils.ts'
    );
    const aliceStorage = new StorageManager({
      idbFactory: makeIdb(),
    });
    const aliceIdentity = await createNewIdentity('Alice', 'Miller');

    const alice = new ChitchatterFamilyBridge({
      storageManager: aliceStorage,
      transportFactory: hub.createFactory('alice'),
      disableFileTransfer: true,
      autoListenInvite: false,
      onboardingTimeoutMs: 500,
    });
    await alice.init(aliceIdentity);

    const originalFam = alice.getActiveFamily()!;
    const missingCode = generateSharedInviteCode();
    const failedRendezvousId = await deriveInviteRendezvousId(missingCode);

    await expect(alice.joinFamilyByInviteCode(missingCode)).rejects.toThrow();

    expect(alice.hasActiveRendezvous()).toBe(false);
    expect(alice.getActiveRendezvousRoomId()).not.toBe(failedRendezvousId);
    expect(await aliceStorage.getPendingAdoptions()).toHaveLength(0);
    expect((await aliceStorage.getActiveFamilyConfig())?.familyId).toBe(
      originalFam.familyId
    );
    await alice.destroy();
  });

  it('rejects revoked and unauthorized (self-authorized candidate) device bindings on live peer sessions', async () => {
    const hub = new InMemoryRoomHub();
    const aliceStorage = new StorageManager({
      idbFactory: makeIdb(),
    });
    const bobStorage = new StorageManager({
      idbFactory: makeIdb(),
    });

    const aliceId = await createNewIdentity('Alice', 'Miller');
    const bobId = await createNewIdentity('Bob', 'Miller');

    const alice = new ChitchatterFamilyBridge({
      storageManager: aliceStorage,
      transportFactory: hub.createFactory('alice'),
      disableFileTransfer: true,
    });
    const bob = new ChitchatterFamilyBridge({
      storageManager: bobStorage,
      transportFactory: hub.createFactory('bob'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });

    await alice.init(aliceId);
    await bob.init(bobId);
    await bob.joinFamilyByInviteCode(aliceId.inviteCode);

    const verifiedFam = alice.getActiveFamily()!;
    const latestSnap = alice.getLatestSnapshot()!;

    // Test 1: Unauthorized replacement phone (selfAuthorized candidate not in RosterSnapshot) tries to join permanent room
    const cand = await prepareReplacementDeviceCandidate(bobId, [latestSnap]);
    const rogueStorage = new StorageManager({
      idbFactory: makeIdb(),
    });
    await rogueStorage.init();
    await rogueStorage.saveFamilyConfig(verifiedFam);
    await rogueStorage.saveRosterSnapshot(latestSnap);

    const rejectedEvents: Array<{ peerId: string; reason?: string }> = [];
    alice.addEventListener('peer_binding_rejected', (e) => {
      rejectedEvents.push(
        (e as CustomEvent<{ peerId: string; reason?: string }>).detail
      );
    });

    const rogue = new ChitchatterFamilyBridge({
      storageManager: rogueStorage,
      transportFactory: hub.createFactory('rogue'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });
    await rogue.init(cand.updatedIdentity);

    await vi.waitFor(() => {
      expect(rejectedEvents.length).toBeGreaterThanOrEqual(1);
    });

    // Alice never accepts rogue device or marks it connected under rogue deviceKeyId
    const aliceSessForBob = alice.getVerifiedPeerSession(bobId.memberId!);
    expect(aliceSessForBob?.deviceKeyId).toBe(bobId.deviceKeyId);

    // Test 2: Explicit moderator revocation snapshot drops Bob's live session & rejects future reconnect
    expect(alice.isConnected(bobId.memberId!)).toBe(true);
    const revokedSnap: RosterSnapshot = {
      ...latestSnap,
      epoch: latestSnap.epoch + 1,
      revokedKeyIds: [bobId.deviceKeyId!],
      devices: latestSnap.devices.map((d) =>
        d.deviceKeyId === bobId.deviceKeyId
          ? { ...d, status: 'revoked' as const, revokedAtEpoch: latestSnap.epoch + 1 }
          : d
      ),
    };
    const { signRosterSnapshotWithModeratorDevice } = await import(
      '../../crypto/cryptoUtils.ts'
    );
    const signedRevoke = signRosterSnapshotWithModeratorDevice(
      revokedSnap,
      aliceId
    );
    await alice.publishModeratorSnapshot(signedRevoke);
    expect(alice.isConnected(bobId.memberId!)).toBe(false);

    // Reconnecting with the revoked credential is rejected by Alice
    await bob.destroy();
    rejectedEvents.length = 0;
    const bobRevokedReconnect = new ChitchatterFamilyBridge({
      storageManager: bobStorage,
      transportFactory: hub.createFactory('bob-revoked'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });
    await bobRevokedReconnect.init(bobId);
    await vi.waitFor(() => {
      expect(
        rejectedEvents.some((ev) =>
          (ev.reason || '').toLowerCase().includes('revoked')
        )
      ).toBe(true);
    });
    expect(alice.isConnected(bobId.memberId!)).toBe(false);

    await rogue.destroy();
    await bobRevokedReconnect.destroy();
    await alice.destroy();
  }, 20_000);

  it('queues offline DMs exclusively on original sender (no 3rd-peer relay), deduplicates retries, and marks delivered ONLY after recipient storage commit ACK', async () => {
    const hub = new InMemoryRoomHub();
    const aliceStorage = new StorageManager({
      idbFactory: makeIdb(),
    });
    const bobStorage = new StorageManager({
      idbFactory: makeIdb(),
    });
    const carolStorage = new StorageManager({
      idbFactory: makeIdb(),
    });

    const aliceId = await createNewIdentity('Alice', 'Miller');
    const bobId = await createNewIdentity('Bob', 'Miller');
    const carolId = await createNewIdentity('Carol', 'Miller');

    const alice = new ChitchatterFamilyBridge({
      storageManager: aliceStorage,
      transportFactory: hub.createFactory('alice'),
      disableFileTransfer: true,
    });
    const bob = new ChitchatterFamilyBridge({
      storageManager: bobStorage,
      transportFactory: hub.createFactory('bob'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });
    const carol = new ChitchatterFamilyBridge({
      storageManager: carolStorage,
      transportFactory: hub.createFactory('carol'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });

    await alice.init(aliceId);
    await bob.init(bobId);
    await bob.joinFamilyByInviteCode(aliceId.inviteCode);
    await carol.init(carolId);
    await carol.joinFamilyByInviteCode(aliceId.inviteCode);

    // Bob goes offline while Carol remains online in the group
    await bob.destroy();

    const carolReceivedDms: ChatMessage[] = [];
    carol.addEventListener('direct_message_received', (e) => {
      carolReceivedDms.push((e as CustomEvent<ChatMessage>).detail);
    });

    const statusUpdates: Array<{ messageId: string; status: string }> = [];
    alice.onMessageStatusChange((u) => statusUpdates.push(u));

    // Alice sends 1:1 DM while Bob is offline
    const sentOffline = await alice.sendDirectMessage(
      bobId.memberId!,
      'Offline private note for Bob only'
    );
    expect(sentOffline.status).toBe('queued');
    expect(
      (await aliceStorage.getOfflineMessages(bobId.memberId!)).map((m) => m.id)
    ).toContain(sentOffline.id);

    // Carol (unrelated online device) MUST NEVER receive Bob's DM relay
    await new Promise((r) => setTimeout(r, 150));
    expect(carolReceivedDms).toHaveLength(0);

    // Bob reconnects later with persisted storage
    const bobReconnected = new ChitchatterFamilyBridge({
      storageManager: bobStorage,
      transportFactory: hub.createFactory('bob-re'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });
    const bobReceivedDms: ChatMessage[] = [];
    bobReconnected.addEventListener('direct_message_received', (e) => {
      bobReceivedDms.push((e as CustomEvent<ChatMessage>).detail);
    });

    await bobReconnected.init(bobId);

    // Wait for flush + Bob storage commit + signed dm.fc_ack back to Alice
    await vi.waitFor(
      async () => {
        const aliceMsgs = await aliceStorage.getMessages(bobId.memberId!);
        const bobMsgs = await bobStorage.getMessages(aliceId.memberId!);
        expect(bobMsgs.some((m) => m.id === sentOffline.id)).toBe(true);
        expect(
          aliceMsgs.find((m) => m.id === sentOffline.id)?.status
        ).toBe('delivered');
      },
      { timeout: 8_000 }
    );

    expect(await aliceStorage.getOfflineMessages(bobId.memberId!)).toHaveLength(0);
    expect(statusUpdates.some((u) => u.messageId === sentOffline.id && u.status === 'delivered')).toBe(true);
    expect(bobReceivedDms).toHaveLength(1);

    // Simulate duplicate retry delivery of same message id -> zero duplicate rows or events
    await (alice as unknown as { flushOfflineQueue: (id: string) => Promise<void> }).flushOfflineQueue(
      bobId.memberId!
    );
    await aliceStorage.enqueueOfflineMessage(sentOffline);
    await (alice as unknown as { flushOfflineQueue: (id: string) => Promise<void> }).flushOfflineQueue(
      bobId.memberId!
    );
    await new Promise((r) => setTimeout(r, 150));
    expect((await bobStorage.getMessages(aliceId.memberId!)).filter((m) => m.id === sentOffline.id)).toHaveLength(1);
    expect(bobReceivedDms).toHaveLength(1);

    await carol.destroy();
    await bobReconnected.destroy();
    await alice.destroy();
  }, 20_000);

  it('does not falsely acknowledge delivery or corrupt existing data if storage quota/write fails', async () => {
    const hub = new InMemoryRoomHub();
    const aliceStorage = new StorageManager({
      idbFactory: makeIdb(),
    });
    const bobStorage = new StorageManager({
      idbFactory: makeIdb(),
    });

    const aliceId = await createNewIdentity('Alice', 'Miller');
    const bobId = await createNewIdentity('Bob', 'Miller');

    const alice = new ChitchatterFamilyBridge({
      storageManager: aliceStorage,
      transportFactory: hub.createFactory('alice'),
      disableFileTransfer: true,
    });
    const bob = new ChitchatterFamilyBridge({
      storageManager: bobStorage,
      transportFactory: hub.createFactory('bob'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });

    await alice.init(aliceId);
    await bob.init(bobId);
    await bob.joinFamilyByInviteCode(aliceId.inviteCode);

    // Wait for permanent session binding on both sides
    await vi.waitFor(() => {
      expect(alice.isConnected(bobId.memberId!)).toBe(true);
      expect(bob.isConnected(aliceId.memberId!)).toBe(true);
    });

    // Save baseline message first
    await bobStorage.addMessage(aliceId.memberId!, {
      id: 'existing-safe-msg',
      chatId: aliceId.memberId!,
      senderId: aliceId.memberId!,
      senderName: 'Alice Miller',
      content: 'Existing persisted message',
      timestamp: Date.now(),
      status: 'delivered',
    });

    // Simulate QuotaExceededError on Bob's storage write
    const bridgeErrors: Array<{ context: string; name: string }> = [];
    bob.addEventListener('bridge_error', (e) => {
      bridgeErrors.push(
        (e as CustomEvent<{ context: string; name: string }>).detail
      );
    });
    const origAddMsg = bobStorage.addMessage.bind(bobStorage);
    vi.spyOn(bobStorage, 'addMessage').mockRejectedValueOnce(
      Object.assign(new Error('QuotaExceededError'), {
        name: 'QuotaExceededError',
      })
    );

    const dmSent = await alice.sendDirectMessage(
      bobId.memberId!,
      'Will fail Bob quota'
    );

    await vi.waitFor(() => {
      expect(
        bridgeErrors.some(
          (e) =>
            e.context === 'handleIncomingDirectEnvelope' &&
            e.name === 'QuotaExceededError'
        )
      ).toBe(true);
    });
    const aliceView = (await aliceStorage.getMessages(bobId.memberId!)).find(
      (m) => m.id === dmSent.id
    );
    // Alice MUST NOT mark 'delivered' because Bob did not commit to storage
    expect(aliceView?.status).not.toBe('delivered');
    // Bob's prior data remains intact
    const bobExisting = await bobStorage.getMessages(aliceId.memberId!);
    expect(bobExisting.some((m) => m.id === 'existing-safe-msg')).toBe(true);
    expect(bobExisting.some((m) => m.id === dmSent.id)).toBe(false);

    vi.restoreAllMocks();
    void origAddMsg;
    await bob.destroy();
    await alice.destroy();
  }, 20_000);

  it('supports divergent memberId !== identityHash across history, offline outbox migration, presence, unread, and member isolation', async () => {
    const hub = new InMemoryRoomHub();
    const aliceStorage = new StorageManager({ idbFactory: makeIdb() });
    const bobStorage = new StorageManager({ idbFactory: makeIdb() });
    await aliceStorage.init();
    await bobStorage.init();

    const baseAlice = await createNewIdentity('Alice', 'Miller');
    const baseBob = await createNewIdentity('Bob', 'Miller');
    const aliceId: UserIdentity = {
      ...baseAlice,
      identityHash: 'legacy-alice-hash',
      memberId: 'canonical-alice-member',
    };
    const bobId: UserIdentity = {
      ...baseBob,
      identityHash: 'legacy-bob-hash',
      memberId: 'canonical-bob-member',
    };
    const carolId = await createNewIdentity('Carol', 'Miller');

    // Pre-seed legacy pre-migration message & queued offline DM keyed under legacy-bob-hash
    await aliceStorage.addMessage('legacy-bob-hash', {
      id: 'pre-mig-dm-1',
      chatId: 'legacy-bob-hash',
      senderId: 'legacy-bob-hash',
      senderName: 'Bob Miller',
      content: 'Pre-migration hello',
      timestamp: 1000,
      lamportClock: 1,
      status: 'delivered',
    });
    await aliceStorage.enqueueOfflineMessage({
      id: 'pre-mig-q-1',
      chatId: 'legacy-bob-hash',
      senderId: 'legacy-alice-hash',
      senderName: 'Alice Miller',
      content: 'Pre-migration queued DM',
      timestamp: 1500,
      lamportClock: 2,
      status: 'queued',
    });
    await aliceStorage.addMessage('legacy-bob-hash', {
      id: 'pre-mig-q-1',
      chatId: 'legacy-bob-hash',
      senderId: 'legacy-alice-hash',
      senderName: 'Alice Miller',
      content: 'Pre-migration queued DM',
      timestamp: 1500,
      lamportClock: 2,
      status: 'queued',
    });

    const alice = new ChitchatterFamilyBridge({
      storageManager: aliceStorage,
      transportFactory: hub.createFactory('alice'),
      disableFileTransfer: true,
    });
    const bob = new ChitchatterFamilyBridge({
      storageManager: bobStorage,
      transportFactory: hub.createFactory('bob'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });

    await alice.init(aliceId);
    await alice.addMember({
      identityHash: 'legacy-bob-hash',
      memberId: 'canonical-bob-member',
      firstName: 'Bob',
      lastName: 'Miller',
      publicKey: bobId.publicKey,
      inviteCode: bobId.inviteCode,
      addedAt: 900,
    });
    await alice.addMember({
      identityHash: carolId.identityHash,
      memberId: carolId.memberId,
      firstName: 'Carol',
      lastName: 'Miller',
      publicKey: carolId.publicKey,
      inviteCode: carolId.inviteCode,
      addedAt: 900,
    });

    await bob.init(bobId);
    await bob.joinFamilyByInviteCode(aliceId.inviteCode);

    await vi.waitFor(async () => {
      const bobReceived = await bob.getConversationMessages(aliceId.identityHash);
      expect(bobReceived.some((m) => m.id === 'pre-mig-q-1')).toBe(true);
      const aliceMsgs = await alice.getConversationMessages('legacy-bob-hash');
      expect(aliceMsgs.find((m) => m.id === 'pre-mig-q-1')?.status).toBe('delivered');
    }, { timeout: 8_000 });

    // Both legacy identityHash and canonical memberId work identically for Alice & Bob
    expect(alice.isSameMember('legacy-alice-hash', 'canonical-alice-member')).toBe(true);
    expect(alice.isSameMember('legacy-bob-hash', 'canonical-bob-member')).toBe(true);
    expect(alice.isSameMember('legacy-bob-hash', carolId.memberId!)).toBe(false);
    expect(alice.isSelfId('legacy-alice-hash')).toBe(true);
    expect(alice.isSelfId('canonical-alice-member')).toBe(true);
    expect(alice.isSelfId('legacy-bob-hash')).toBe(false);
    expect(alice.isConnected('legacy-bob-hash')).toBe(true);
    expect(alice.isConnected('canonical-bob-member')).toBe(true);
    expect(alice.getPresence('legacy-bob-hash')).toBe('online');
    expect(alice.getPresence('canonical-bob-member')).toBe('online');
    expect(alice.getPresence(carolId.memberId!)).toBe('offline');

    const byLegacy = await alice.getConversationMessages('legacy-bob-hash');
    const byCanonical = await alice.getConversationMessages('canonical-bob-member');
    expect(byLegacy.map((m) => m.id)).toEqual(['pre-mig-dm-1', 'pre-mig-q-1']);
    expect(byCanonical.map((m) => m.id)).toEqual(['pre-mig-dm-1', 'pre-mig-q-1']);

    await bob.destroy();
    await alice.destroy();
  }, 20_000);

  it('executes authenticated 1:1 audio/video call signaling scoped strictly to target peer, handles reject/disconnect/mute/video, and never fake-connects', async () => {
    const hub = new InMemoryRoomHub();
    const alice = new ChitchatterFamilyBridge({
      storageManager: new StorageManager({ idbFactory: makeIdb() }),
      transportFactory: hub.createFactory('alice'),
      disableFileTransfer: true,
    });
    const bob = new ChitchatterFamilyBridge({
      storageManager: new StorageManager({ idbFactory: makeIdb() }),
      transportFactory: hub.createFactory('bob'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });
    const carol = new ChitchatterFamilyBridge({
      storageManager: new StorageManager({ idbFactory: makeIdb() }),
      transportFactory: hub.createFactory('carol'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });

    const aliceId = await createNewIdentity('Alice', 'Miller');
    const bobId = await createNewIdentity('Bob', 'Miller');
    const carolId = await createNewIdentity('Carol', 'Miller');

    await alice.init(aliceId);
    await bob.init(bobId);
    await bob.joinFamilyByInviteCode(aliceId.inviteCode);
    await carol.init(carolId);
    await carol.joinFamilyByInviteCode(aliceId.inviteCode);

    const makeFakeStream = (hasVideo: boolean) => {
      const audioTrack = { kind: 'audio', enabled: true, stop: vi.fn() };
      const tracks = hasVideo
        ? [audioTrack, { kind: 'video', enabled: true, stop: vi.fn() }]
        : [audioTrack];
      return {
        getTracks: () => tracks,
        getAudioTracks: () => [audioTrack],
        getVideoTracks: () => (hasVideo ? [tracks[1]] : []),
      } as unknown as MediaStream;
    };

    const carolCalls: ActiveCallSession[] = [];
    carol.onIncomingCall((c) => carolCalls.push(c));

    const bobIncoming: ActiveCallSession[] = [];
    bob.onIncomingCall((c) => bobIncoming.push(c));

    // Offline peer fails immediately with 'failed' state (no setTimeout fake connection)
    const aliceStates: ActiveCallSession[] = [];
    alice.onCallStateChange((c) => aliceStates.push(c));
    await expect(
      alice.startCall('non-existent-offline-peer', 'audio', makeFakeStream(false))
    ).rejects.toThrow();
    expect(aliceStates.some((s) => s.state === 'failed')).toBe(true);
    expect(aliceStates.some((s) => s.state === 'connected')).toBe(false);

    // Real outgoing video call Alice -> Bob (Carol receives ZERO invites or streams)
    const aliceStream = makeFakeStream(true);
    const bobStream = makeFakeStream(true);
    const outCall = await alice.startCall(bobId.memberId!, 'video', aliceStream);
    expect(outCall.state).toBe('ringing_outgoing');

    await vi.waitFor(() => {
      expect(bobIncoming.length).toBe(1);
    });
    expect(carolCalls).toHaveLength(0);

    await bob.acceptCall(bobIncoming[0].callId, bobStream);

    await vi.waitFor(() => {
      expect(alice.getActiveCall()?.state).toBe('connected');
      expect(bob.getActiveCall()?.state).toBe('connected');
    });

    // Verify all addStream calls targeted ONLY the specific peer transport id (no broadcast)
    expect(hub.streamDeliveries.length).toBe(2);
    expect(hub.streamDeliveries.every((d) => Boolean(d.target))).toBe(true);

    // Mute and video toggles mutate real track flags
    expect(alice.toggleMute()).toBe(true);
    expect(aliceStream.getAudioTracks()[0].enabled).toBe(false);
    expect(alice.toggleVideo()).toBe(false);
    expect(aliceStream.getVideoTracks()[0].enabled).toBe(false);

    // Mutual hangup cleans up both peers
    await alice.endCall();
    await vi.waitFor(() => {
      expect(alice.getActiveCall()).toBeNull();
      expect(bob.getActiveCall()).toBeNull();
    });
    expect(aliceStream.getAudioTracks()[0].stop).toHaveBeenCalled();
    expect(bobStream.getAudioTracks()[0].stop).toHaveBeenCalled();

    // Decline path test
    const bobIncoming2: ActiveCallSession[] = [];
    bob.onIncomingCall((c) => bobIncoming2.push(c));
    aliceStates.length = 0;
    await alice.startCall(bobId.memberId!, 'audio', makeFakeStream(false));
    await vi.waitFor(() => expect(bobIncoming2).toHaveLength(1));
    await bob.rejectCall(bobIncoming2[0].callId, 'Busy right now');
    await vi.waitFor(() => {
      expect(alice.getActiveCall()).toBeNull();
      expect(aliceStates.some((s) => s.state === 'rejected')).toBe(true);
    });

    await carol.destroy();
    await bob.destroy();
    await alice.destroy();
  }, 20_000);

  it('auto-uppercases typed/pasted A-Z letters, formats 5 blocks of 4, rejects invalid chars without stripping, and rotates legacy stored codes on init', async () => {
    const codes = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const code = generateSharedInviteCode();
      expect(validateSharedInviteCode(code)).toBe(true);
      expect(code).toMatch(/^[A-Z]{4}(?:-[A-Z]{4}){4}$/);
      codes.add(code);
    }
    expect(codes.size).toBe(20);

    // Auto-uppercases typed/pasted lowercase letters and groups into 5 blocks of 4
    expect(formatInviteInputWithStage2Rules('abcdefghijklmnopqrst')).toBe(
      'ABCD-EFGH-IJKL-MNOP-QRST'
    );
    expect(formatInviteInputWithStage2Rules('AbCdEfGhIjKlMnOpQrSt')).toBe(
      'ABCD-EFGH-IJKL-MNOP-QRST'
    );
    expect(formatInviteInputWithStage2Rules('abcd-efghi')).toBe(
      'ABCD-EFGH-I'
    );

    // Rejects legacy 16-char codes, digits, spaces, and symbols without stripping them into valid codes
    expect(validateSharedInviteCode('K7#m-Q2v!-R@9t-L4$x')).toBe(false);
    const withSpace = formatInviteInputWithStage2Rules('abcd efgh ijkl mnop qrst');
    expect(withSpace).toBe('ABCD EFGH IJKL MNOP QRST');
    expect(validateSharedInviteCode(withSpace)).toBe(false);

    const withDigit = formatInviteInputWithStage2Rules('ABCD-EFGH-IJKL-MNOP-QRS1');
    expect(withDigit).toBe('ABCD-EFGH-IJKL-MNOP-QRS1');
    expect(validateSharedInviteCode(withDigit)).toBe(false);

    const withSymbol = formatInviteInputWithStage2Rules('ABCD-EFGH-IJKL-MNOP-QR$T');
    expect(withSymbol).toBe('ABCD-EFGH-IJKL-MNOP-QR$T');
    expect(validateSharedInviteCode(withSymbol)).toBe(false);

    // Legacy stored invite code in identity & activeFamily rotates automatically on init
    const hub = new InMemoryRoomHub();
    const storage = new StorageManager({ idbFactory: makeIdb() });
    await storage.init();

    const baseId = await createNewIdentity('Clara', 'Miller');
    const legacyId: UserIdentity = {
      ...baseId,
      inviteCode: 'K7#m-Q2v!-R@9t-L4$x',
    };
    const savedIdentities: UserIdentity[] = [];

    const bridgeSeed = new ChitchatterFamilyBridge({
      storageManager: storage,
      transportFactory: hub.createFactory('clara-seed'),
      disableFileTransfer: true,
    });
    await bridgeSeed.init(baseId);
    const existingFam = (await storage.getActiveFamilyConfig())!;
    await storage.saveFamilyConfig({
      ...existingFam,
      inviteCode: 'K7#m-Q2v!-R@9t-L4$x',
    });
    await bridgeSeed.destroy();

    const bridge = new ChitchatterFamilyBridge({
      storageManager: storage,
      transportFactory: hub.createFactory('clara-upgrade'),
      disableFileTransfer: true,
      saveIdentityFn: (id) => savedIdentities.push(id),
    });
    await bridge.init(legacyId);

    const activeFam = bridge.getActiveFamily()!;
    expect(validateSharedInviteCode(activeFam.inviteCode)).toBe(true);
    expect(activeFam.inviteCode).not.toBe('K7#m-Q2v!-R@9t-L4$x');
    expect(savedIdentities.at(-1)?.inviteCode).toBe(activeFam.inviteCode);
    await bridge.destroy();
  });

  it('syncs profile picture and name once per update, ACKs to prevent resend across reconnects, and never embeds avatars in chat messages', async () => {
    const hub = new InMemoryRoomHub();
    const aliceStorage = new StorageManager({ idbFactory: makeIdb() });
    const bobIdb = makeIdb();
    const bobStorage = new StorageManager({ idbFactory: bobIdb });

    const aliceIdentity = await createNewIdentity('Alice', 'Miller');
    const bobIdentity = await createNewIdentity('Bob', 'Miller');

    let aliceSentProfileFrames = 0;
    const wirePayloads: unknown[] = [];

    const makeCountingFactory = (prefix: string, countProfileSends: boolean) => {
      const inner = hub.createFactory(prefix);
      return (config: RoomConfig, roomId: string) => {
        const transport = inner(config, roomId);
        const origMakeAction = transport.makeAction.bind(transport);
        transport.makeAction = ((
          peerAction: Parameters<typeof origMakeAction>[0],
          namespace: Parameters<typeof origMakeAction>[1]
        ) => {
          const [send, ...rest] = origMakeAction(peerAction, namespace);
          const wrappedSend = (async (data: unknown, targetPeers?: unknown) => {
            wirePayloads.push({ peerAction, namespace, data });
            if (countProfileSends && String(peerAction) === 'fc_prof') {
              const wire = data as { type?: string };
              if (wire?.type === 'profile_update') {
                aliceSentProfileFrames += 1;
              }
            }
            return send(data as never, targetPeers as never);
          }) as typeof send;
          return [wrappedSend, ...rest] as ReturnType<typeof origMakeAction>;
        }) as typeof transport.makeAction;
        return transport;
      };
    };

    const alice = new ChitchatterFamilyBridge({
      storageManager: aliceStorage,
      transportFactory: makeCountingFactory('alice-prof', true),
      disableFileTransfer: true,
    });
    await alice.init(aliceIdentity);

    let bob = new ChitchatterFamilyBridge({
      storageManager: bobStorage,
      transportFactory: makeCountingFactory('bob-prof', false),
      disableFileTransfer: true,
      autoListenInvite: false,
      onboardingTimeoutMs: 6_000,
    });
    await bob.init(bobIdentity);

    await bob.joinFamilyByInviteCode(aliceIdentity.inviteCode);

    const avatar1 = 'data:image/jpeg;base64,AAAA1111';
    const updatedAlice = await alice.updateOwnProfile({ avatarDataUrl: avatar1 });
    expect(updatedAlice.avatarDataUrl).toBe(avatar1);

    await vi.waitFor(async () => {
      const aliceContactOnBob = bob
        .getMembers()
        .find((m) => m.memberId === aliceIdentity.memberId);
      expect(aliceContactOnBob?.avatarDataUrl).toBe(avatar1);
    });
    expect(aliceSentProfileFrames).toBe(1);

    // Sending direct and group messages must never attach avatarDataUrl
    wirePayloads.length = 0;
    await alice.sendGroupMessage('global', 'Hello group without avatar');
    await alice.sendDirectMessage(bobIdentity.memberId!, 'Hello Bob without avatar');
    const serializedPayloads = JSON.stringify(wirePayloads);
    expect(serializedPayloads).not.toContain(avatar1);
    expect(aliceSentProfileFrames).toBe(1);

    // Reconnecting Bob must NOT cause Alice to resend the already-ACKed avatar
    await bob.destroy();
    const bobStorage2 = new StorageManager({ idbFactory: bobIdb });
    const latestBobId = { ...bobIdentity, familyId: bob.getActiveFamily()!.familyId };
    bob = new ChitchatterFamilyBridge({
      storageManager: bobStorage2,
      transportFactory: makeCountingFactory('bob-prof-2', false),
      disableFileTransfer: true,
      autoListenInvite: false,
      onboardingTimeoutMs: 6_000,
    });
    await bob.init(latestBobId);

    await vi.waitFor(() => {
      expect(alice.getPresence(bobIdentity.memberId!)).toBe('online');
    });
    // Give peer binding finalization a tick to settle
    await new Promise((r) => setTimeout(r, 150));
    expect(aliceSentProfileFrames).toBe(1);

    // Updating Alice's picture/name sends the new profile update exactly once more
    const avatar2 = 'data:image/jpeg;base64,BBBB2222';
    await alice.updateOwnProfile({
      firstName: 'Alicia',
      avatarDataUrl: avatar2,
    });

    await vi.waitFor(() => {
      const aliceContactOnBob = bob
        .getMembers()
        .find((m) => m.memberId === aliceIdentity.memberId);
      expect(aliceContactOnBob?.avatarDataUrl).toBe(avatar2);
      expect(aliceContactOnBob?.firstName).toBe('Alicia');
    });
    expect(aliceSentProfileFrames).toBe(2);

    await bob.destroy();
    await alice.destroy();
  }, 20_000);

  it('resets active family after deleting last contact so new 20-digit invite auto-joins, while populated family requires explicit switch confirmation', async () => {
    const hub = new InMemoryRoomHub();
    const aliceStorage = new StorageManager({ idbFactory: makeIdb() });
    const bobStorage = new StorageManager({ idbFactory: makeIdb() });
    const carolStorage = new StorageManager({ idbFactory: makeIdb() });

    const aliceId = await createNewIdentity('Alice', 'Miller');
    const bobId = await createNewIdentity('Bob', 'Miller');
    const carolId = await createNewIdentity('Carol', 'Miller');

    const alice = new ChitchatterFamilyBridge({
      storageManager: aliceStorage,
      transportFactory: hub.createFactory('alice'),
      disableFileTransfer: true,
    });
    const bob = new ChitchatterFamilyBridge({
      storageManager: bobStorage,
      transportFactory: hub.createFactory('bob'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });
    const carol = new ChitchatterFamilyBridge({
      storageManager: carolStorage,
      transportFactory: hub.createFactory('carol'),
      disableFileTransfer: true,
    });

    await alice.init(aliceId);
    await bob.init(bobId);
    await carol.init(carolId);

    // 1. Bob joins Alice's family (Bob now has Alice in contacts)
    await bob.joinFamilyByInviteCode(aliceId.inviteCode);
    expect(bob.hasOtherFamilyMembers()).toBe(true);
    expect(bob.getActiveFamily()?.isUnusedDefault).toBe(false);

    // 2. While Alice is still in Bob's list, joining Carol's invite throws ActiveVerifiedFamilyOverwriteError
    await expect(
      bob.joinFamilyByInviteCode(carolId.inviteCode)
    ).rejects.toBeInstanceOf(ActiveVerifiedFamilyOverwriteError);

    // 3. Delete Bob's only contact (Alice) -> resets active family to isUnusedDefault: true
    await bob.removeMember(aliceId.memberId!);
    expect(bob.hasOtherFamilyMembers()).toBe(false);
    expect(bob.getActiveFamily()?.isUnusedDefault).toBe(true);

    // 4. Bob can now join Carol's new 20-digit invite automatically with zero error
    const joinedCarol = await bob.joinFamilyByInviteCode(carolId.inviteCode);
    expect(joinedCarol.familyId).toBe(carol.getActiveFamily()!.familyId);
    expect(bob.hasOtherFamilyMembers()).toBe(true);

    // 5. Simulate legacy pre-fix state: empty contacts list with stale isUnusedDefault: false still auto-allows
    await bobStorage.removeContact(carolId.memberId!);
    await bobStorage.removeContact(carolId.identityHash);
    await bob.destroy();
    const bobLegacyReinit = new ChitchatterFamilyBridge({
      storageManager: bobStorage,
      transportFactory: hub.createFactory('bob-legacy-empty'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });
    await bobLegacyReinit.init(bobId);
    expect(bobLegacyReinit.hasOtherFamilyMembers()).toBe(false);
    expect(bobLegacyReinit.getActiveFamily()?.isUnusedDefault).toBe(false);
    const rejoinedAlice = await bobLegacyReinit.joinFamilyByInviteCode(aliceId.inviteCode);
    expect(rejoinedAlice.familyId).toBe(alice.getActiveFamily()!.familyId);
    expect(bobLegacyReinit.hasOtherFamilyMembers()).toBe(true);

    // Explicitly test allowOverwriteActiveFamily: true when populated
    const staleFam = bobLegacyReinit.getActiveFamily()!;
    const switchedToCarol = await bobLegacyReinit.joinFamilyByInviteCode(carolId.inviteCode, {
      allowOverwriteActiveFamily: true,
    });
    expect(switchedToCarol.familyId).toBe(carol.getActiveFamily()!.familyId);
    expect(switchedToCarol.familyId).not.toBe(staleFam.familyId);

    await bobLegacyReinit.destroy();
    await carol.destroy();
    await alice.destroy();
  }, 20_000);

  it('transfers E2EE chunked image & file attachments into recipient IndexedDB mediaBlobs and flips call camera tracks', async () => {
    const hub = new InMemoryRoomHub();
    const aliceStorage = new StorageManager({ idbFactory: makeIdb() });
    const bobStorage = new StorageManager({ idbFactory: makeIdb() });

    const aliceId = await createNewIdentity('Alice', 'Miller');
    const bobId = await createNewIdentity('Bob', 'Miller');

    const alice = new ChitchatterFamilyBridge({
      storageManager: aliceStorage,
      transportFactory: hub.createFactory('alice-att'),
      disableFileTransfer: true,
    });
    const bob = new ChitchatterFamilyBridge({
      storageManager: bobStorage,
      transportFactory: hub.createFactory('bob-att'),
      disableFileTransfer: true,
      autoListenInvite: false,
    });

    await alice.init(aliceId);
    await bob.init(bobId);
    await bob.joinFamilyByInviteCode(aliceId.inviteCode);

    // 1. Group encrypted image transfer
    const bobGroupMsgs: ChatMessage[] = [];
    bob.addEventListener('group_message_received', (e) => {
      bobGroupMsgs.push((e as CustomEvent<ChatMessage>).detail);
    });

    const imageBytes = new Uint8Array(70_000);
    for (let i = 0; i < imageBytes.length; i += 1) {
      imageBytes[i] = (i * 31) % 251;
    }
    const fakePhoto = new File([imageBytes], 'dinner.jpg', { type: 'image/jpeg' });

    const sentGroupAtt = await alice.sendGroupAttachment(
      'global',
      fakePhoto,
      { thumbnailDataUrl: 'data:image/jpeg;base64,/9j/4AAQ' }
    );
    expect(sentGroupAtt.mediaType).toBe('image');
    expect(sentGroupAtt.attachmentId).toBeTruthy();

    await vi.waitFor(async () => {
      const stored = await bobStorage.getMediaBlob(sentGroupAtt.attachmentId!);
      expect(stored).not.toBeNull();
      expect(stored!.fileSize).toBe(imageBytes.length);
      const receivedBytes = new Uint8Array(await stored!.blob.arrayBuffer());
      expect(receivedBytes[0]).toBe(imageBytes[0]);
      expect(receivedBytes[69_999]).toBe(imageBytes[69_999]);
    }, { timeout: 10_000 });

    // 2. Private 1:1 encrypted document transfer
    const fileBytes = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
    const fakePdf = new File([fileBytes], 'recipe.pdf', { type: 'application/pdf' });
    const sentDmAtt = await bob.sendDirectAttachment(aliceId.memberId!, fakePdf);

    await vi.waitFor(async () => {
      const stored = await aliceStorage.getMediaBlob(sentDmAtt.attachmentId!);
      expect(stored).not.toBeNull();
      expect(stored!.fileName).toBe('recipe.pdf');
      expect(stored!.mimeType).toBe('application/pdf');
      expect(new Uint8Array(await stored!.blob.arrayBuffer())).toEqual(fileBytes);
    }, { timeout: 10_000 });

    // 3. Camera flip swaps active video track via transport.replaceTrack & navigator.mediaDevices
    const oldVideoStop = vi.fn();
    const oldVideoTrack = { kind: 'video', enabled: true, stop: oldVideoStop } as unknown as MediaStreamTrack;
    const audioTrack = { kind: 'audio', enabled: true, stop: vi.fn() } as unknown as MediaStreamTrack;
    const rearVideoTrack = { kind: 'video', enabled: true, stop: vi.fn() } as unknown as MediaStreamTrack;

    let activeVideoTrack = oldVideoTrack;
    const localStream = {
      getTracks: () => [audioTrack, activeVideoTrack],
      getAudioTracks: () => [audioTrack],
      getVideoTracks: () => [activeVideoTrack],
      removeTrack: vi.fn((t: MediaStreamTrack) => {
        if (t === activeVideoTrack) activeVideoTrack = rearVideoTrack;
      }),
      addTrack: vi.fn((t: MediaStreamTrack) => {
        activeVideoTrack = t;
      }),
    } as unknown as MediaStream;

    const getUserMediaMock = vi.fn().mockResolvedValue({
      getVideoTracks: () => [rearVideoTrack],
      getTracks: () => [rearVideoTrack],
    });
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: getUserMediaMock,
        enumerateDevices: vi.fn().mockResolvedValue([]),
      },
    });

    const bobIncoming: ActiveCallSession[] = [];
    bob.onIncomingCall((c) => bobIncoming.push(c));

    await alice.startCall(bobId.memberId!, 'video', localStream);
    await vi.waitFor(() => expect(bobIncoming).toHaveLength(1));
    await bob.acceptCall(bobIncoming[0].callId, {
      getTracks: () => [{ kind: 'audio', enabled: true, stop: vi.fn() }],
      getAudioTracks: () => [{ kind: 'audio', enabled: true, stop: vi.fn() }],
      getVideoTracks: () => [],
    } as unknown as MediaStream);

    await vi.waitFor(() => expect(alice.getActiveCall()?.state).toBe('connected'));

    const nextFacing = await alice.switchCamera();
    expect(nextFacing).toBe('environment');
    expect(getUserMediaMock).toHaveBeenCalledWith({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
    expect(oldVideoStop).toHaveBeenCalled();

    await alice.endCall();
    await bob.destroy();
    await alice.destroy();
  }, 20_000);
});
