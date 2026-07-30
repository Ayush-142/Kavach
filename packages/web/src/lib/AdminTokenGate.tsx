"use client";

import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ADMIN_TOKEN_STORAGE_KEY } from "./adminClient";

const AdminTokenContext = createContext<string | null>(null);

/** Reads the admin token stashed by AdminTokenGate below. Never call outside its subtree. */
export function useAdminToken(): string {
  const token = useContext(AdminTokenContext);
  if (!token) throw new Error("useAdminToken() called outside AdminTokenGate");
  return token;
}

/**
 * sessionStorage (not localStorage) so the token doesn't persist across browser
 * restarts. Deliberately simple for a single local operator - no login flow, no
 * server-side proxy hiding the token from client JS (see adminClient.ts's comment).
 */
export function AdminTokenGate({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [input, setInput] = useState("");

  useEffect(() => {
    setToken(sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY));
    setReady(true);
  }, []);

  if (!ready) return null;

  if (!token) {
    const onSubmit = (e: FormEvent) => {
      e.preventDefault();
      const trimmed = input.trim();
      if (!trimmed) return;
      sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, trimmed);
      setToken(trimmed);
    };
    return (
      <div style={{ maxWidth: 420, margin: "4rem auto", fontFamily: "system-ui, sans-serif" }}>
        <h1 style={{ fontSize: "1.25rem" }}>Kavach Admin</h1>
        <p style={{ color: "#666" }}>Enter the gateway&apos;s ADMIN_TOKEN to continue.</p>
        <form onSubmit={onSubmit} style={{ display: "flex", gap: "0.5rem" }}>
          <input
            type="password"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Admin token"
            style={{ flex: 1, padding: "0.5rem" }}
            autoFocus
          />
          <button type="submit" style={{ padding: "0.5rem 1rem" }}>
            Continue
          </button>
        </form>
      </div>
    );
  }

  return <AdminTokenContext.Provider value={token}>{children}</AdminTokenContext.Provider>;
}
