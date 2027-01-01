import type { AlignedSegment } from "./types.ts";

import { stringWidth } from "../core/context.ts";

// Gale–Church (1993) bead prior penalties: -100 * ln(P(bead)) relative to 1:1
const PENALTY_1_1 = 0;
const PENALTY_1_0 = 450;
const PENALTY_0_1 = 450;
const PENALTY_2_1 = 230;
const PENALTY_1_2 = 230;
const PENALTY_2_2 = 440;

const OP_1_1 = 1;
const OP_1_0 = 2;
const OP_0_1 = 3;
const OP_2_1 = 4;
const OP_1_2 = 5;
const OP_2_2 = 6;

const VARIANCE_PER_CHAR = 6.8;

/**
 * Abramowitz & Stegun (7.1.26) rational approximation of erfc(x) for x >= 0.
 * Maximum error < 1.5e-7.
 */
function erfcApprox(x: number): number {
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    t *
    (0.254829592 +
      t *
        (-0.284496736 +
          t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return poly * Math.exp(-x * x);
}

/**
 * Computes Gale–Church length-match distance between source length `l1` and
 * target length `l2` given empirical target-to-source length ratio `ratio`.
 */
function lengthMatchCost(l1: number, l2: number, ratio: number): number {
  if (l1 === 0 && l2 === 0) return 0;
  const mean = (l1 * ratio + l2) / 2;
  const variance = Math.max(1, mean) * VARIANCE_PER_CHAR;
  const z = Math.abs(l2 - l1 * ratio) / Math.sqrt(variance);
  const p = erfcApprox(z / Math.SQRT2);
  return -100 * Math.log(Math.max(p, 1e-15));
}

/**
 * Pairs two line arrays strictly 1-to-1 by index (padding the shorter side
 * with empty segments when lengths differ).
 */
export function zipSegments(
  leftLines: readonly string[],
  rightLines: readonly string[],
): AlignedSegment[] {
  const total = Math.max(leftLines.length, rightLines.length);
  const segments: AlignedSegment[] = [];

  for (let i = 0; i < total; i++) {
    const hasLeft = i < leftLines.length;
    const hasRight = i < rightLines.length;
    segments.push({
      left: hasLeft ? [leftLines[i]!] : [],
      right: hasRight ? [rightLines[i]!] : [],
      leftRange: hasLeft ? [i + 1, i + 1] : null,
      rightRange: hasRight ? [i + 1, i + 1] : null,
    });
  }

  return segments;
}

/**
 * Aligns two parallel texts (e.g., source and LLM translation) using a banded
 * Gale–Church length-ratio dynamic programming aligner supporting 1:1, 1:2,
 * 2:1, 2:2, 1:0, and 0:1 pairings.
 *
 * Uses visual display width (`stringWidth`) and the empirical corpus length
 * ratio so it adapts automatically across CJK/Latin and other language pairs.
 */
export function alignSegments(
  leftLines: readonly string[],
  rightLines: readonly string[],
): AlignedSegment[] {
  const m = leftLines.length;
  const n = rightLines.length;

  if (m === 0 && n === 0) return [];
  if (m === 0 || n === 0) {
    return zipSegments(leftLines, rightLines);
  }

  const lenL = new Float64Array(m);
  const lenR = new Float64Array(n);
  let sumL = 0;
  let sumR = 0;

  for (let i = 0; i < m; i++) {
    const w = Math.max(1, stringWidth(leftLines[i]!));
    lenL[i] = w;
    sumL += w;
  }
  for (let j = 0; j < n; j++) {
    const w = Math.max(1, stringWidth(rightLines[j]!));
    lenR[j] = w;
    sumR += w;
  }

  const ratio = sumR / sumL;

  // Full grid for small/medium inputs; banded around diagonal for huge books
  const bandHalf =
    m * n <= 400_000 ? n : Math.min(n, Math.max(64, Math.abs(m - n) + 48));
  const bandWidth = Math.min(n + 1, 2 * bandHalf + 1);

  const rowMin = new Int32Array(m + 1);
  const rowMax = new Int32Array(m + 1);
  const backPtrs = new Uint8Array((m + 1) * bandWidth);

  let dpPrev2 = new Float64Array(bandWidth);
  let dpPrev1 = new Float64Array(bandWidth);
  let dpCurr = new Float64Array(bandWidth);
  dpPrev2.fill(Infinity);
  dpPrev1.fill(Infinity);

  const getCost = (rowArr: Float64Array, rowIdx: number, j: number): number => {
    const minJ = rowMin[rowIdx]!;
    const maxJ = rowMax[rowIdx]!;
    if (j < minJ || j > maxJ) return Infinity;
    return rowArr[j - minJ]!;
  };

  for (let i = 0; i <= m; i++) {
    const center = Math.round((i * n) / m);
    let minJ = Math.max(0, center - bandHalf);
    const maxJ = Math.min(n, minJ + bandWidth - 1);
    if (maxJ - minJ + 1 < bandWidth) {
      minJ = Math.max(0, maxJ - bandWidth + 1);
    }

    rowMin[i] = minJ;
    rowMax[i] = maxJ;
    dpCurr.fill(Infinity);

    const rowOffset = i * bandWidth;

    for (let j = minJ; j <= maxJ; j++) {
      if (i === 0 && j === 0) {
        dpCurr[0] = 0;
        backPtrs[rowOffset] = 0;
        continue;
      }

      let bestCost = Infinity;
      let bestOp = 0;

      // 1:1
      if (i >= 1 && j >= 1) {
        const prev = getCost(dpPrev1, i - 1, j - 1);
        if (prev < Infinity) {
          const cost =
            prev +
            lengthMatchCost(lenL[i - 1]!, lenR[j - 1]!, ratio) +
            PENALTY_1_1;
          if (cost < bestCost) {
            bestCost = cost;
            bestOp = OP_1_1;
          }
        }
      }

      // 1:0 (deletion)
      if (i >= 1) {
        const prev = getCost(dpPrev1, i - 1, j);
        if (prev < Infinity) {
          const cost =
            prev + lengthMatchCost(lenL[i - 1]!, 0, ratio) + PENALTY_1_0;
          if (cost < bestCost) {
            bestCost = cost;
            bestOp = OP_1_0;
          }
        }
      }

      // 0:1 (insertion)
      if (j >= 1) {
        const prev = getCost(dpCurr, i, j - 1);
        if (prev < Infinity) {
          const cost =
            prev + lengthMatchCost(0, lenR[j - 1]!, ratio) + PENALTY_0_1;
          if (cost < bestCost) {
            bestCost = cost;
            bestOp = OP_0_1;
          }
        }
      }

      // 2:1 (merge on target side)
      if (i >= 2 && j >= 1) {
        const prev = getCost(dpPrev2, i - 2, j - 1);
        if (prev < Infinity) {
          const cost =
            prev +
            lengthMatchCost(lenL[i - 2]! + lenL[i - 1]!, lenR[j - 1]!, ratio) +
            PENALTY_2_1;
          if (cost < bestCost) {
            bestCost = cost;
            bestOp = OP_2_1;
          }
        }
      }

      // 1:2 (split on target side)
      if (i >= 1 && j >= 2) {
        const prev = getCost(dpPrev1, i - 1, j - 2);
        if (prev < Infinity) {
          const cost =
            prev +
            lengthMatchCost(lenL[i - 1]!, lenR[j - 2]! + lenR[j - 1]!, ratio) +
            PENALTY_1_2;
          if (cost < bestCost) {
            bestCost = cost;
            bestOp = OP_1_2;
          }
        }
      }

      // 2:2
      if (i >= 2 && j >= 2) {
        const prev = getCost(dpPrev2, i - 2, j - 2);
        if (prev < Infinity) {
          const cost =
            prev +
            lengthMatchCost(
              lenL[i - 2]! + lenL[i - 1]!,
              lenR[j - 2]! + lenR[j - 1]!,
              ratio,
            ) +
            PENALTY_2_2;
          if (cost < bestCost) {
            bestCost = cost;
            bestOp = OP_2_2;
          }
        }
      }

      dpCurr[j - minJ] = bestCost;
      backPtrs[rowOffset + (j - minJ)] = bestOp;
    }

    const rotated = dpPrev2;
    dpPrev2 = dpPrev1;
    dpPrev1 = dpCurr;
    dpCurr = rotated;
  }

  // Backtrack from (m, n) to (0, 0)
  const reversed: AlignedSegment[] = [];
  let i = m;
  let j = n;

  while (i > 0 || j > 0) {
    const minJ = rowMin[i]!;
    const op = backPtrs[i * bandWidth + (j - minJ)]!;

    let di = 0;
    let dj = 0;
    switch (op) {
      case OP_1_1:
        di = 1;
        dj = 1;
        break;
      case OP_1_0:
        di = 1;
        dj = 0;
        break;
      case OP_0_1:
        di = 0;
        dj = 1;
        break;
      case OP_2_1:
        di = 2;
        dj = 1;
        break;
      case OP_1_2:
        di = 1;
        dj = 2;
        break;
      case OP_2_2:
        di = 2;
        dj = 2;
        break;
      default:
        // Defensive fallback if an extreme drift somehow escaped the band
        return zipSegments(leftLines, rightLines);
    }

    const leftSlice = di > 0 ? leftLines.slice(i - di, i) : [];
    const rightSlice = dj > 0 ? rightLines.slice(j - dj, j) : [];

    reversed.push({
      left: leftSlice,
      right: rightSlice,
      leftRange: di > 0 ? [i - di + 1, i] : null,
      rightRange: dj > 0 ? [j - dj + 1, j] : null,
    });

    i -= di;
    j -= dj;
  }

  reversed.reverse();
  return reversed;
}
