import { createContext } from 'react';

// Only hosts that page their transcript provide this context.
export const TranscriptHistory = createContext<{
  sessionId: string;
  loadOlder?: () => void;
} | null>(null);
