export type {
  AlignedSegment,
  ColumnWidths,
  FormatCompareOptions,
  NormalizeDocumentOptions,
  NormalizedDocument,
} from "./types.ts";

export { alignSegments, zipSegments } from "./align.ts";
export {
  loadNormalizedDocument,
  normalizeReadableText,
  parseWidthSpec,
} from "./normalize.ts";
export {
  DEFAULT_COMPARE_SEPARATOR,
  DEFAULT_COMPARE_WIDTH,
  renderComparison,
} from "./render.ts";
