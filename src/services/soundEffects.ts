/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getAudioSettings,
  triggerIncomingMessageVibration,
  triggerNotificationVibration,
} from './audioSettings.ts';

export interface ChimeToneConfig {
  volume: number;
  pitch: number;
  tone: number;
  waveform: OscillatorType;
  speed: number;
  playbackSpeed: number;
  attackMs: number;
  lengthMs: number;
}

export interface RingtoneConfig extends ChimeToneConfig {
  repeats: number;
  repeatGap: number;
}

export interface ChirpConfig {
  volume: number;
  pitch: number;
  tone: number;
  waveform: OscillatorType;
  playbackSpeed: number;
  attackMs: number;
  chirpLengthMs: number;
  glide: number;
}

export const SOUND_SETTINGS: {
  chime: ChimeToneConfig;
  ringtone: RingtoneConfig;
  chirp: ChirpConfig;
} = {
  chime: {
    volume: 25,
    pitch: 0,
    tone: 1400,
    waveform: 'sine',
    speed: 1,
    playbackSpeed: 1,
    attackMs: 65,
    lengthMs: 520,
  },
  ringtone: {
    volume: 50,
    pitch: 0,
    tone: 1400,
    waveform: 'sine',
    speed: 1,
    playbackSpeed: 2,
    attackMs: 65,
    lengthMs: 520,
    repeats: 3,
    repeatGap: 1.15,
  },
  chirp: {
    volume: 50,
    pitch: 0,
    tone: 1400,
    waveform: 'sine',
    playbackSpeed: 2,
    attackMs: 45,
    chirpLengthMs: 500,
    glide: 5,
  },
};

let sharedContext: AudioContext | null = null;

export function getOrCreateAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  try {
    if (!sharedContext || sharedContext.state === 'closed') {
      const AudioCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtor) return null;
      sharedContext = new AudioCtor();
    }
    return sharedContext;
  } catch {
    return null;
  }
}

export async function unlockAudioEngine(): Promise<void> {
  const ctx = getOrCreateAudioContext();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
  } catch {
    // Ignore autoplay errors cleanly
  }
}

function makeOut(ctx: AudioContext, toneHz: number): BiquadFilterNode {
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = toneHz;
  filter.connect(ctx.destination);
  return filter;
}

function beep(
  ctx: AudioContext,
  waveform: OscillatorType,
  effectiveVolume: number,
  out: AudioNode,
  t: number,
  f0: number,
  f1: number,
  glideT: number,
  atk: number,
  len: number
): { oscillator: OscillatorNode; gain: GainNode } {
  const oscillator = ctx.createOscillator();
  const gain = ctx.createGain();
  oscillator.type = waveform;
  oscillator.frequency.setValueAtTime(f0, t);
  oscillator.frequency.exponentialRampToValueAtTime(f1, t + Math.max(0.005, glideT));

  const peakGain = Math.max(0.0002, (0.28 * effectiveVolume) / 100);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.linearRampToValueAtTime(peakGain, t + atk);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + len);

  oscillator.connect(gain);
  gain.connect(out);
  oscillator.start(t);
  oscillator.stop(t + len + 0.03);
  return { oscillator, gain };
}

/**
 * Computes effective Web Audio volume scalar from baseline preset volume & Settings slider (0..100).
 */
export function computeScaledSoundVolume(
  baseVolume: number,
  sliderPercent: number,
  vibrateOnly: boolean
): number {
  if (vibrateOnly || sliderPercent <= 0 || baseVolume <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, (baseVolume * sliderPercent) / 100));
}

/**
 * Plays the 3-note C5–E5–G5 chime on a given AudioContext (used by notification & ringtone).
 */
export function playChimeOnContext(
  ctx: AudioContext,
  config: ChimeToneConfig,
  effectiveVolume: number,
  onVoiceStart?: (oscillator: OscillatorNode, gain: GainNode) => void,
  onVoiceEnd?: (oscillator: OscillatorNode) => void
): void {
  if (effectiveVolume <= 0) return;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }

  const t = ctx.currentTime;
  const k = 1 / config.playbackSpeed;
  const out = makeOut(ctx, config.tone);
  const len = (config.lengthMs / 1000) * k;
  const atk = Math.min((config.attackMs / 1000) * k, len * 0.6);
  const ratio = 2 ** (config.pitch / 12);

  const notes = [523.25, 659.25, 783.99];
  notes.forEach((hz, i) => {
    const startAt = t + ((i * 0.12) / config.speed) * k;
    const { oscillator, gain } = beep(
      ctx,
      config.waveform,
      effectiveVolume,
      out,
      startAt,
      hz * ratio * 0.97,
      hz * ratio,
      atk * 0.9,
      atk,
      len
    );
    onVoiceStart?.(oscillator, gain);
    oscillator.onended = () => {
      oscillator.disconnect();
      gain.disconnect();
      if (i === notes.length - 1) {
        out.disconnect();
      }
      onVoiceEnd?.(oscillator);
    };
  });
}

/**
 * Notification chime (C5–E5–G5) for incoming messages when app is backgrounded or away from chat.
 * Silenced and routed to vibration when Vibrate Only is enabled.
 */
export function playNotification(): void {
  const settings = getAudioSettings();
  if (settings.vibrateOnly) {
    triggerNotificationVibration();
    return;
  }

  const effectiveVolume = computeScaledSoundVolume(
    SOUND_SETTINGS.chime.volume,
    settings.notificationsVolume,
    settings.vibrateOnly
  );
  if (effectiveVolume <= 0) return;

  const ctx = getOrCreateAudioContext();
  if (!ctx) return;

  try {
    playChimeOnContext(ctx, SOUND_SETTINGS.chime, effectiveVolume);
  } catch {
    // Ignore autoplay/audio device errors gracefully
  }
}

/**
 * Upward-gliding G5 message chirp for messages sent or received inside an active chat.
 * Silenced when Vibrate Only is enabled; incoming messages vibrate gently when Vibrate Only is on.
 */
export function playMessage(direction: 'sent' | 'received' = 'received'): void {
  const settings = getAudioSettings();
  if (settings.vibrateOnly) {
    if (direction === 'received') {
      triggerIncomingMessageVibration();
    }
    return;
  }

  const effectiveVolume = computeScaledSoundVolume(
    SOUND_SETTINGS.chirp.volume,
    settings.notificationsVolume,
    settings.vibrateOnly
  );
  if (effectiveVolume <= 0) return;

  const ctx = getOrCreateAudioContext();
  if (!ctx) return;

  try {
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    const c = SOUND_SETTINGS.chirp;
    const k = 1 / c.playbackSpeed;
    const len = (c.chirpLengthMs / 1000) * k;
    const atk = Math.min((c.attackMs / 1000) * k, len * 0.5);
    const f0 = 783.99 * 2 ** (c.pitch / 12);
    const f1 = f0 * 2 ** (c.glide / 12);
    const out = makeOut(ctx, c.tone);
    const { oscillator, gain } = beep(
      ctx,
      c.waveform,
      effectiveVolume,
      out,
      ctx.currentTime,
      f0,
      f1,
      len * 0.67,
      atk,
      len
    );
    oscillator.onended = () => {
      oscillator.disconnect();
      gain.disconnect();
      out.disconnect();
    };
  } catch {
    // Ignore autoplay/audio device errors gracefully
  }
}

export function disposeAudioEngine(): void {
  const ctx = sharedContext;
  sharedContext = null;
  if (ctx && ctx.state !== 'closed') {
    void ctx.close().catch(() => {});
  }
}
