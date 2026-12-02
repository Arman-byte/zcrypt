// The two proving libraries ship no types.
declare module "circomlibjs";
declare module "snarkjs";

/// Set by vite.config.ts at build time. True only in a playground build.
declare const __PLAYGROUND__: boolean;
/// Set by vite.config.ts at build time.
declare const __DEMO__: boolean;

/// bs58 4.x ships no types; scripts/one_click.ts uses these two.
declare module "bs58" {
  const bs58: { encode(bytes: Uint8Array): string; decode(text: string): Uint8Array };
  export default bs58;
}
