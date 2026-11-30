export type Point = { x: number; y: number };
export type Rect = { x: number; y: number; w: number; h: number };
export type Chip = { x: number; y: number; scale: number };

/** One routed copper trace: horizontal, vertical and 45 degree segments only. `points[0]` is the end nearer the main chip. */
export type Trace = { points: Point[]; length: number; width: number; group?: number; hops: number };
export type Via = { x: number; y: number; r: number };

/** A small component: its outline and the pad rectangles around it. */
export type Part = { kind: 'chip' | 'connector' | 'resistor'; outline: Rect; pads: Rect[] };

export type Board = {
  traces: Trace[];
  vias: Via[];
  pads: Rect[];
  parts: Part[];
  /** The routing grid: cell size and the top-left corner of cell (0, 0). */
  pitch: number;
  origin: Point;
};

export type BoardOptions = { seed: number; keepOut: Rect[] };
