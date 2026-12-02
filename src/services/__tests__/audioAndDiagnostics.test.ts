/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  DEFAULT_AUDIO_SETTINGS,
  applyCallAudioVolumeToElement,
  getAudioSettings,
  reloadAudioSettingsFromStorage,
  subscribeAudioSettings,
  triggerIncomingMessageVibration,
  triggerNotificationVibration,
  triggerRingVibrationPulse,
  updateAudioSettings,
} from '../audioSettings.ts';
import {
  SOUND_SETTINGS,
  computeScaledSoundVolume,
  disposeAudioEngine,
  playMessage,
  playNotification,
} from '../soundEffects.ts';
import {
  disposeIncomingCallRingtone,
  silenceIncomingCallRingtone,
  syncIncomingCallRingtone,
} from '../incomingCallRingtone.ts';
import { InMemoryIdbFactory } from '../../storage/__tests__/inMemoryIdb.ts';
import { StorageManager } from '../../storage/indexedDB.ts';
import { createNewIdentity } from '../../crypto/cryptoUtils.ts';
import { ChitchatterFamilyBridge } from '../../networking/chitchatterFamilyBridge.ts';
import { createInMemoryNetwork, InMemoryTransport } from 'core/transport/InMemoryTransport';
import { RoomConfig } from 'core/transport/TrysteroTransport';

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

class MockAudioParam {
  setValueAtTime = vi.fn();
  linearRampToValueAtTime = vi.fn();
  exponentialRampToValueAtTime = vi.fn();
  value = 0;
}

class MockAudioNode {
  connect = vi.fn((dest: unknown) => dest);
  disconnect = vi.fn();
}

class MockAudioContext {
  state: AudioContextState = 'running';
  currentTime = 1;
  destination = new MockAudioNode();
  createdOscillators: Array<{
    type: OscillatorType;
    frequency: MockAudioParam;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    gainValueArgs: number[];
  }> = [];

  resume = vi.fn(async () => {
    this.state = 'running';
  });
  close = vi.fn(async () => {
    this.state = 'closed';
  });

  createBiquadFilter() {
    const node = new MockAudioNode() as MockAudioNode & {
      type: BiquadFilterType;
      frequency: MockAudioParam;
    };
    node.type = 'lowpass';
    node.frequency = new MockAudioParam();
    return node;
  }

  createGain() {
    const node = new MockAudioNode() as MockAudioNode & { gain: MockAudioParam };
    node.gain = new MockAudioParam();
    return node;
  }

  createOscillator() {
    const frequency = new MockAudioParam();
    const osc = {
      type: 'sine' as OscillatorType,
      frequency,
      connect: vi.fn((gainNode: { gain?: MockAudioParam }) => {
        if (gainNode?.gain) {
          oscEntry.gainNode = gainNode.gain;
        }
        return gainNode;
      }),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null as null | (() => void),
    };
    const oscEntry = {
      type: 'sine' as OscillatorType,
      frequency,
      start: osc.start,
      stop: osc.stop,
      gainNode: null as MockAudioParam | null,
      get gainValueArgs() {
        return this.gainNode
          ? this.gainNode.linearRampToValueAtTime.mock.calls.map((c) => Number(c[0]))
          : [];
      },
    };
    this.createdOscillators.push(oscEntry);
    return osc;
  }
}

