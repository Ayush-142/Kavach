import type { ReactNode } from "react";
import Link from "next/link";
import { AdminTokenGate } from "@/lib/AdminTokenGate";

export const metadata = {
  title: "Kavach Admin",
  description: "Kavach gateway dashboard - per-key stats, review queue, live config editing.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", margin: 0 }}>
        <AdminTokenGate>
          <nav
            style={{
              display: "flex",
              gap: "1.5rem",
              padding: "1rem 1.5rem",
              borderBottom: "1px solid #ddd",
              alignItems: "center",
            }}
          >
            <strong>Kavach</strong>
            <Link href="/">Overview</Link>
            <Link href="/review">Review Queue</Link>
            <Link href="/keys">Keys</Link>
          </nav>
          <main style={{ padding: "1.5rem" }}>{children}</main>
        </AdminTokenGate>
      </body>
    </html>
  );
}
