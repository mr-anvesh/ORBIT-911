'use client';

import { useEffect, useState } from 'react';

export default function BarVisualizer({ volume = 0, isActive = false }) {
  const [bars, setBars] = useState(Array(12).fill(4));

  useEffect(() => {
    if (!isActive) {
      setBars(Array(12).fill(4));
      return;
    }

    const interval = setInterval(() => {
      setBars(prev => prev.map(() => {
        const base = 4;
        const random = Math.random() * 20;
        const volEffect = volume * 100;
        return Math.max(base, Math.min(60, base + random + volEffect));
      }));
    }, 100);

    return () => clearInterval(interval);
  }, [isActive, volume]);

  return (
    <div style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      gap: '4px',
      height: '80px',
      width: '100%',
    }}>
      {bars.map((height, i) => (
        <div
          key={i}
          style={{
            width: '3px',
            height: `${height}px`,
            background: isActive ? 'var(--red)' : 'var(--border-strong)',
            borderRadius: '2px',
            transition: 'height 0.1s ease-out, background 0.3s ease',
            opacity: isActive ? 1 : 0.3,
          }}
        />
      ))}
    </div>
  );
}
