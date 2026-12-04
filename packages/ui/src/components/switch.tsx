import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cn } from "@lar-media/ui/lib/utils";

export function Switch({ className, ...props }: SwitchPrimitive.Root.Props) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "flex h-6.5 w-11 shrink-0 cursor-pointer items-center rounded-switch bg-hairline p-0.75 transition-colors data-checked:bg-accent disabled:cursor-not-allowed disabled:opacity-(--opacity-disabled)",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb className="size-5 rounded-switch-thumb bg-text-muted transition-transform data-checked:translate-x-4.5 data-checked:bg-on-accent" />
    </SwitchPrimitive.Root>
  );
}
