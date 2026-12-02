/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { MAX_MEDIA_FILE_BYTES } from '../types.ts';

export function validateAttachmentFile(
  file: File,
  options?: { imageOnly?: boolean }
): string | null {
  if (!file || file.size <= 0) {
    return 'Selected file is empty.';
  }
  if (file.size > MAX_MEDIA_FILE_BYTES) {
    return 'File exceeds the 250 MB size limit.';
  }
  if (options?.imageOnly && !(file.type || '').startsWith('image/')) {
    return 'Family Group chat supports pictures (images) only.';
  }
  return null;
}

export function formatFileSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export async function createImageThumbnailDataUrl(
  file: Blob,
  maxDimension = 320
): Promise<string | undefined> {
  if (
    typeof document === 'undefined' ||
    !(file.type || '').startsWith('image/')
  ) {
    return undefined;
  }

  let bitmap: ImageBitmap | null = null;
  let objectUrl: string | null = null;
  try {
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(file);
    } else {
      objectUrl = URL.createObjectURL(file);
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Failed to decode image'));
        el.src = objectUrl!;
      });
      const scale = Math.min(1, maxDimension / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
      const w = Math.max(1, Math.round((img.naturalWidth || maxDimension) * scale));
      const h = Math.max(1, Math.round((img.naturalHeight || maxDimension) * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) return undefined;
      ctx.drawImage(img, 0, 0, w, h);
      return canvas.toDataURL('image/jpeg', 0.72);
    }

    const scale = Math.min(
      1,
      maxDimension / Math.max(bitmap.width || 1, bitmap.height || 1)
    );
    const width = Math.max(1, Math.round((bitmap.width || maxDimension) * scale));
    const height = Math.max(1, Math.round((bitmap.height || maxDimension) * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(bitmap, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', 0.72);
  } catch {
    return undefined;
  } finally {
    if (bitmap && typeof bitmap.close === 'function') {
      bitmap.close();
    }
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

export function triggerBlobDownload(blob: Blob, fileName: string): void {
  if (typeof document === 'undefined') return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName || `download-${Date.now()}`;
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 4000);
}
