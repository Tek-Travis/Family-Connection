/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bell,
  Camera,
  Check,
  Download,
  FolderOpen,
  Lock,
  Palette,
  Phone,
  Smartphone,
  Trash2,
  Upload,
  User,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { EarthyTheme, UserIdentity } from '../types.ts';
import { Avatar } from './Avatar.tsx';
import { resizeAvatarFileToDataUrl } from '../utils/avatarUtils.ts';
import { notificationManager } from './NotificationContainer.tsx';
import { chitchatterFamilyBridge as connectionManager } from '../networking/chitchatterFamilyBridge.ts';
import { storageManager } from '../storage/indexedDB.ts';
import { isValidMigrationPasscode } from '../crypto/cryptoUtils.ts';
import {
  AudioSettings,
  getAudioSettings,
  subscribeAudioSettings,
  triggerVibrateToggleConfirmation,
  updateAudioSettings,
} from '../services/audioSettings.ts';

interface SettingsScreenProps {
  myIdentity: UserIdentity;
  currentTheme: EarthyTheme;
  onSelectTheme: (theme: EarthyTheme) => void;
  onIdentityUpdated: (identity: UserIdentity) => void;
  onMigrationImported?: () => Promise<void> | void;
  onBack: () => void;
}

const THEMES: { id: EarthyTheme; name: string; bg: string; text: string; border: string }[] = [
  { id: 'theme-earthy-1', name: '1. Lime', bg: '#ecebe9', text: '#202020', border: 'rgba(155,155,153,0.4)' },
  { id: 'theme-earthy-2', name: '2. Granite', bg: '#9b9b99', text: '#151515', border: 'rgba(245,245,245,0.4)' },
  { id: 'theme-earthy-3', name: '3. Sand Stone', bg: '#7f7963', text: '#ffffff', border: 'rgba(255,255,255,0.4)' },
  { id: 'theme-earthy-4', name: '4. Clay', bg: '#655d50', text: '#ffffff', border: 'rgba(255,255,255,0.3)' },
  { id: 'theme-earthy-5', name: '5. Earth', bg: '#393323', text: '#ffffff', border: 'rgba(255,255,255,0.25)' },
  { id: 'theme-earthy-6', name: '6. Coal', bg: '#000000', text: '#ffffff', border: 'rgba(255,255,255,0.4)' },
];

