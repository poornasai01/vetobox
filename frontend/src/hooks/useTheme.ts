import { useEffect, useState } from "react";

export type Theme = "dark" | "light";

const STORAGE_KEY = "vetobox.theme";

function readTheme(): Theme {
  try {
    const saved = window.localStorage.getItem(
      STORAGE_KEY,
    );

    return saved === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function useTheme() {
  const [theme, setTheme] =
    useState<Theme>(readTheme);

  useEffect(() => {
    document.documentElement.dataset.theme =
      theme;

    document.documentElement.style.colorScheme =
      theme;

    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        theme,
      );
    } catch {
      // Theme switching remains available
      // even if browser storage is disabled.
    }
  }, [theme]);

  function toggleTheme(): void {
    setTheme((current) =>
      current === "dark" ? "light" : "dark",
    );
  }

  return {
    theme,
    toggleTheme,
  };
}