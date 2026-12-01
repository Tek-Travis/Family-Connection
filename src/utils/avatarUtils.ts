/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Center-crops and resizes an uploaded image file to a compact square JPEG Data URL
 * so profile pictures fit cleanly in local storage and sync quickly over P2P.
 */
export async function resizeAvatarFileToDataUrl(
  file: File,
  targetSize = 160,
  quality = 0.82
): Promise<string> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Please select a valid image file');
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Could not read image file'));
      }
    };
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Could not decode selected image'));
    el.src = dataUrl;
  });

  const canvas = document.createElement('canvas');
  canvas.width = targetSize;
  canvas.height = targetSize;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return dataUrl;
  }

  const srcWidth = img.naturalWidth || img.width;
  const srcHeight = img.naturalHeight || img.height;
  const side = Math.min(srcWidth, srcHeight);
  const sx = Math.max(0, (srcWidth - side) / 2);
  const sy = Math.max(0, (srcHeight - side) / 2);

  ctx.clearRect(0, 0, targetSize, targetSize);
  ctx.drawImage(img, sx, sy, side, side, 0, 0, targetSize, targetSize);

  return canvas.toDataURL('image/jpeg', quality);
}
