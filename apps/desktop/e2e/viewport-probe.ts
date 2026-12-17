import type { CameraAnchor, Clip, SceneDescription } from "@arcue/scene";
import type { Viewport } from "@arcue/viewport";

export type Gesture = "pin" | "save" | "paint" | "scrub" | "orbit" | "reload";

interface Stage {
  name: string;
  start: number;
  ms: number;
  pixels?: number[];
}

/** Installed by Playwright in the disposable renderer. No timers or diagnostic API in the shipped viewport. */
export function viewportProbe() {
  const { store } = window.arcueWindow;
  const session = store.activeSession();
  if (!session?.viewport) throw new Error("Open an asset before recording viewport inputs.");
  const view = session.viewport as Viewport & {
    model: { scene: SceneDescription; worlds: Float64Array };
    clip: Clip | null;
    shownTime(): number;
    focusedPane: { rig: { getAnchor(): CameraAnchor; view: object } };
    renderer: {
      getContext(): WebGL2RenderingContext;
      getRenderTarget(): unknown;
      render(scene: object, camera: object): void;
    };
    stroke: { painted: Set<number> } | null;
    renderNow(): void;
  };
  const gl = view.renderer.getContext();
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const environment = {
    renderer: String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)),
    window: [innerWidth, innerHeight],
    pane: view.paneSize(),
    pixelRatio: devicePixelRatio,
    drawingBuffer: [gl.drawingBufferWidth, gl.drawingBufferHeight],
  };
  const agentChars = () => {
    const chat = store.currentChat().state.get().chat;
    return chat?.items.findLast((item) => item.kind === "agent")?.text.length ?? 0;
  };
  // Fingerprint the actual posed transforms, independently of the timeline's frame label.
  const pose = () => {
    let pose = 0;
    for (const x of view.model.worlds) pose = (Math.imul(pose, 31) + Math.round(x * 1e5)) | 0;
    return pose;
  };
  const frame = () => {
    const state = session.state.get();
    const camera = view.focusedPane.rig.getAnchor();
    return {
      version: state.version,
      current: state.version === state.summary.version && view.model.scene === state.scene,
      clip: view.clip?.name ?? null,
      frame: view.clip ? Math.round(view.shownTime() * view.clip.fps) : 0,
      pose: pose(),
      camera,
      agentChars: agentChars(),
    };
  };

  let gesture: Gesture;
  let before: ReturnType<typeof frame>;
  let drawn: ReturnType<typeof frame> | undefined;
  let start = 0;
  let inputDelay = 0;
  let submitted = 0;
  let gpuReady = 0;
  let nextFrame = 0;
  let drewScene = false;
  let proof: HTMLCanvasElement | undefined;
  let stages: Stage[] = [];
  let shot: Promise<Uint8Array> | undefined;
  let capturedPose: number | undefined;
  const noted = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (!start || entry.startTime < start - 1) continue;
      stages.push({ name: `${entry.entryType}.${entry.name}`, start: entry.startTime - start, ms: entry.duration });
    }
  });
  noted.observe({ type: "event", durationThreshold: 16 } as PerformanceObserverInit);
  noted.observe({ type: "long-animation-frame" });

  function time(object: object, name: string, threshold = 0) {
    const method: unknown = Reflect.get(object, name);
    if (typeof method !== "function") throw new Error(`Missing render stage ${name}`);
    Reflect.set(object, name, function (this: unknown, ...args: unknown[]) {
      if (!start || (name === "execute" && args[0] !== "comment.create")) return Reflect.apply(method, this, args);
      const at = performance.now();
      const origin = start;
      const recording = stages;
      try {
        const result: unknown = Reflect.apply(method, this, args);
        if (result instanceof Promise) {
          const done = () => recording.push({ name: `${name}.done`, start: at - origin, ms: performance.now() - at });
          void result.then(done, done);
        }
        return result;
      } finally {
        const ms = performance.now() - at;
        if (ms >= threshold) {
          const pixels = name.startsWith("readRenderTargetPixels") ? args.slice(1, 5).map(Number) : undefined;
          stages.push({ name, start: at - origin, ms, pixels });
        }
      }
    });
  }
  for (const stage of ["pickAt", "screenPosition", "processStroke", "computeContext", "screenshot", "renderNow"])
    time(view, stage);
  if ("projectAnchor" in view) time(view, "projectAnchor");
  for (const stage of [
    "render",
    "setSize",
    "setDrawingBufferSize",
    "readRenderTargetPixels",
    "readRenderTargetPixelsAsync",
  ])
    time(view.renderer, stage);
  time(CanvasRenderingContext2D.prototype, "drawImage");
  time(window.arcueWindow.client, "execute");
  time(HTMLCanvasElement.prototype, "toBlob");
  for (const stage of ["getProgramInfoLog", "getShaderInfoLog", "getProgramParameter", "readPixels"])
    time(gl, stage, 1);

  const draw = view.renderer.render.bind(view.renderer);
  view.renderer.render = (scene, camera) => {
    draw(scene, camera);
    if (!start || view.renderer.getRenderTarget() !== null) return;
    if (camera === view.focusedPane.rig.view) drewScene = true;
    else capturedPose = pose();
  };
  const matched = () => {
    if (!start || submitted) return;
    const state = session.state.get();
    if (!drewScene && gesture !== "pin" && gesture !== "save") return;
    if (gesture === "pin" && !document.querySelector(".arcue-vp-pin.is-pending:not(.is-offscreen)")) return;
    if (gesture === "paint" && !view.stroke?.painted.size && state.box?.target?.kind !== "region") return;
    if (
      gesture === "save" &&
      (state.box || !document.querySelector(".arcue-vp-pin:not(.is-pending):not(.is-offscreen)"))
    )
      return;
    if (gesture === "reload" && state.version === before.version) return;
    submitted = performance.now() - start;
    drawn = frame();
    requestAnimationFrame(() => {
      nextFrame = performance.now() - start;
    });
    // Poll a fence after the matching draw. Reading pixels here would introduce the very stall being measured.
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!fence) throw new Error("Could not fence the viewport draw.");
    gl.flush();
    const check = () => {
      const status = gl.clientWaitSync(fence, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) return setTimeout(check, 1);
      gl.deleteSync(fence);
      if (status === gl.WAIT_FAILED) throw new Error("Viewport draw failed.");
      gpuReady = performance.now() - start;
    };
    setTimeout(check, 0);
    if (proof && drewScene) {
      proof.width = gl.drawingBufferWidth;
      proof.height = gl.drawingBufferHeight;
      proof.getContext("2d")?.drawImage(gl.canvas, 0, 0);
    }
  };

  const render = view.renderNow.bind(view);
  view.renderNow = () => {
    render();
    matched();
  };
  const overlays = view.setOverlays.bind(view);
  view.setOverlays = (entries) => {
    overlays(entries);
    if (gesture === "pin" || gesture === "save") matched();
  };

  function colors(canvas: HTMLCanvasElement) {
    const data = canvas.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height).data;
    if (!data) throw new Error("Missing first frame");
    let subject = 0;
    let feedback = 0;
    for (let i = 0; i < data.length; i += 4) {
      if ((data[i + 3] ?? 0) < 220) continue;
      const red = data[i] ?? 0;
      const green = data[i + 1] ?? 0;
      if (green > 90) subject++;
      if (red > green + 28 && red > (data[i + 2] ?? 0) + 35) feedback++;
    }
    return { subject: (subject * 4) / data.length, feedback: (feedback * 4) / data.length };
  }

  return {
    environment,
    frame,
    arm(action: Gesture, capture: boolean) {
      gesture = action;
      before = frame();
      stages = [];
      drawn = undefined;
      shot = undefined;
      capturedPose = undefined;
      drewScene = false;
      proof = capture && action !== "pin" && action !== "save" ? document.createElement("canvas") : undefined;
      submitted = gpuReady = nextFrame = inputDelay = 0;
      if (gesture === "reload") {
        start = performance.now();
        return;
      }
      const event = action === "pin" ? "pointerup" : action === "save" ? "keydown" : "pointermove";
      window.addEventListener(
        event,
        (input) => {
          start = input.timeStamp;
          inputDelay = performance.now() - start;
        },
        { capture: true, once: true },
      );
      if (capture && action === "scrub")
        window.addEventListener(
          event,
          () => {
            if (before.clip)
              shot = view.screenshot({ width: 800, height: 500, time: { kind: "frame", clip: before.clip, frame: 5 } });
          },
          { once: true },
        );
    },
    async finish() {
      const deadline = performance.now() + 20_000;
      while ((!gpuReady || !nextFrame) && performance.now() < deadline) await new Promise(requestAnimationFrame);
      if (!gpuReady || !nextFrame || !drawn)
        throw new Error(`No ${gesture} draw: ${JSON.stringify({ start, submitted, stages })}`);
      start = 0;
      const { box, review } = session.state.get();
      const saved = gesture === "save" ? review?.comments.at(-1) : null;
      const target = saved?.target ?? box?.target ?? null;
      const anchorVersion = saved?.anchorVersion ?? box?.anchorVersion ?? null;
      const png = saved
        ? await window.arcueWindow.client.query("comment.screenshot", { assetId: session.assetId, commentId: saved.id })
        : await shot;
      const data = (bytes: Uint8Array) => {
        let binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(binary);
      };
      return {
        gesture,
        before,
        drawn,
        target,
        anchorVersion,
        capturedPose,
        inputDelay,
        submitted,
        gpuReady,
        nextFrame,
        stages,
        colors: proof && colors(proof),
        screenshot: png ? data(png) : null,
        pixels: proof?.toDataURL().split(",")[1],
      };
    },
  };
}
