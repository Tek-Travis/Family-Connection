/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export interface AudioSettings {
  notificationsVolume: number; // 0..100
  callsVolume: number; // 0..100
  vibrateOnly: boolean;
}

export const DEFAULT_AUDIO_SETTINGS: AudioSettings = {
  notificationsVolume: 80,
  callsVolume: 80,
  vibrateOnly: false,
};

const STORAGE_KEY_AUDIO_SETTINGS = 'fc_audio_settings_v1';

type AudioSettingsListener = (settings: AudioSettings) => void;

const listeners = new Set<AudioSettingsListener>();

function clampVolume(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.round(Math.min(100, Math.max(0, value)));
}

function normalizeAudioSettings(raw: Partial<AudioSettings> | null | undefined): AudioSettings {
  return {
    notificationsVolume: clampVolume(
      raw?.notificationsVolume,
      DEFAULT_AUDIO_SETTINGS.notificationsVolume
    ),
    callsVolume: clampVolume(raw?.callsVolume, DEFAULT_AUDIO_SETTINGS.callsVolume),
    vibrateOnly:
      typeof raw?.vibrateOnly === 'boolean'
        ? raw.vibrateOnly
        : DEFAULT_AUDIO_SETTINGS.vibrateOnly,
  };
}

function readStoredSettings(): AudioSettings {
  if (typeof localStorage === 'undefined') {
    return { ...DEFAULT_AUDIO_SETTINGS };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY_AUDIO_SETTINGS);
    if (!raw) return { ...DEFAULT_AUDIO_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AudioSettings>;
    return normalizeAudioSettings(parsed);
  } catch {
    return { ...DEFAULT_AUDIO_SETTINGS };
  }
}

let cachedSettings: AudioSettings = readStoredSettings();

export function getAudioSettings(): AudioSettings {
  return { ...cachedSettings };
}

export function reloadAudioSettingsFromStorage(): AudioSettings {
  cachedSettings = readStoredSettings();
  return { ...cachedSettings };
}

export function updateAudioSettings(partial: Partial<AudioSettings>): AudioSettings {
  const next = normalizeAudioSettings({
    ...cachedSettings,
    ...partial,
  });
  cachedSettings = next;

  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY_AUDIO_SETTINGS, JSON.stringify(next));
    } catch {
      // Ignore storage quota errors cleanly
    }
  }

  for (const listener of listeners) {
    try {
      listener({ ...next });
    } catch {
      // Isolate listener errors
    }
  }

  return { ...next };
}

export function subscribeAudioSettings(listener: AudioSettingsListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function canVibrate(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';
}

export function stopVibration(): void {
  if (!canVibrate()) return;
  try {
    navigator.vibrate(0);
  } catch {
    // Ignore vibration errors cleanly
  }
}

export function triggerNotificationVibration(): boolean {
  if (!cachedSettings.vibrateOnly || !canVibrate()) {
    return false;
  }
  try {
    navigator.vibrate([120, 60, 120]);
    return true;
  } catch {
    return false;
  }
}

export function triggerIncomingMessageVibration(): boolean {
  if (!cachedSettings.vibrateOnly || !canVibrate()) {
    return false;
  }
  try {
    navigator.vibrate([70]);
    return true;
  } catch {
    return false;
  }
}

export function triggerRingVibrationPulse(): boolean {
  if (!cachedSettings.vibrateOnly || !canVibrate()) {
    return false;
  }
  try {
    navigator.vibrate([320, 180, 320]);
    return true;
  } catch {
    return false;
  }
}

export function triggerVibrateToggleConfirmation(): boolean {
  if (!cachedSettings.vibrateOnly || !canVibrate()) {
    return false;
  }
  try {
    navigator.vibrate([60]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Applies answered voice/video call volume to a remote HTMLMediaElement.
 * Answered call audio intentionally remains active even when Vibrate Only is enabled.
 */
export function applyCallAudioVolumeToElement(
  element: HTMLMediaElement | null | undefined,
  settings: AudioSettings = cachedSettings
): void {
  if (!element) return;
  const normalized = Math.min(1, Math.max(0, settings.callsVolume / 100));
  try {
    element.volume = normalized;
    element.muted = normalized === 0;
  } catch {
    // Some mobile WebViews (e.g., iOS Safari) treat HTMLMediaElement.volume as read-only.
  }
}
