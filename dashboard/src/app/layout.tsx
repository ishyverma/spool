import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = { title: "Spool", description: "Durable runs, step by step" };

export default function RootLayout({ children }: { readonly children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="top">
          <Link href="/" className="brand">
            Spool
          </Link>
          <nav>
            <Link href="/">Runs</Link>
            <Link href="/?status=failed">Failed</Link>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
