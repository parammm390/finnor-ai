import { useEffect, useRef } from "react";
// A separate layer of vapor moves at two depths across the shoreline.
// Only the light field changes. The shoreline and the call-to-action never move.
export function Lake({ paused }) {
  const canvas = useRef(null),
    time = useRef(0);
  useEffect(() => {
    const node = canvas.current,
      ctx = node?.getContext("2d");
    if (!ctx) return;
    let seed = 2706;
    const ran = () =>
      (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
    const grid = Float32Array.from({ length: 65536 }, ran);
    function noise(x, y) {
      const a = Math.floor(x),
        b = Math.floor(y),
        u = x - a,
        v = y - b;
      const f = u * u * (3 - 2 * u),
        g = v * v * (3 - 2 * v),
        x0 = a & 255,
        x1 = (a + 1) & 255,
        y0 = (b & 255) << 8,
        y1 = ((b + 1) & 255) << 8;
      return (
        (grid[x0 + y0] * (1 - f) + grid[x1 + y0] * f) * (1 - g) +
        (grid[x0 + y1] * (1 - f) + grid[x1 + y1] * f) * g
      );
    }
    const w = node.width,
      h = node.height,
      im = ctx.createImageData(w, h);
    for (let i = 0; i < im.data.length; i += 4) {
      im.data[i] = 255;
      im.data[i + 1] = 254;
      im.data[i + 2] = 252;
    }
    const still = matchMedia("(prefers-reduced-motion: reduce)");
    let last = 0,
      raf = 0,
      showing = false;
    function paint(t) {
      let offset = 0;
      for (let j = 0; j < h; j++) {
        const y = j / h;
        for (let i = 0; i < w; i++) {
          const x = i / w;
          const flow = noise(x * 5 + t * 0.075, 3 * y + t * 0.045);
          const billow =
            noise(x * 9 + flow - t * 0.18, y * 6 + flow + t * 0.046) * 0.61 +
            noise(x * 20 - t * 0.31, 12 * y + flow) * 0.26 +
            noise(x * 36 - t * 0.54, y * 27 + t * 0.12) * 0.13;
          const center = 0.42 + 0.06 * Math.sin(x * 8 + t * 0.2) + 0.14 * flow;
          const d = (y - center) * 5.4;
          const band = 1 / (1 + d * d * d * d);
          im.data[offset + 3] = Math.min(
            176,
            Math.max(0, billow - 0.28) * band * 290 +
              (noise(x * 11 + t * 0.13, 5 * y + 9) - 0.37) * band * 65,
          );
          offset += 4;
        }
      }
      ctx.putImageData(im, 0, 0);
    }
    function frame(ts) {
      if (ts - last >= 50) {
        time.current += Math.min(ts - last, 80) * 0.001;
        last = ts;
        paint(time.current);
      }
      raf = requestAnimationFrame(frame);
    }
    const run = () => {
      cancelAnimationFrame(raf);
      if (!paused && !still.matches && showing && !document.hidden)
        raf = requestAnimationFrame(frame);
    };
    paint(time.current);
    const watch = new IntersectionObserver(([e]) => {
      showing = e.isIntersecting;
      run();
    });
    watch.observe(node);
    document.addEventListener("visibilitychange", run);
    still.addEventListener("change", run);
    return () => {
      cancelAnimationFrame(raf);
      watch.disconnect();
      document.removeEventListener("visibilitychange", run);
      still.removeEventListener("change", run);
    };
  }, [paused]);
  return (
    <div className="lakeVista" aria-hidden="true">
      <canvas ref={canvas} width="300" height="86" />
    </div>
  );
}
