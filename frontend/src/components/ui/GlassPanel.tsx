import type { ReactNode } from "react";

import { motion } from "motion/react";

interface GlassPanelProps {
  children: ReactNode;
  className?: string;
  delay?: number;
}

export function GlassPanel({
  children,
  className = "",
  delay = 0,
}: GlassPanelProps) {
  return (
    <motion.section
      className={`glass-panel ${className}`}
      initial={{
        opacity: 0,
        y: 12,
      }}
      animate={{
        opacity: 1,
        y: 0,
      }}
      transition={{
        duration: 0.4,
        delay,
        ease: [0.22, 1, 0.36, 1],
      }}
    >
      {children}
    </motion.section>
  );
}