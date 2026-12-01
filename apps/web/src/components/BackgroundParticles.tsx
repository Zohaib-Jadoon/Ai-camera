'use client';

import { motion } from 'framer-motion';

interface Particle {
  id: number;
  x: number;
  y: number;
  size: number;
  duration: number;
  delay: number;
  driftX: number;
}

function pseudoRandom(seed: number): number {
  const value = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return value - Math.floor(value);
}

const PARTICLES: Particle[] = Array.from({ length: 40 }, (_, i) => ({
  id: i,
  x: pseudoRandom(i * 6 + 1) * 100,
  y: pseudoRandom(i * 6 + 2) * 100,
  size: pseudoRandom(i * 6 + 3) * 2.5 + 0.5,
  duration: pseudoRandom(i * 6 + 4) * 20 + 15,
  delay: pseudoRandom(i * 6 + 5) * -20,
  driftX: pseudoRandom(i * 6 + 6) * 40 - 20,
}));

export default function BackgroundParticles() {
  return (
    <div className="fixed inset-0 pointer-events-none overflow-hidden z-0 bg-[#050814]">
      <div className="absolute top-[-15%] left-[20%] w-[800px] h-[600px] bg-sky-600/10 rounded-full blur-[160px]" />
      <div className="absolute top-[40%] right-[-10%] w-[600px] h-[600px] bg-indigo-600/10 rounded-full blur-[150px]" />
      <div className="absolute bottom-[-10%] left-[-10%] w-[700px] h-[500px] bg-sky-900/10 rounded-full blur-[180px]" />

      <div className="absolute inset-0 bg-[linear-gradient(to_right,#1e293b15_1px,transparent_1px),linear-gradient(to_bottom,#1e293b15_1px,transparent_1px)] bg-[size:5rem_5rem] [mask-image:radial-gradient(ellipse_70%_60%_at_50%_40%,#000_60%,transparent_100%)] opacity-30" />

      {PARTICLES.map((p) => (
        <motion.div
          key={p.id}
          className="absolute rounded-full bg-slate-400/30"
          style={{
            left: `${p.x}%`,
            top: `${p.y}%`,
            width: p.size,
            height: p.size,
          }}
          animate={{
            y: [0, -150],
            x: [0, p.driftX],
            opacity: [0, 0.7, 0],
          }}
          transition={{
            duration: p.duration,
            repeat: Infinity,
            delay: p.delay,
            ease: 'linear',
          }}
        />
      ))}
    </div>
  );
}
