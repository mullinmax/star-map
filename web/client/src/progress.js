// How much of what the view will end up showing is drawn already, for the loading bar.
//
// The viewer keeps going deeper until the point budget, the frame rate or the data runs
// out, so "loading" is more than the tiles on their way right now: between two depth
// steps nothing is pending, yet more stars are still to come.

const SETTLE_MS = 2500; // depth steps come about once a second

export class LoadProgress {
  constructor() {
    this.peak = -Infinity; // deepest magnitude limit so far
    this.active = -Infinity; // when something was last loading or getting deeper
  }

  // layers: [{shown, remaining, missing, target}] with star counts drawn and still to
  // come, tiles on their way, and the most stars the layer will draw.
  // Returns 0 to 1, where 1 means nothing more is coming.
  update(now, depth, layers) {
    let shown = 0, goal = 0, missing = 0;
    for (const l of layers) {
      shown += l.shown;
      goal += Math.max(l.shown, Math.min(l.target, l.shown + l.remaining));
      missing += l.missing;
    }
    if (missing > 0 || depth > this.peak) this.active = now;
    this.peak = Math.max(this.peak, depth);
    if (!missing && (goal <= shown || now - this.active > SETTLE_MS)) return 1;
    return goal > 0 ? Math.min(0.99, shown / goal) : 0;
  }
}
