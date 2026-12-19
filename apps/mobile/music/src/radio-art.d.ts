/** Metro registers each bundled SVG as a local asset for Expo Image. */
declare module "*.svg" {
  const asset: number;
  export default asset;
}
