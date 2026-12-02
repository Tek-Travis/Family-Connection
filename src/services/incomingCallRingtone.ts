/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AudioSettings,
  getAudioSettings,
  stopVibration,
  subscribeAudioSettings,
  triggerRingVibrationPulse,
} from './audioSettings.ts';
import {
  SOUND_SETTINGS,
  computeScaledSoundVolume,
  disposeAudioEngine,
  getOrCreateAudioContext,
  playChimeOnContext,
  unlockAudioEngine,
} from './soundEffects.ts';

interface RingtoneCall {
  callId: string;
  direction: string;
  state: string;
}

const INTER_CYCLE_PAUSE_MS = 1400;

let timer: ReturnType<typeof setTimeout> | null = null;
let vibrateTimer: ReturnType<typeof setTimeout> | null = null;
let vibrationActive = false;
let ringingCallId: string | null = null;
let ringingDirection: 'incoming' | 'outgoing' | null = null;
let silencedCallId: string | null = null;
let generation = 0;
let unsubscribeSettings: (() => void) | null = null;

const voices = new Map<OscillatorNode, GainNode>();

function stopAudioPlayback(): void {
  generation += 1;

  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }

  for (const [oscillator, gain] of voices) {
    gain.disconnect();
    try {
      oscillator.stop();
    } catch {
      // Oscillator may already have ended.
    }
    oscillator.disconnect();
  }

  voices.clear();
}

function stopVibrationLoop(): void {
  if (vibrateTimer !== null) {
    clearTimeout(vibrateTimer);
    vibrateTimer = null;
  }
  if (vibrationActive) {
    vibrationActive = false;
    stopVibration();
  }
}

function stopAllPlayback(): void {
  stopAudioPlayback();
  stopVibrationLoop();
}

function beginVibrationPattern(): void {
  if (
    ringingDirection !== 'incoming' ||
    !ringingCallId ||
    ringingCallId === silencedCallId ||
    vibrateTimer !== null
  ) {
    return;
  }

  const token = generation;
  const tickVibrate = () => {
    vibrateTimer = null;
    const settings = getAudioSettings();
    if (
      token !== generation ||
      !settings.vibrateOnly ||
      ringingDirection !== 'incoming' ||
      !ringingCallId ||
      ringingCallId === silencedCallId
    ) {
      return;
    }
    if (triggerRingVibrationPulse()) {
      vibrationActive = true;
    }
    vibrateTimer = setTimeout(tickVibrate, 1200);
  };

  tickVibrate();
}

function beginAudioPattern(): void {
  const settings = getAudioSettings();
  const c = SOUND_SETTINGS.ringtone;
  const effectiveVolume = computeScaledSoundVolume(
    c.volume,
    settings.callsVolume,
    settings.vibrateOnly
  );

  if (
    effectiveVolume <= 0 ||
    !ringingCallId ||
    ringingCallId === silencedCallId ||
    timer !== null ||
    voices.size > 0
  ) {
    return;
  }

  const ctx = getOrCreateAudioContext();
  if (!ctx) {
    return;
  }
  if (ctx.state === 'suspended') {
    void ctx
      .resume()
      .then(() => {
        if (ringingCallId && ringingCallId !== silencedCallId) {
          beginAudioPattern();
        }
      })
      .catch(() => {});
    return;
  }
  if (ctx.state !== 'running') {
    return;
  }

  const token = generation;
  const burstStepMs = (c.repeatGap * 1000) / c.playbackSpeed;
  let beat = 0;

  const tick = () => {
    timer = null;
    const latest = getAudioSettings();
    const vol = computeScaledSoundVolume(
      c.volume,
      latest.callsVolume,
      latest.vibrateOnly
    );

    if (
      token !== generation ||
      ctx.state !== 'running' ||
      vol <= 0 ||
      !ringingCallId ||
      ringingCallId === silencedCallId
    ) {
      return;
    }

    try {
      playChimeOnContext(
        ctx,
        c,
        vol,
        (oscillator, gain) => {
          voices.set(oscillator, gain);
        },
        (oscillator) => {
          voices.delete(oscillator);
        }
      );
    } catch {
      stopAudioPlayback();
      return;
    }

    beat += 1;
    let delay = burstStepMs;
    if (beat >= c.repeats) {
      beat = 0;
      delay = burstStepMs + INTER_CYCLE_PAUSE_MS;
    }

    timer = setTimeout(tick, delay);
  };

  tick();
}

function syncRingPatternForSettings(settings: AudioSettings = getAudioSettings()): void {
  if (!ringingCallId || ringingCallId === silencedCallId) {
    stopAllPlayback();
    return;
  }

  if (settings.vibrateOnly) {
    stopAudioPlayback();
    if (ringingDirection === 'incoming') {
      beginVibrationPattern();
    } else {
      stopVibrationLoop();
    }
    return;
  }

  stopVibrationLoop();
  if (settings.callsVolume <= 0) {
    stopAudioPlayback();
    return;
  }

  beginAudioPattern();
}

function ensureSettingsSubscription(): void {
  if (unsubscribeSettings) return;
  unsubscribeSettings = subscribeAudioSettings((settings) => {
    if (ringingCallId && ringingCallId !== silencedCallId) {
      // Restart pattern immediately so Vibrate Only / volume edits reflect live mid-ring
      stopAudioPlayback();
      syncRingPatternForSettings(settings);
    }
  });
}

export async function unlockIncomingCallRingtone(): Promise<void> {
  ensureSettingsSubscription();
  await unlockAudioEngine();
  syncRingPatternForSettings();
}

export function syncIncomingCallRingtone(call: RingtoneCall | null): void {
  ensureSettingsSubscription();

  const isIncomingRing =
    Boolean(call) &&
    call!.direction === 'incoming' &&
    call!.state === 'ringing_incoming';
  const isOutgoingRing =
    Boolean(call) &&
    call!.direction === 'outgoing' &&
    call!.state === 'ringing_outgoing';

  if (!call || (!isIncomingRing && !isOutgoingRing)) {
    ringingCallId = null;
    ringingDirection = null;
    stopAllPlayback();
    return;
  }

  const nextDirection: 'incoming' | 'outgoing' = isIncomingRing ? 'incoming' : 'outgoing';
  if (ringingCallId !== call.callId || ringingDirection !== nextDirection) {
    stopAllPlayback();
    ringingCallId = call.callId;
    ringingDirection = nextDirection;
  }

  syncRingPatternForSettings();
}

export const syncCallRingtone = syncIncomingCallRingtone;

export function silenceIncomingCallRingtone(callId: string): void {
  silencedCallId = callId;

  if (ringingCallId === callId) {
    stopAllPlayback();
  }
}

export function disposeIncomingCallRingtone(): void {
  ringingCallId = null;
  ringingDirection = null;
  silencedCallId = null;
  stopAllPlayback();

  if (unsubscribeSettings) {
    unsubscribeSettings();
    unsubscribeSettings = null;
  }

  disposeAudioEngine();
}