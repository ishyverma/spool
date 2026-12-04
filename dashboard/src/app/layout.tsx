import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Sidebar } from "@/components/sidebar";
import { engineConfig } from "@/lib/spool";
import "./globals.css";

export const metadata: Metadata = { title: "Spool", description: "Durable runs, step by step" };

export default function RootLayout({ children }: { readonly children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div className="shell">
          <Sidebar engineUrl={engineConfig().url} />
          <main className="main">{children}</main>
        </div>
      </body>
    </html>
  );
}