describe('Audio Settings, Sound Synthesis & Vibration Routing', () => {
  let vibrateMock: ReturnType<typeof vi.fn>;
  let mockAudioCtx: MockAudioContext;

  beforeEach(() => {
    vi.stubGlobal('localStorage', makeMemoryStorage());
    vibrateMock = vi.fn(() => true);
    vi.stubGlobal('navigator', { vibrate: vibrateMock, onLine: true });
    mockAudioCtx = new MockAudioContext();
    vi.stubGlobal('window', {
      AudioContext: function AudioContextCtor() {
        return mockAudioCtx;
      },
      navigator: { vibrate: vibrateMock, onLine: true },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: vi.fn() });

    disposeIncomingCallRingtone();
    disposeAudioEngine();
    localStorage.clear();
    reloadAudioSettingsFromStorage();
    vibrateMock.mockClear();
  });

  afterEach(() => {
    disposeIncomingCallRingtone();
    disposeAudioEngine();
    vi.unstubAllGlobals();
  });

  it('persists defaults, clamps volumes cleanly, and notifies subscribers', () => {
    expect(getAudioSettings()).toEqual(DEFAULT_AUDIO_SETTINGS);

    const updates: Array<{ notificationsVolume: number; callsVolume: number; vibrateOnly: boolean }> =
      [];
    const unsub = subscribeAudioSettings((s) => updates.push(s));

    const updated = updateAudioSettings({
      notificationsVolume: 145,
      callsVolume: -15,
      vibrateOnly: true,
    });
    expect(updated).toEqual({
      notificationsVolume: 100,
      callsVolume: 0,
      vibrateOnly: true,
    });
    expect(updates).toHaveLength(1);

    const reloaded = reloadAudioSettingsFromStorage();
    expect(reloaded).toEqual(updated);
    unsub();
  });

  it('never vibrates when Vibrate Only is off, and vibrates only when turned on', () => {
    updateAudioSettings({ vibrateOnly: false });
    expect(triggerNotificationVibration()).toBe(false);
    expect(triggerIncomingMessageVibration()).toBe(false);
    expect(triggerRingVibrationPulse()).toBe(false);
    expect(vibrateMock).not.toHaveBeenCalled();

    updateAudioSettings({ vibrateOnly: true });
    expect(triggerNotificationVibration()).toBe(true);
    expect(triggerIncomingMessageVibration()).toBe(true);
    expect(triggerRingVibrationPulse()).toBe(true);
    expect(vibrateMock).toHaveBeenCalledTimes(3);
  });

  it('scales Web Audio chime and chirp volumes and silences them under Vibrate Only', () => {
    expect(computeScaledSoundVolume(SOUND_SETTINGS.chime.volume, 100, false)).toBe(25);
    expect(computeScaledSoundVolume(SOUND_SETTINGS.chime.volume, 50, false)).toBe(12.5);
    expect(computeScaledSoundVolume(SOUND_SETTINGS.chime.volume, 80, true)).toBe(0);

    // Notifications at 50%: C5-E5-G5 plays 3 oscillators
    updateAudioSettings({ notificationsVolume: 50, vibrateOnly: false });
    playNotification();
    expect(mockAudioCtx.createdOscillators).toHaveLength(3);
    expect(mockAudioCtx.createdOscillators[0].gainValueArgs[0]).toBeCloseTo(
      (0.28 * 12.5) / 100,
      5
    );
    expect(vibrateMock).not.toHaveBeenCalled();

    // Message chirp at 50%: 1 upward-gliding oscillator
    playMessage('sent');
    expect(mockAudioCtx.createdOscillators).toHaveLength(4);

    // Enable Vibrate Only: no new oscillators; received message/notification triggers vibrate, sent never vibrates
    updateAudioSettings({ vibrateOnly: true });
    playNotification();
    expect(mockAudioCtx.createdOscillators).toHaveLength(4);
    expect(vibrateMock).toHaveBeenCalledTimes(1);

    playMessage('sent');
    expect(mockAudioCtx.createdOscillators).toHaveLength(4);
    expect(vibrateMock).toHaveBeenCalledTimes(1);

    playMessage('received');
    expect(mockAudioCtx.createdOscillators).toHaveLength(4);
    expect(vibrateMock).toHaveBeenCalledTimes(2);
  });

  it('keeps answered Voice & Video Call audio active at callsVolume even in Vibrate Only mode', () => {
    updateAudioSettings({ callsVolume: 45, vibrateOnly: true });
    const fakeMediaEl = { volume: 1, muted: false } as unknown as HTMLMediaElement;
    applyCallAudioVolumeToElement(fakeMediaEl);
    expect(fakeMediaEl.volume).toBeCloseTo(0.45, 5);
    expect(fakeMediaEl.muted).toBe(false);

    updateAudioSettings({ callsVolume: 0, vibrateOnly: false });
    applyCallAudioVolumeToElement(fakeMediaEl);
    expect(fakeMediaEl.volume).toBe(0);
    expect(fakeMediaEl.muted).toBe(true);
  });

  it('silences ringtone audio & triggers vibration when Vibrate Only is on during ringing', () => {
    updateAudioSettings({ callsVolume: 80, vibrateOnly: true });
    syncIncomingCallRingtone({
      callId: 'call-1',
      direction: 'incoming',
      state: 'ringing_incoming',
    });

    expect(mockAudioCtx.createdOscillators).toHaveLength(0);
    expect(vibrateMock).toHaveBeenCalled();

    silenceIncomingCallRingtone('call-1');
    expect(vibrateMock).toHaveBeenLastCalledWith(0);
  });

  it('plays identical chime ringtone for outgoing and incoming calls and keeps outgoing silent without vibrating in Vibrate Only mode', () => {
    updateAudioSettings({ callsVolume: 75, vibrateOnly: false });

    syncIncomingCallRingtone({
      callId: 'call-out-1',
      direction: 'outgoing',
      state: 'ringing_outgoing',
    });
    expect(mockAudioCtx.createdOscillators).toHaveLength(3);
    expect(vibrateMock).not.toHaveBeenCalled();

    // Switching live to Vibrate Only stops outgoing audio without triggering ring vibration
    updateAudioSettings({ vibrateOnly: true });
    expect(vibrateMock).not.toHaveBeenCalled();
    silenceIncomingCallRingtone('call-out-1');

    // Outgoing and incoming calls generate the exact same 3-note chime oscillators
    updateAudioSettings({ callsVolume: 75, vibrateOnly: false });
    syncIncomingCallRingtone({
      callId: 'call-out-2',
      direction: 'outgoing',
      state: 'ringing_outgoing',
    });
    expect(mockAudioCtx.createdOscillators).toHaveLength(6);
    syncIncomingCallRingtone({
      callId: 'call-out-2',
      direction: 'outgoing',
      state: 'connected',
    });

    syncIncomingCallRingtone({
      callId: 'call-in-1',
      direction: 'incoming',
      state: 'ringing_incoming',
    });
    expect(mockAudioCtx.createdOscillators).toHaveLength(9);
    expect(
      mockAudioCtx.createdOscillators.slice(3, 6).map((o) => o.frequency.value)
    ).toEqual(
      mockAudioCtx.createdOscillators.slice(6, 9).map((o) => o.frequency.value)
    );
    silenceIncomingCallRingtone('call-in-1');
  });
});

