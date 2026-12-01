/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState } from 'react';

interface AvatarProps {
  name?: string;
  avatarDataUrl?: string | null;
  className?: string;
  style?: React.CSSProperties;
  fallbackTextClassName?: string;
  alt?: string;
}

export const Avatar: React.FC<AvatarProps> = ({
  name = '?',
  avatarDataUrl,
  className = 'w-10 h-10 text-base',
  style,
  fallbackTextClassName = '',
  alt,
}) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [avatarDataUrl]);

  const initial = (name.trim().substring(0, 1) || '?').toUpperCase();
  const showImage = Boolean(avatarDataUrl && !imgFailed);

  return (
    <div
      className={`rounded-full overflow-hidden flex items-center justify-center font-bold font-display shrink-0 select-none soft-avatar-shadow ${className}`}
      style={style}
    >
      {showImage ? (
        <img
          src={avatarDataUrl!}
          alt={alt || name || 'Profile picture'}
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className="w-full h-full object-cover"
        />
      ) : (
        <span className={fallbackTextClassName}>{initial}</span>
      )}
    </div>
  );
};
