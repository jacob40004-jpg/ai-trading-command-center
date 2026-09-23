import { useSyncExternalStore } from "react";

// Which account profile the journal/analytics panels show. Never mixes profiles.
const KEY = "tcc.journalProfile";
let current = (() => {
  try {
    return localStorage.getItem(KEY) ?? "dev";
  } catch {
    return "dev";
  }
})();
const listeners = new Set<() => void>();

export const journalProfile = {
  get: () => current,
  set(p: string) {
    current = p;
    try {
      localStorage.setItem(KEY, p);
    } catch {
      /* storage unavailable */
    }
    listeners.forEach((l) => l());
  },
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

export const useJournalProfile = () => useSyncExternalStore(journalProfile.subscribe, journalProfile.get);
