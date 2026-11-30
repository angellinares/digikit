export type Point = { x: number; y: number };
export type Rect = { x: number; y: number; w: number; h: number };
export type Chip = { x: number; y: number; scale: number };

/** Copper layer: 0 is the top (prefers horizontal runs), 1 the bottom (prefers vertical runs). */
export type Layer = 0 | 1;

/** One routed copper trace on one layer: horizontal, vertical and 45 degree segments only. `points[0]` is the end nearer the main chip. */
export type Trace = { points: Point[]; length: number; width: number; group?: number; hops: number; layer: Layer };
/** A layer change: the one place two traces of different layers meet. */
export type Via = { x: number; y: number; r: number };
export type Hole = { x: number; y: number; r: number };
export type Label = { text: string; x: number; y: number };

export type PartKind = 'chip' | 'connector' | 'array' | 'capacitor' | 'resistor';
/** A component: its silkscreen outline, its reference designator and the pad rectangles around it. */
export type Part = { kind: PartKind; ref: string; outline: Rect; pads: Rect[] };

export type Board = {
  traces: Trace[];
  vias: Via[];
  /** Bare pads where a trace ends on no part. */
  pads: Rect[];
  parts: Part[];
  holes: Hole[];
  labels: Label[];
  /** The routing grid: cell size and the top-left corner of cell (0, 0). */
  pitch: number;
  origin: Point;
};

export type BoardOptions = { seed: number; keepOut: Rect[] };
