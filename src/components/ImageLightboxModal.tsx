/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { ChatMessage } from '../types.ts';
import { storageManager } from '../storage/indexedDB.ts';
import { chitchatterFamilyBridge as connectionManager } from '../networking/chitchatterFamilyBridge.ts';
import { formatFileSize, triggerBlobDownload } from '../utils/mediaAttachmentUtils.ts';
import { notificationManager } from './NotificationContainer.tsx';

interface ImageLightboxModalProps {
  message: ChatMessage;
  onClose: () => void;
}

export const ImageLightboxModal: React.FC<ImageLightboxModalProps> = ({
  message,
  onClose,
}) => {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [fullBlob, setFullBlob] = useState<Blob | null>(null);
  const [isLoadingFull, setIsLoadingFull] = useState<boolean>(
    Boolean(message.attachmentId)
  );

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;

    const loadFullBlob = async () => {
      if (!message.attachmentId) {
        setIsLoadingFull(false);
        return;
      }
      const rec = await storageManager.getMediaBlob(message.attachmentId);
      if (!active) return;
      if (rec) {
        createdUrl = URL.createObjectURL(rec.blob);
        setFullBlob(rec.blob);
        setObjectUrl(createdUrl);
        setIsLoadingFull(false);
      } else {
        void connectionManager.requestAttachmentIfMissing(message);
      }
    };

    void loadFullBlob();

    const onReady = (e: Event) => {
      const detail = (
        e as CustomEvent<{ attachmentId: string; messageId: string }>
      ).detail;
      if (detail && detail.attachmentId === message.attachmentId) {
        void loadFullBlob();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };

    connectionManager.addEventListener('media_attachment_ready', onReady);
    window.addEventListener('keydown', onKeyDown);

    return () => {
      active = false;
      connectionManager.removeEventListener('media_attachment_ready', onReady);
      window.removeEventListener('keydown', onKeyDown);
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [message, onClose]);

  const displaySrc = objectUrl || message.mediaUrl;
  const fileName = message.fileName || `family-photo-${message.timestamp}.jpg`;
  const sizeLabel = formatFileSize(fullBlob?.size ?? message.fileSize);

  const handleDownload = async () => {
    if (fullBlob) {
      triggerBlobDownload(fullBlob, fileName);
      notificationManager.show('Picture saved to downloads', 'success');
      return;
    }
    if (message.mediaUrl && message.mediaUrl.startsWith('data:')) {
      try {
        const res = await fetch(message.mediaUrl);
        const blob = await res.blob();
        triggerBlobDownload(blob, fileName);
        notificationManager.show('Picture saved to downloads', 'success');
        return;
      } catch {
        // Ignore fallback failure
      }
    }
    notificationManager.show(
      'Full resolution picture is still downloading from peer...',
      'info'
    );
  };

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/95 flex flex-col justify-between p-4 sm:p-6"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Full screen image viewer"
    >
      {/* Top Toolbar */}
      <div
        className="flex items-center justify-between gap-3 text-white z-10"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="min-w-0">
          <p className="text-sm font-bold truncate">{fileName}</p>
          <p className="text-xs opacity-70 truncate">
            {message.senderName}
            {sizeLabel ? ` · ${sizeLabel}` : ''}
            {isLoadingFull && !fullBlob ? ' · Syncing full resolution...' : ''}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleDownload()}
            className="min-h-[44px] px-4 rounded-full bg-white/15 hover:bg-white/25 text-white font-semibold text-sm flex items-center gap-2 transition-colors"
            title="Download Picture"
            aria-label="Download Picture"
          >
            <Download className="w-4 h-4" />
            <span>Download</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center transition-colors"
            title="Close Viewer"
            aria-label="Close Viewer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Centered Full Image */}
      <div
        className="flex-1 flex items-center justify-center overflow-hidden my-3"
        onClick={(e) => e.stopPropagation()}
      >
        {displaySrc ? (
          <img
            src={displaySrc}
            alt={fileName}
            className="max-w-full max-h-full object-contain rounded-xl shadow-2xl select-none"
          />
        ) : (
          <div className="text-white/70 text-sm">Loading picture...</div>
        )}
      </div>
    </div>
  );
};
