/** Bundled image assets (Metro resolves these to an asset id). */
declare module '*.png' {
  const source: number;
  export default source;
}
