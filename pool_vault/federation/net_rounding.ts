// Rounded window nets.

export function ditherRound(x: bigint, step: bigint, random: (maxExclusive: number) => number): bigint {
  if (step <= 0n) throw new Error("the rounding step must be positive");
  if (step > BigInt(2 ** 48)) throw new Error("the rounding step is too large to draw a uniform fraction of");
  const floor = floorDiv(x, step) * step;
  const fraction = x - floor;
  return BigInt(random(Number(step))) < fraction ? floor + step : floor;
}

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && (a < 0n) !== (b < 0n) ? q - 1n : q;
}

/// This window's target net and the relayer's part in it.
export function coverForWindow(args: {
  usersNet: bigint;
  carry: bigint;
  step: bigint;
  bootstrap?: bigint;
  random: (maxExclusive: number) => number;
}): { target: bigint; cover: bigint } {
  const target = ditherRound(args.usersNet + args.carry, args.step, args.random) + (args.bootstrap ?? 0n);
  return { target, cover: target - args.usersNet };
}

/// The carry after a window, from what the relayer itself actually moved.
export function carryAfter(args: { carry: bigint; relayerNet: bigint; bootstrap?: bigint }): bigint {
  return args.carry - (args.relayerNet - (args.bootstrap ?? 0n));
}

const RATE_SCALE = 1_000_000_000_000n;
const convert = (amount: bigint, rate: bigint) => (amount * rate) / RATE_SCALE;

export interface CoverNote {
  leafIndex: number;
  amount: bigint;
}

export interface CoverPlan {
  first: { direction: "allocate" | "redeem"; spend: number[]; split?: bigint };
  /// The rest to convert back, in the first step's output units.
  second?: { direction: "allocate" | "redeem"; amount: bigint };
  /// The value this moves into the vault (negative: out of it).
  net: bigint;
  extra?: bigint;
}

export function planCover(args: {
  cover: bigint;
  valueNotes: CoverNote[];
  shareNotes: CoverNote[];
  allocateRate: bigint;
  redeemRate: bigint;
  /// The rounding step: what an excess allocation may be a multiple of when nothing can be redeemed.
  step?: bigint;
}): CoverPlan | null {
  const { cover, allocateRate, redeemRate } = args;
  if (cover === 0n) return null;
  if (cover > 0n) {
    const exact = exactNotes(args.valueNotes, cover);
    if (exact) return { first: { direction: "allocate", spend: exact }, net: cover };
    if (redeemRate === 0n) {
      const step = args.step;
      if (!step) return null;
      const aligned = coveringNotes(args.valueNotes, (notes) => sum(notes) >= cover && (sum(notes) - cover) % step === 0n);
      if (!aligned) return null;
      return { first: { direction: "allocate", spend: aligned.map((n) => n.leafIndex) }, net: sum(aligned), extra: sum(aligned) - cover };
    }
    const covering = coveringNotes(args.valueNotes, (notes) => sum(notes) > cover);
    if (!covering) return null;
    const allIn = sum(covering);
    const out = convert(allIn, allocateRate);
    const back = allIn - cover;
    let rest = ceilDiv(back * RATE_SCALE, redeemRate);
    if (rest > out) rest = out;
    if (rest > 0n && abs(convert(rest - 1n, redeemRate) - back) < abs(convert(rest, redeemRate) - back)) rest -= 1n;
    const net = allIn - convert(rest, redeemRate);
    return {
      first: { direction: "allocate", spend: covering.map((n) => n.leafIndex), split: out - rest },
      ...(rest > 0n ? { second: { direction: "redeem" as const, amount: rest } } : {}),
      net,
    };
  }
  const want = -cover;
  const covering = coveringNotes(args.shareNotes, (notes) => convert(sum(notes), redeemRate) >= want);
  if (!covering) return null;
  const valueOut = convert(sum(covering), redeemRate);
  const rest = valueOut - want;
  return {
    first: { direction: "redeem", spend: covering.map((n) => n.leafIndex), split: want },
    ...(rest > 0n ? { second: { direction: "allocate" as const, amount: rest } } : {}),
    net: -want,
  };
}

const sum = (notes: CoverNote[]) => notes.reduce((a, n) => a + n.amount, 0n);
const abs = (x: bigint) => (x < 0n ? -x : x);
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

function exactNotes(notes: CoverNote[], amount: bigint): number[] | null {
  const single = notes.find((n) => n.amount === amount);
  if (single) return [single.leafIndex];
  for (let i = 0; i < notes.length; i++) {
    for (let j = i + 1; j < notes.length; j++) {
      if (notes[i].amount + notes[j].amount === amount) return [notes[i].leafIndex, notes[j].leafIndex];
    }
  }
  return null;
}

function coveringNotes(notes: CoverNote[], enough: (notes: CoverNote[]) => boolean): CoverNote[] | null {
  const sorted = notes.filter((n) => n.amount > 0n).sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0));
  const single = sorted.find((n) => enough([n]));
  if (single) return [single];
  let best: CoverNote[] | null = null;
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const pair = [sorted[i], sorted[j]];
      if (enough(pair) && (!best || sum(pair) < sum(best))) best = pair;
    }
  }
  return best;
}
