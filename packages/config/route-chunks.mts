const splitImporter = /(const \$\$split\w+Importer = )\(\) => (import\([^;\r\n]+\));/gu;

/** Wraps TanStack's generated importers so missing chunks use Lar's reload policy. */
export const guardRouteChunks = () => ({
  name: "lar:guard-route-chunks",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!id.includes("/src/routes/")) return;
    const guarded = code.replaceAll(splitImporter, "$1guardRouteImport(() => $2);");

    if (guarded === code) return;

    return `import { guardRouteImport } from "@lar-media/ui/lib/stale-build";\n${guarded}`;
  },
});
