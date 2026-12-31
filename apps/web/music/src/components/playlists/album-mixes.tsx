import { mixId } from "@lar-media/player/home-shelves";
import type { Mix } from "@lar-media/player/home-shelves";

import {
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { useMixes } from "@/lib/mixes-context";

/**
 * "Play mix" in an album's menu: plays the mix of the album's genre or of its decade. Its row is
 * there while the album loads, disabled until a mix is known, so no other item moves.
 */
export function AlbumMixMenu({ mixes }: { readonly mixes: ReadonlyArray<Mix> }) {
  const { playMix } = useMixes();

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={mixes.length === 0}>Play mix</DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {mixes.map((mix) => (
          <DropdownMenuItem key={mixId(mix)} onClick={() => playMix(mix)}>
            <span className="max-w-60 truncate">{mix.title}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
