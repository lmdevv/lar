import { Input as InputPrimitive } from "@base-ui/react/input";
import { cn } from "@/lib/utils";
import { cva } from "class-variance-authority";
import type { VariantProps } from "class-variance-authority";
import type { ComponentProps, ReactNode } from "react";

const fieldVariants = cva(
  "flex w-full shrink-0 items-center gap-2.5 rounded-sm border-field border-transparent bg-surface text-text transition-colors has-[input:focus-visible]:border-accent has-[input:focus-visible]:bg-bg has-[input[aria-invalid=true]]:border-danger has-[input[aria-invalid=true]]:bg-bg has-[input:disabled]:opacity-(--opacity-disabled) [&_svg]:shrink-0 [&_svg]:text-text-muted",
  {
    variants: {
      size: {
        sm: "h-9 px-3 text-base/sm [&_svg:not([class*='size-'])]:size-4",
        md: "h-row px-3 text-base/sm [&_svg:not([class*='size-'])]:size-4",
        lg: "h-11 px-3.5 text-md/base [&_svg:not([class*='size-'])]:size-4",
      },
    },
    defaultVariants: { size: "lg" },
  },
);

/** Props for {@link Input}; `start` renders inside the field, before the text. */
export type InputProps = Omit<InputPrimitive.Props, "size"> &
  VariantProps<typeof fieldVariants> & {
    readonly start?: ReactNode;
    readonly fieldClassName?: string;
  };

/** A labelled-elsewhere text input with an optional leading adornment. */
export function Input({ className, fieldClassName, size, start, ...props }: InputProps) {
  return (
    <div data-slot="input-field" className={cn(fieldVariants({ size }), fieldClassName)}>
      {start}
      <InputPrimitive
        data-slot="input"
        className={cn(
          "h-full min-w-0 grow bg-transparent outline-none placeholder:text-text-muted",
          className,
        )}
        {...props}
      />
    </div>
  );
}

/** The small label above a field. */
export function FieldLabel({
  htmlFor,
  className,
  children,
  ...props
}: ComponentProps<"label"> & { readonly htmlFor: string }) {
  return (
    <label
      htmlFor={htmlFor}
      className={cn("font-sans text-sm/xs font-medium text-text", className)}
      {...props}
    >
      {children}
    </label>
  );
}

/** Help or error text under a field. Set `tone="danger"` for errors. */
export function FieldHint({
  className,
  tone = "muted",
  ...props
}: ComponentProps<"p"> & { readonly tone?: "muted" | "danger" }) {
  return (
    <p
      className={cn(
        "font-sans text-sm/xs",
        tone === "danger" ? "text-danger" : "text-text-muted",
        className,
      )}
      {...props}
    />
  );
}
