import { cn } from "@lar-media/ui/lib/utils";
import type { ReactNode } from "react";

/**
 * A data table drawn as flex rows, so columns are fixed-width lanes that line up across rows. Put a
 * {@link TableHead} and a {@link TableBody} in it.
 */
export function Table({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <table aria-label={label} className="flex min-w-0 flex-col gap-1 overflow-x-auto">
      {children}
    </table>
  );
}

/** The header row of a {@link Table}. */
export function TableHead({ children }: { readonly children: ReactNode }) {
  return (
    <thead>
      <tr className="flex h-8 shrink-0 items-center gap-3 px-3">{children}</tr>
    </thead>
  );
}

/** A small-caps column label; size it with a width class to set the column's lane. */
export function Column({
  className,
  children,
}: {
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  return (
    <th
      scope="col"
      className={cn(
        "shrink-0 text-start font-sans text-micro/caption font-semibold tracking-eyebrow text-text-muted uppercase",
        className,
      )}
    >
      {children}
    </th>
  );
}

/** The body of a {@link Table}, holding its {@link TableRow}s. */
export function TableBody({ children }: { readonly children: ReactNode }) {
  return <tbody className="flex flex-col gap-1">{children}</tbody>;
}

/** A body row of a {@link Table}. */
export function TableRow({ children }: { readonly children: ReactNode }) {
  return <tr className="flex h-13 shrink-0 items-center gap-3 px-3">{children}</tr>;
}

/** A cell in a {@link TableRow}; give it the same width class as its column. */
export function Cell({
  className,
  children,
}: {
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  return <td className={cn("min-w-0 shrink-0", className)}>{children}</td>;
}

/** A colored dot before a status word, such as Ready or Scanning. */
export function StatusDot({ tone }: { readonly tone: "success" | "danger" }) {
  return (
    <span
      aria-hidden
      className={cn(
        "size-1.5 shrink-0 rounded-pill",
        tone === "success" ? "bg-success" : "bg-danger",
      )}
    />
  );
}
