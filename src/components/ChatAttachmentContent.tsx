/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';
import { Download, File as FileIcon, Image as ImageIcon } from 'lucide-react';
import { ChatMessage } from '../types.ts';
import { storageManager } from '../storage/indexedDB.ts';
import { chitchatterFamilyBridge as connectionManager } from '../networking/chitchatterFamilyBridge.ts';
import { formatFileSize, triggerBlobDownload } from '../utils/mediaAttachmentUtils.ts';
import { notificationManager } from './NotificationContainer.tsx';

interface ChatAttachmentContentProps {
  message: ChatMessage;
  progress?: number;
  onOpenImage: (message: ChatMessage) => void;
}

export const ChatAttachmentContent: React.FC<ChatAttachmentContentProps> = React.memo(
  ({ message, progress, onOpenImage }) => {
    const [thumbUrl, setThumbUrl] = useState<string | undefined>(message.mediaUrl);
    const [blobAvailable, setBlobAvailable] = useState(false);

    useEffect(() => {
      if (message.mediaUrl) {
        setThumbUrl(message.mediaUrl);
      }
    }, [message.mediaUrl]);

    useEffect(() => {
      let active = true;
      let createdObjectUrl: string | null = null;

      const checkLocalBlob = async () => {
        if (!message.attachmentId) return;
        const rec = await storageManager.getMediaBlob(message.attachmentId);
        if (!active) return;
        if (rec) {
          setBlobAvailable(true);
          if (message.mediaType === 'image' && !message.mediaUrl) {
            createdObjectUrl = URL.createObjectURL(rec.blob);
            setThumbUrl(createdObjectUrl);
          }
        } else {
          void connectionManager.requestAttachmentIfMissing(message);
        }
      };

      void checkLocalBlob();

      const onReady = (e: Event) => {
        const detail = (
          e as CustomEvent<{ attachmentId: string; messageId: string }>
        ).detail;
        if (detail && detail.attachmentId === message.attachmentId) {
          void checkLocalBlob();
        }
      };
      connectionManager.addEventListener('media_attachment_ready', onReady);

      return () => {
        active = false;
        connectionManager.removeEventListener('media_attachment_ready', onReady);
        if (createdObjectUrl) {
          URL.revokeObjectURL(createdObjectUrl);
        }
      };
    }, [message]);

    const effectiveProgress =
      typeof progress === 'number'
        ? progress
        : blobAvailable
        ? 100
        : message.transferProgress;
    const isTransferring =
      typeof effectiveProgress === 'number' &&
      effectiveProgress >= 0 &&
      effectiveProgress < 100;

    if (message.mediaType === 'image') {
      return (
        <div className="space-y-1.5">
          <button
            type="button"
            onClick={() => onOpenImage(message)}
            className="block w-full text-left rounded-2xl overflow-hidden bg-black/25 focus:outline-none focus:ring-2 focus:ring-white/60 transition-transform active:scale-[0.98]"
            aria-label={`View picture ${message.fileName || ''}`.trim()}
          >
            {thumbUrl ? (
              <img
                src={thumbUrl}
                alt={message.fileName || 'Shared picture'}
                loading="lazy"
                decoding="async"
                className="max-h-64 w-full object-cover rounded-2xl"
              />
            ) : (
              <div className="w-56 h-40 flex flex-col items-center justify-center gap-2 opacity-75 px-4">
                <ImageIcon className="w-8 h-8" />
                <span className="text-xs text-center truncate max-w-full">
                  {message.fileName || 'Receiving picture...'}
                </span>
              </div>
            )}
          </button>

          {isTransferring && (
            <div className="space-y-1 px-1">
              <div className="h-1.5 w-full rounded-full bg-black/30 overflow-hidden">
                <div
                  className="h-full bg-emerald-400 transition-[width] duration-150"
                  style={{ width: `${effectiveProgress}%` }}
                />
              </div>
              <p className="text-[11px] opacity-75 tabular-nums">
                Encrypting &amp; transferring ({effectiveProgress}%)
              </p>
            </div>
          )}

          {message.content ? (
            <p className="text-base leading-relaxed break-words pt-1">{message.content}</p>
          ) : null}
        </div>
      );
    }

    const handleDownloadFile = async () => {
      if (!message.attachmentId) return;
      const rec = await storageManager.getMediaBlob(message.attachmentId);
      if (rec) {
        triggerBlobDownload(rec.blob, message.fileName || rec.fileName);
        notificationManager.show('File saved to downloads', 'success');
        return;
      }
      void connectionManager.requestAttachmentIfMissing(message);
      notificationManager.show('Downloading encrypted file from peer...', 'info');
    };

    const sizeLabel = formatFileSize(message.fileSize);

    return (
      <div className="space-y-2 min-w-[200px]">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-black/25 flex items-center justify-center shrink-0">
            <FileIcon className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-bold truncate">
              {message.fileName || 'Encrypted file'}
            </p>
            <p className="text-xs opacity-75 truncate tabular-nums">
              {sizeLabel || 'File attachment'}
              {isTransferring ? ` · ${effectiveProgress}%` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleDownloadFile()}
            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-full bg-black/25 hover:bg-black/40 flex items-center justify-center shrink-0 transition-colors"
            title="Download File"
            aria-label={`Download ${message.fileName || 'file'}`}
          >
            <Download className="w-4 h-4" />
          </button>
        </div>

        {isTransferring && (
          <div className="h-1.5 w-full rounded-full bg-black/30 overflow-hidden">
            <div
              className="h-full bg-emerald-400 transition-[width] duration-150"
              style={{ width: `${effectiveProgress}%` }}
            />
          </div>
        )}

        {message.content ? (
          <p className="text-base leading-relaxed break-words">{message.content}</p>
        ) : null}
      </div>
    );
  }
);
