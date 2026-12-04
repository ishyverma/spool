"use client";

import { Activity, CircleAlert, LayoutGrid, ListTree, Spool } from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Suspense } from "react";

const ICON = { size: 18, strokeWidth: 1.5, nonScalingStroke: true } as const;

/** The navigation; the current page is marked with aria-current, which styles it. */
function Nav() {
  const path = usePathname();
  const failed = useSearchParams().get("status") === "failed";
  const current = (active: boolean) => (active ? ("page" as const) : undefined);
  return (
    <nav className="nav" aria-label="Main">
      <span className="nav-label">Monitor</span>
      <Link href="/" aria-current={current(path === "/")}>
        <LayoutGrid {...ICON} /> Overview
      </Link>
      <Link href="/runs" aria-current={current(path.startsWith("/runs") && !failed)}>
        <ListTree {...ICON} /> Runs
      </Link>
      <Link href="/runs?status=failed" aria-current={current(path === "/runs" && failed)}>
        <CircleAlert {...ICON} /> Failed
      </Link>
    </nav>
  );
}

export function Sidebar({ engineUrl }: { readonly engineUrl: string }) {
  return (
    <aside className="sidebar">
      <Link href="/" className="brand">
        <span className="brand-mark">
          <Spool size={18} strokeWidth={2} nonScalingStroke />
        </span>
        Spool
      </Link>
      {/* useSearchParams needs a boundary so the rest of the page can still be static. */}
      <Suspense fallback={<nav className="nav" />}>
        <Nav />
      </Suspense>
      <div className="sidebar-card">
        <div className="live">
          <Activity size={16} strokeWidth={2} nonScalingStroke color="var(--ok)" /> Engine
        </div>
        <p className="muted mono" style={{ margin: "6px 0 0", overflowWrap: "anywhere" }}>
          {engineUrl}
        </p>
      </div>
    </aside>
  );
}
