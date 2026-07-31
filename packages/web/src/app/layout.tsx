import type { ReactNode } from "react";
import "./globals.css";

export const metadata = {
  title: "Kavach — LLM Security Gateway",
  description:
    "Prompt-injection firewall for LLM APIs: a drop-in, OpenAI-compatible proxy that detects and blocks prompt injection before it reaches the model.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", margin: 0 }}>{children}</body>
    </html>
  );
}