describe('Live P2P Network Diagnostics Snapshot', () => {
  it('tracks live Discovery, Group Mesh, and WebRTC states across bridge lifecycle', async () => {
    const idb = new InMemoryIdbFactory().createFactory();
    const storage = new StorageManager({ idbFactory: idb });
    await storage.init();

    const networks = new Map<string, ReturnType<typeof createInMemoryNetwork>>();
    let peerSeq = 0;
    const transportFactory = (_config: RoomConfig, roomId: string) => {
      let net = networks.get(roomId);
      if (!net) {
        net = createInMemoryNetwork();
        networks.set(roomId, net);
      }
      peerSeq += 1;
      return new InMemoryTransport(net, `alice-peer-${peerSeq}`);
    };

    const alice = await createNewIdentity('Alice', 'Tester');
    const bridge = new ChitchatterFamilyBridge({
      storageManager: storage,
      transportFactory,
      saveIdentityFn: () => {},
      autoListenInvite: true,
    });

    const preInit = bridge.getNetworkDiagnostics();
    expect(preInit.meshStatus).toBe('offline');
    expect(preInit.discoveryStatus).toBe('offline');
    expect(preInit.groupMeshStatus).toBe('DISCONNECTED');
    expect(preInit.webrtcStatus).toBe('offline');

    await bridge.init(alice);

    const postInit = bridge.getNetworkDiagnostics();
    expect(postInit.meshStatus).toBe('connected');
    expect(postInit.discoveryStatus).toBe('listening');
    expect(postInit.groupMeshStatus).toBe('CONNECTED');
    expect(postInit.webrtcStatus).toBe('ready');

    await bridge.destroy();
  });
});
