import type { ReactNode } from "react";
import Link from "next/link";
import { AdminTokenGate } from "@/lib/AdminTokenGate";

export const metadata = {
  title: "Kavach Admin",
  description: "Kavach gateway dashboard - per-key stats, review queue, live config editing.",
};

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return (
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
        <Link href="/dashboard">Overview</Link>
        <Link href="/dashboard/review">Review Queue</Link>
        <Link href="/dashboard/keys">Keys</Link>
      </nav>
      <main style={{ padding: "1.5rem" }}>{children}</main>
    </AdminTokenGate>
  );
}
