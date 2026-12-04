"use client";

import { ChevronRight, Search } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type SyntheticEvent } from "react";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Crumb {
  readonly label: string;
  readonly href?: string;
}

/** Where you are, and a box that opens a run by its id. */
export function Topbar({ crumbs }: { readonly crumbs: readonly Crumb[] }) {
  const router = useRouter();
  const [value, setValue] = useState("");
  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    const id = value.trim();
    router.push(UUID.test(id) ? `/runs/${id}` : `/runs?workflow=${encodeURIComponent(id)}`);
  };
  return (
    <div className="topbar">
      <div className="crumbs">
        {crumbs.map((crumb, index) => (
          <span key={crumb.label} className="crumbs">
            {index > 0 && <ChevronRight size={14} strokeWidth={1.5} nonScalingStroke />}
            {crumb.href === undefined ? (
              <strong>{crumb.label}</strong>
            ) : (
              <Link href={crumb.href}>{crumb.label}</Link>
            )}
          </span>
        ))}
      </div>
      <form className="search" role="search" onSubmit={submit}>
        <Search size={16} strokeWidth={1.5} nonScalingStroke />
        <input
          aria-label="Open a run by id, or find runs by workflow"
          placeholder="Run id or workflow…"
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
        <span className="kbd">↵</span>
      </form>
    </div>
  );
}
