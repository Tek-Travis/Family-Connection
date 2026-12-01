/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState } from 'react';

export const BRAND_LOGO_SRC =
  '/assets/aistudio/Copilot_20260328_140922_-_Copy_4513209b.png';

interface BrandLogoProps {
  variant: 'splash' | 'header';
  className?: string;
}

export const BrandLogo: React.FC<BrandLogoProps> = ({ variant, className = '' }) => {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <span
        className={`font-bold font-display tracking-tight text-white select-none soft-logo-shadow ${
          variant === 'splash'
            ? 'text-4xl sm:text-5xl'
            : 'text-xl sm:text-2xl whitespace-nowrap'
        } ${className}`}
      >
        Family Connection
      </span>
    );
  }

  if (variant === 'splash') {
    return (
      <div
        className={`flex items-center justify-center w-full max-w-[min(88vw,22rem)] h-[clamp(6.5rem,28vw,9.5rem)] overflow-visible ${className}`}
      >
        <img
          src={BRAND_LOGO_SRC}
          alt="Family Connection"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="w-[min(88vw,22rem)] max-h-[42vh] aspect-square object-contain shrink-0 pointer-events-none select-none soft-logo-shadow"
        />
      </div>
    );
  }

  return (
    <div
      className={`flex items-center justify-center h-11 sm:h-13 max-w-[46vw] sm:max-w-[220px] overflow-visible ${className}`}
    >
      <img
        src={BRAND_LOGO_SRC}
        alt="Family Connection"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="w-[clamp(7.5rem,38vw,13rem)] aspect-square object-contain shrink-0 pointer-events-none select-none soft-logo-shadow"
      />
    </div>
  );
};
