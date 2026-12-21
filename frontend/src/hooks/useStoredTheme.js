import { useEffect, useLayoutEffect, useState } from 'react';

const THEME_KEY = 'dashboard-theme';
const isTheme = (value) => value === 'light' || value === 'dark';

/**
 * App-wide persisted theme (light/dark) for standalone auth pages, kept in sync
 * across tabs. Mirrors the behaviour of the Login page.
 */
export default function useStoredTheme() {
  const [theme, setTheme] = useState('light');

  useLayoutEffect(() => {
    try {
      const saved = window.localStorage.getItem(THEME_KEY);
      if (isTheme(saved)) {setTheme(saved);}
    } catch {
      // Storage may be unavailable in private/restricted browsing contexts.
    }
  }, []);

  useEffect(() => {
    const handleStorage = (event) => {
      if (event.key === THEME_KEY && isTheme(event.newValue)) {setTheme(event.newValue);}
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, []);

  return theme;
}
