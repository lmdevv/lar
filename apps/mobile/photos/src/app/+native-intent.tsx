import { pathFor } from "@/lib/app-link";

export const redirectSystemPath = ({
  path,
  initial,
}: {
  readonly path: string;
  readonly initial: boolean;
}): string | null => pathFor(path, initial);
