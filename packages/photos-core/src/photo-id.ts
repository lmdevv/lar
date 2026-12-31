import { Schema } from "effect";

/** A photo's id as the server's commands take it. The server checks that there is such a photo. */
export const PhotoId = Schema.String.pipe(Schema.brand("Id<photos>"));

export type PhotoId = typeof PhotoId.Type;
