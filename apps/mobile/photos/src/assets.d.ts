/** Images bundled with the app resolve to Metro asset IDs. */
declare module "*.png" {
  const source: number;
  export default source;
}

declare module "*.css";
