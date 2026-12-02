import { PublicKey } from "@solana/web3.js";

export const MINTS = {
  /// NEAR Omni Bridge ZEC: classic SPL Token, 8 decimals (the zatoshi unit), no freeze authority.
  zec: new PublicKey("A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS"),
  usdc: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
  wsol: new PublicKey("So11111111111111111111111111111111111111112"),
};

export const MARKETS = {
  orca: {
    solUsdc: new PublicKey("Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"),
    zecUsdc: new PublicKey("GTHKH8s82ZR8GTSFZ1dUu6wfdxhy59wpMShxzG5zjiPm"),
    zecSol: new PublicKey("2TAgfogn8JRwwTnsGKUa6WUT5Xdv1iMEzfEDMor68X9C"),
  },
  meteora: {
    zecSol: new PublicKey("8eybKAvjKJryVweQLg8SRgwUfdP7wHYJ5yyqgfE82DQA"),
  },
  raydium: {
    solUsdc: new PublicKey("58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2"),
    solUsdcLpMint: new PublicKey("8HoQnePLqPj4M7PUDzfw8e3Ymdwgc7NLGnaTUapubyvu"),
  },
};
