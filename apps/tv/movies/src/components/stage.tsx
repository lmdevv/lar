import { useServer } from "@lar-media/mobile-core/connection";
import { artworkUrl } from "@lar-media/movies-core/artwork";
import type { TitleCard } from "@lar-media/movies-core/catalog";
import { TvArtBackdrop } from "@lar-media/tv-ui/backdrop";
import { Stage, StageBilling } from "@lar-media/tv-ui/stage";
import type { ReactNode } from "react";

/** What a stage says about a title. */
export interface Billing {
  /** Whose artwork and name the stage shows. */
  readonly title: Pick<TitleCard, "name" | "artwork">;
  readonly facts: string;
  readonly detail?: string | undefined;
}

/** Props for `TitleBilling`. */
export interface TitleBillingProps {
  readonly billing: Billing;
  readonly detailLines?: number;
  /** Moves the words down, into the place of actions that are out of sight. */
  readonly settle?: number;
}

/** A title's logo or name, with its facts and a line or paragraph. */
export function TitleBilling({ billing, detailLines, settle }: TitleBillingProps) {
  const server = useServer();
  const { title, facts, detail } = billing;

  return (
    <StageBilling
      name={title.name}
      logoUrl={artworkUrl(server.mediaUrl, title.artwork.logo, "card")}
      facts={facts}
      detail={detail}
      detailLines={detailLines}
      settle={settle}
    />
  );
}

/** Props for `TitleStage`. */
export interface TitleStageProps extends TitleBillingProps {
  /** Actions under the billing. */
  readonly children?: ReactNode;
  readonly shelves: ReactNode;
}

/** A title billed over its backdrop, with shelves beneath. */
export function TitleStage({ children, shelves, ...billing }: TitleStageProps) {
  const server = useServer();

  return (
    <Stage
      backdrop={
        <TvArtBackdrop
          extent="stage"
          imageUrl={artworkUrl(server.mediaUrl, billing.billing.title.artwork.backdrop, "backdrop")}
        />
      }
      shelves={shelves}
    >
      <TitleBilling {...billing} />
      {children}
    </Stage>
  );
}

/** The height of a row of actions and the space above it, which a settled billing takes over. */
export const ACTIONS_HEIGHT = 100;
