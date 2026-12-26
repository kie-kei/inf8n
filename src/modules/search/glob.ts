import { input } from "../../shared/validation.ts";

export function validateSearchText(value: unknown, max: number) {
  input(typeof value === "string" && value.length && value.length <= 2*max &&
    value.isWellFormed() && !value.includes("\0") && [...value].length <= max);
  return value;
}

// Bit-parallel automaton: bit i is active just before token i. Masks are
// bounded by 512 bits, so each path code point takes constant work, with
// no recursion or retries. **/ can exit only at a segment boundary.
export function glob(value: unknown) {
  const segments = validateSearchText(value,512).split("/");
  const literals = new Map<string,bigint>();
  let bit = 1n, any = 0n, stars = 0n, directories = 0n, tail = 0n;
  for (const [index,segment] of segments.entries()) {
    const last = index === segments.length-1;
    if (segment === "**") {
      if (segments[index+1] === "**") continue;
      if (last) tail = bit;
      else directories |= bit;
      bit <<= 1n;
      continue;
    }
    for (const c of segment + (last ? "" : "/")) {
      if (c === "*") {
        if (stars & (bit >> 1n)) continue;
        stars |= bit;
      } else if (c === "?") any |= bit;
      else literals.set(c,(literals.get(c) ?? 0n) | bit);
      bit <<= 1n;
    }
  }
  // Adjacent stars were collapsed; at most one directory skip and one
  // ordinary star skip can occur without consuming a character.
  function skip(active: bigint, boundary: boolean) {
    if (boundary) active |= (active & directories) << 1n;
    return active | ((active & (stars | tail)) << 1n);
  }
  return (path: string) => {
    let active = skip(1n,true);
    for (const c of path) {
      const slash = c === "/";
      const advance = (literals.get(c) ?? 0n) | (slash ? 0n : any);
      const stay = directories | tail | (slash ? 0n : stars);
      active = skip(((active & advance) << 1n) | (active & stay),slash);
      if (!active) return false;
    }
    return !!(active & bit);
  };
}