export const SettingsScreen: React.FC<SettingsScreenProps> = ({
  myIdentity,
  currentTheme,
  onSelectTheme,
  onIdentityUpdated,
  onMigrationImported,
  onBack,
}) => {
  const [firstName, setFirstName] = useState(myIdentity.firstName);
  const [lastName, setLastName] = useState(myIdentity.lastName);
  const [isUpdatingPhoto, setIsUpdatingPhoto] = useState(false);
  const [isSavingName, setIsSavingName] = useState(false);
  const [audioSettings, setAudioSettings] = useState<AudioSettings>(() => getAudioSettings());

  // App Migration Export state (single 6-digit numeric passcode, no confirmation)
  const [exportPasscode, setExportPasscode] = useState('');
  const [exportError, setExportError] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);

  // App Migration Import state (file selection -> 6-digit passcode -> import button)
  const [importFileName, setImportFileName] = useState('');
  const [importArchiveJson, setImportArchiveJson] = useState('');
  const [importPasscode, setImportPasscode] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const migrationFileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setFirstName(myIdentity.firstName);
    setLastName(myIdentity.lastName);
  }, [myIdentity.firstName, myIdentity.lastName]);

  useEffect(() => {
    return subscribeAudioSettings((next) => {
      setAudioSettings(next);
    });
  }, []);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || isUpdatingPhoto) return;

    setIsUpdatingPhoto(true);
    try {
      const avatarDataUrl = await resizeAvatarFileToDataUrl(file, 160, 0.82);
      const updated = await connectionManager.updateOwnProfile({ avatarDataUrl });
      onIdentityUpdated(updated);
      notificationManager.show('Profile picture updated and shared with contacts!', 'success');
    } catch (err) {
      notificationManager.show(
        err instanceof Error ? err.message : 'Failed to update profile picture',
        'error'
      );
    } finally {
      setIsUpdatingPhoto(false);
    }
  };

  const handleRemovePhoto = async () => {
    if (isUpdatingPhoto || !myIdentity.avatarDataUrl) return;
    setIsUpdatingPhoto(true);
    try {
      const updated = await connectionManager.updateOwnProfile({ avatarDataUrl: null });
      onIdentityUpdated(updated);
      notificationManager.show('Profile picture removed', 'info');
    } catch (err) {
      notificationManager.show(
        err instanceof Error ? err.message : 'Failed to remove profile picture',
        'error'
      );
    } finally {
      setIsUpdatingPhoto(false);
    }
  };

  const handleSaveName = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanFirst = firstName.trim();
    const cleanLast = lastName.trim();
    if (!cleanFirst || !cleanLast || isSavingName) return;

    setIsSavingName(true);
    try {
      const updated = await connectionManager.updateOwnProfile({
        firstName: cleanFirst,
        lastName: cleanLast,
      });
      onIdentityUpdated(updated);
      notificationManager.show('Profile name updated!', 'success');
    } catch (err) {
      notificationManager.show(
        err instanceof Error ? err.message : 'Failed to update name',
        'error'
      );
    } finally {
      setIsSavingName(false);
    }
  };

  const handleToggleVibrateOnly = () => {
    const nextValue = !audioSettings.vibrateOnly;
    const updated = updateAudioSettings({ vibrateOnly: nextValue });
    setAudioSettings(updated);
    if (nextValue) {
      triggerVibrateToggleConfirmation();
    }
  };

  const sanitizeSixDigitInput = (value: string): string => {
    return value.replace(/\D/g, '').slice(0, 6);
  };

  const handleExportMigration = async (e: React.FormEvent) => {
    e.preventDefault();
    setExportError(null);

    if (!isValidMigrationPasscode(exportPasscode)) {
      setExportError('Enter a 6-digit numeric passcode.');
      return;
    }

    setIsExporting(true);
    try {
      const archiveJson = await storageManager.exportMigrationBundle(
        exportPasscode,
        myIdentity
      );
      const blob = new Blob([archiveJson], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const dateStamp = new Date().toISOString().slice(0, 10);
      const link = document.createElement('a');
      link.href = url;
      link.download = `family-connection-backup-${dateStamp}.migration.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      setExportPasscode('');
      notificationManager.show('Encrypted migration backup downloaded!', 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to export migration backup';
      setExportError(msg);
      notificationManager.show(msg, 'error');
    } finally {
      setIsExporting(false);
    }
  };

  const handleMigrationFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImportError(null);
    try {
      const text = await file.text();
      setImportFileName(file.name);
      setImportArchiveJson(text);
    } catch {
      setImportError('Unable to read selected backup file.');
    }
  };

  const handleImportMigration = async (e: React.FormEvent) => {
    e.preventDefault();
    setImportError(null);

    if (!importArchiveJson) {
      setImportError('Choose a .migration.json backup file first.');
      return;
    }
    if (!isValidMigrationPasscode(importPasscode)) {
      setImportError('Enter the 6-digit numeric passcode.');
      return;
    }

    setIsImporting(true);
    try {
      const result = await storageManager.importMigrationBundle(
        importPasscode,
        importArchiveJson,
        'replace_device'
      );
      await onMigrationImported?.();
      setImportPasscode('');
      setImportArchiveJson('');
      setImportFileName('');

      if (result.quarantinedSnapshotCount > 0) {
        notificationManager.show(
          `Backup imported (${result.importedMessages} messages, ${result.importedHistoricalContacts} backup contacts). ${result.quarantinedSnapshotCount} conflicting snapshot(s) quarantined.`,
          'info'
        );
      } else {
        notificationManager.show(
          `Backup restored (${result.importedMessages} messages, ${result.importedHistoricalContacts} backup contacts)!`,
          'success'
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to import migration backup';
      setImportError(msg);
      notificationManager.show(msg, 'error');
    } finally {
      setIsImporting(false);
    }
  };

  const nameChanged =
    firstName.trim() !== myIdentity.firstName || lastName.trim() !== myIdentity.lastName;

  const sliderTrackStyle = (percent: number): React.CSSProperties => ({
    background: `linear-gradient(to right, var(--bubble-me-bg) 0%, var(--bubble-me-bg) ${percent}%, rgba(var(--text-color), 0.2) ${percent}%, rgba(var(--text-color), 0.2) 100%)`,
    borderRadius: '9999px',
    height: '8px',
  });

  return (
    <div
      className="min-h-screen pb-16 font-publicSans transition-colors"
      style={{ backgroundColor: 'var(--bg-color)', color: 'rgb(var(--text-color))' }}
    >
      {/* Top Header */}
      <header
        className="flex items-center justify-between p-4 border-b border-white/15 sticky top-0 z-20 backdrop-blur-md"
        style={{ backgroundColor: 'rgba(var(--bg-color), 0.85)' }}
      >
        <button
          onClick={onBack}
          className="p-2 rounded-full hover:bg-white/10 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center"
          aria-label="Back to Home Screen"
        >
          <ArrowLeft className="w-6 h-6" />
        </button>

        <h1 className="font-bold text-2xl font-display tracking-tight">Settings</h1>

        <div className="w-11" />
      </header>

      <div className="max-w-md mx-auto px-4 pt-6 space-y-6">
        {/* Profile Picture & Name Section */}
        <section className="space-y-3">
          <h2 className="text-xs font-bold uppercase tracking-widest opacity-80 px-1">
            Your Profile
          </h2>

          <div className="bg-black/20 coal-card rounded-3xl p-6 border-2 border-white/15 shadow-xl space-y-6">
            {/* Avatar Picker */}
            <div className="flex flex-col items-center text-center space-y-4">
              <div className="relative">
                <Avatar
                  name={firstName || myIdentity.firstName}
                  avatarDataUrl={myIdentity.avatarDataUrl}
                  className="w-24 h-24 text-4xl border-2 border-white/30"
                  style={{
                    backgroundColor: 'var(--bubble-me-bg)',
                    color: 'var(--bubble-me-text)',
                  }}
                  alt={`${myIdentity.firstName} ${myIdentity.lastName}`}
                />
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={handleFileChange}
                className="hidden"
              />

              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  disabled={isUpdatingPhoto}
                  onClick={() => fileInputRef.current?.click()}
                  className="px-4 py-2.5 rounded-full text-sm font-bold btn-uniform gap-2 min-h-[44px]"
                  style={{
                    backgroundColor: 'var(--bubble-me-bg)',
                    color: 'var(--bubble-me-text)',
                  }}
                >
                  <Camera className="w-4 h-4" />
                  {isUpdatingPhoto
                    ? 'Saving...'
                    : myIdentity.avatarDataUrl
                    ? 'Change Picture'
                    : 'Choose Picture'}
                </button>

                {myIdentity.avatarDataUrl && (
                  <button
                    type="button"
                    disabled={isUpdatingPhoto}
                    onClick={() => void handleRemovePhoto()}
                    className="px-4 py-2.5 rounded-full text-sm font-bold btn-uniform gap-2 min-h-[44px]"
                  >
                    <Trash2 className="w-4 h-4" />
                    Remove
                  </button>
                )}
              </div>

              <p className="text-xs opacity-65 max-w-xs">
                Your profile picture is saved locally and shared once with your family contacts when set or updated.
              </p>
            </div>

            {/* Name Form */}
            <form onSubmit={handleSaveName} className="space-y-4 pt-4 border-t border-white/15">
              <div className="text-left">
                <label className="text-[11px] font-bold uppercase tracking-wider opacity-60 ml-2 mb-1 block">
                  First Name
                </label>
                <div className="flex items-center bg-black/20 coal-card rounded-2xl border-2 border-white/15 px-4 py-3">
                  <User className="w-5 h-5 opacity-50 mr-2 shrink-0" />
                  <input
                    type="text"
                    value={firstName}
                    onChange={(e) => setFirstName(e.target.value)}
                    placeholder="First name"
                    className="w-full bg-transparent text-base font-medium placeholder:opacity-40 focus:outline-none"
                  />
                </div>
              </div>

              <div className="text-left">
                <label className="text-[11px] font-bold uppercase tracking-wider opacity-60 ml-2 mb-1 block">
                  Last Name
                </label>
                <div className="flex items-center bg-black/20 coal-card rounded-2xl border-2 border-white/15 px-4 py-3">
                  <User className="w-5 h-5 opacity-50 mr-2 shrink-0" />
                  <input
                    type="text"
                    value={lastName}
                    onChange={(e) => setLastName(e.target.value)}
                    placeholder="Last name"
                    className="w-full bg-transparent text-base font-medium placeholder:opacity-40 focus:outline-none"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={!firstName.trim() || !lastName.trim() || !nameChanged || isSavingName}
                className={`w-full py-3.5 rounded-full text-sm font-bold btn-uniform min-h-[44px] ${
                  !firstName.trim() || !lastName.trim() || !nameChanged || isSavingName
                    ? 'opacity-40 cursor-not-allowed'
                    : ''
                }`}
                style={{
                  backgroundColor: 'var(--bubble-me-bg)',
                  color: 'var(--bubble-me-text)',
                }}
              >
                {isSavingName ? 'Saving Name...' : 'Save Name'}
              </button>
            </form>
          </div>
        </section>

        {/* Sound & Vibration Section */}
        <section className="space-y-3">
          <div className="flex items-center gap-2 px-1">
            <Volume2 className="w-4 h-4 opacity-80" />
            <h2 className="text-xs font-bold uppercase tracking-widest opacity-80">
              Sound &amp; Vibration
            </h2>
          </div>

          <div className="bg-black/20 coal-card rounded-3xl p-5 border-2 border-white/15 shadow-xl space-y-5">
            {/* Vibrate Only Switch Row */}
            <button
              type="button"
              role="switch"
              aria-checked={audioSettings.vibrateOnly}
              onClick={handleToggleVibrateOnly}
              className="w-full min-h-[52px] flex items-center justify-between gap-3 text-left rounded-2xl p-3 bg-black/15 border border-white/10 hover:bg-black/25 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-full bg-white/10 flex items-center justify-center shrink-0">
                  <Smartphone className="w-5 h-5 opacity-90" />
                </div>
                <div className="min-w-0">
                  <p className="font-bold text-base">Vibrate Only</p>
                  <p className="text-xs opacity-70 leading-snug">
                    Silences message alerts &amp; call ringtones; answered call audio stays on.
                  </p>
                </div>
              </div>

              <span
                className={`w-12 h-7 rounded-full p-0.5 transition-colors flex items-center shrink-0 border ${
                  audioSettings.vibrateOnly
                    ? 'bg-emerald-500 border-emerald-300/60 justify-end'
                    : 'bg-white/15 border-white/25 justify-start'
                }`}
              >
                <span className="w-5 h-5 rounded-full bg-white shadow-md block" />
              </span>
            </button>

            {/* Notifications Volume Slider */}
            <div className="space-y-1.5 pt-2 border-t border-white/10">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="slider-notifications-volume"
                  className="flex items-center gap-2 text-sm font-semibold"
                >
                  {audioSettings.vibrateOnly || audioSettings.notificationsVolume === 0 ? (
                    <VolumeX className="w-4 h-4 opacity-75" />
                  ) : (
                    <Bell className="w-4 h-4 opacity-85" />
                  )}
                  <span>Notifications</span>
                </label>
                <div className="flex items-center gap-2 text-xs font-bold tabular-nums">
                  {audioSettings.vibrateOnly && (
                    <span className="opacity-70">Silenced</span>
                  )}
                  <span>{audioSettings.notificationsVolume}%</span>
                </div>
              </div>

              <div className="relative flex items-center min-h-[44px]">
                <input
                  id="slider-notifications-volume"
                  aria-label="Notifications volume"
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={audioSettings.notificationsVolume}
                  onChange={(e) =>
                    updateAudioSettings({ notificationsVolume: Number(e.target.value) })
                  }
                  style={sliderTrackStyle(audioSettings.notificationsVolume)}
                  className={`fc-range-slider ${audioSettings.vibrateOnly ? 'opacity-65' : ''}`}
                />
              </div>
              <p className="text-[11px] opacity-65">
                Controls message chimes and active chat chirps.
              </p>
            </div>

            {/* Voice & Video Calls Volume Slider */}
            <div className="space-y-1.5 pt-2 border-t border-white/10">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="slider-calls-volume"
                  className="flex items-center gap-2 text-sm font-semibold"
                >
                  {audioSettings.callsVolume === 0 ? (
                    <VolumeX className="w-4 h-4 opacity-75" />
                  ) : (
                    <Phone className="w-4 h-4 opacity-85" />
                  )}
                  <span>Voice &amp; Video Calls</span>
                </label>
                <div className="flex items-center gap-2 text-xs font-bold tabular-nums">
                  {audioSettings.vibrateOnly && (
                    <span className="opacity-70">Ring silenced · Audio on</span>
                  )}
                  <span>{audioSettings.callsVolume}%</span>
                </div>
              </div>

              <div className="relative flex items-center min-h-[44px]">
                <input
                  id="slider-calls-volume"
                  aria-label="Voice and Video Calls volume"
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={audioSettings.callsVolume}
                  onChange={(e) =>
                    updateAudioSettings({ callsVolume: Number(e.target.value) })
                  }
                  style={sliderTrackStyle(audioSettings.callsVolume)}
                  className="fc-range-slider"
                />
              </div>
              <p className="text-[11px] opacity-65">
                Controls call ringtones and live voice/video speaker volume.
              </p>
            </div>
          </div>
        </section>

        {/* Theme Colors Section */}
        <section className="space-y-3">
          <div className="flex items-center gap-2 px-1">
            <Palette className="w-4 h-4 opacity-80" />
            <h2 className="text-xs font-bold uppercase tracking-widest opacity-80">
              App Theme Colors
            </h2>
          </div>

          <div className="bg-black/20 coal-card rounded-3xl p-5 border-2 border-white/15 shadow-xl space-y-3">
            {THEMES.map((theme) => {
              const isSelected = currentTheme === theme.id;
              return (
                <button
                  key={theme.id}
                  type="button"
                  onClick={() => onSelectTheme(theme.id)}
                  className={`w-full py-3.5 px-5 rounded-full font-bold flex items-center justify-between shadow-md transition-all border-2 min-h-[48px] ${
                    isSelected ? 'ring-2 ring-white/90 ring-offset-2 ring-offset-black/60' : ''
                  }`}
                  style={{
                    backgroundColor: theme.bg,
                    color: theme.text,
                    borderColor: theme.border,
                  }}
                >
                  <div className="flex items-center gap-3">
                    <div
                      className="w-5 h-5 rounded-full border border-white/30 shadow-inner"
                      style={{ backgroundColor: theme.bg }}
                    />
                    <span className="text-base">{theme.name}</span>
                  </div>
                  {isSelected && <Check className="w-5 h-5" />}
                </button>
              );
            })}
          </div>
        </section>

        {/* App Migration Backup Section (6-Digit Numeric Passcode) */}
        <section className="space-y-3">
          <div className="flex items-center gap-2 px-1">
            <Lock className="w-4 h-4 opacity-80" />
            <h2 className="text-xs font-bold uppercase tracking-widest opacity-80">
              App Migration Backup
            </h2>
          </div>

          <div className="bg-black/20 coal-card rounded-3xl p-5 border-2 border-white/15 shadow-xl space-y-6">
            <p className="text-xs opacity-75 leading-relaxed">
              Protect and transfer your keys, contacts, and chats as an encrypted{' '}
              <code className="bg-black/30 px-1 py-0.5 rounded">.migration.json</code> file
              (PBKDF2-SHA256 + AES-256-GCM).
            </p>

            {/* Export Encrypted Backup: 6-digit passcode -> Export */}
            <form onSubmit={handleExportMigration} className="space-y-3 pt-3 border-t border-white/15">
              <div className="flex items-center gap-2 text-sm font-bold">
                <Download className="w-4 h-4 opacity-85" />
                <span>Export Backup</span>
              </div>

              <input
                type="password"
                inputMode="numeric"
                pattern="[0-9]{6}"
                maxLength={6}
                value={exportPasscode}
                onChange={(e) => {
                  setExportPasscode(sanitizeSixDigitInput(e.target.value));
                  setExportError(null);
                }}
                placeholder="6-digit passcode"
                aria-label="Export 6-digit passcode"
                autoComplete="off"
                className="w-full bg-black/20 coal-card rounded-2xl border-2 border-white/15 px-4 py-3 text-base font-mono tracking-[0.35em] text-center placeholder:tracking-normal placeholder:font-publicSans placeholder:text-sm placeholder:opacity-45 focus:outline-none focus:border-white/50 min-h-[48px]"
              />

              {exportError && (
                <p className="text-xs text-red-300 font-semibold px-1">{exportError}</p>
              )}

              <button
                type="submit"
                disabled={isExporting || !isValidMigrationPasscode(exportPasscode)}
                className={`w-full py-3 rounded-full text-sm font-bold btn-uniform gap-2 min-h-[44px] ${
                  isExporting || !isValidMigrationPasscode(exportPasscode)
                    ? 'opacity-40 cursor-not-allowed'
                    : ''
                }`}
                style={{
                  backgroundColor: 'var(--bubble-me-bg)',
                  color: 'var(--bubble-me-text)',
                }}
              >
                <Download className="w-4 h-4" />
                {isExporting ? 'Exporting...' : 'Export'}
              </button>
            </form>

            {/* Import Encrypted Backup: File selection -> 6-digit passcode -> Import */}
            <form onSubmit={handleImportMigration} className="space-y-3 pt-4 border-t border-white/15">
              <div className="flex items-center gap-2 text-sm font-bold">
                <Upload className="w-4 h-4 opacity-85" />
                <span>Import Backup</span>
              </div>

              <input
                ref={migrationFileInputRef}
                type="file"
                accept=".json,.migration.json,application/json"
                onChange={(e) => void handleMigrationFileSelect(e)}
                className="hidden"
              />

              <button
                type="button"
                onClick={() => migrationFileInputRef.current?.click()}
                className="w-full py-3 px-4 rounded-2xl text-sm font-semibold btn-uniform gap-2 min-h-[44px]"
              >
                <FolderOpen className="w-4 h-4 shrink-0" />
                <span className="truncate">
                  {importFileName || 'Choose .migration.json Backup File'}
                </span>
              </button>

              <input
                type="password"
                inputMode="numeric"
                pattern="[0-9]{6}"
                maxLength={6}
                value={importPasscode}
                onChange={(e) => {
                  setImportPasscode(sanitizeSixDigitInput(e.target.value));
                  setImportError(null);
                }}
                placeholder="6-digit passcode"
                aria-label="Import 6-digit passcode"
                autoComplete="off"
                className="w-full bg-black/20 coal-card rounded-2xl border-2 border-white/15 px-4 py-3 text-base font-mono tracking-[0.35em] text-center placeholder:tracking-normal placeholder:font-publicSans placeholder:text-sm placeholder:opacity-45 focus:outline-none focus:border-white/50 min-h-[48px]"
              />

              {importError && (
                <p className="text-xs text-red-300 font-semibold px-1">{importError}</p>
              )}

              <button
                type="submit"
                disabled={
                  isImporting || !importArchiveJson || !isValidMigrationPasscode(importPasscode)
                }
                className={`w-full py-3 rounded-full text-sm font-bold btn-uniform gap-2 min-h-[44px] ${
                  isImporting || !importArchiveJson || !isValidMigrationPasscode(importPasscode)
                    ? 'opacity-40 cursor-not-allowed'
                    : ''
                }`}
              >
                <Upload className="w-4 h-4" />
                {isImporting ? 'Importing...' : 'Import'}
              </button>
            </form>
          </div>
        </section>
      </div>
    </div>
  );
};
