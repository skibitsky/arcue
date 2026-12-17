import { PerspectiveCamera, Scene, type WebGLRenderer, WebGLRenderTarget } from "three";
import { expect, it, vi } from "vitest";
import { IdPass } from "./id-pass";
import { PICK_LAYER } from "./model";

function picking() {
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const read = vi.fn();
  const readAsync = vi.fn();
  const renderer: Partial<WebGLRenderer> = {
    getRenderTarget: () => null,
    setRenderTarget() {},
    render() {},
    readRenderTargetPixels: read,
    readRenderTargetPixelsAsync: readAsync,
  };
  const pass = new IdPass(renderer as WebGLRenderer, 64, 64);
  const draw = (version: number) => pass.render(scene, camera, version);
  draw(1);
  return { pass, draw, read, readAsync };
}

it("shares one completed pixel across hover, click and pin visibility for the current pass only", async () => {
  const { pass, draw, read, readAsync } = picking();
  const hover = await pass.readAsync(4.5, 6, 1, 1);
  draw(1);
  expect(pass.read(4, 6.9, 1, 1)).toBe(hover);
  expect(read).not.toHaveBeenCalled();
  expect(await pass.readAsync(4, 6, 1, 1)).toBe(hover);
  expect(readAsync).toHaveBeenCalledOnce();
  const next = pass.read(5, 6, 1, 1);
  expect(await pass.readAsync(5, 6, 1, 1)).toBe(next);
  expect(pass.read(5, 6, 2, 1)).not.toBe(next);
  expect(read).toHaveBeenCalledTimes(2);
  draw(2);
  expect(pass.read(5, 6, 1, 1)).not.toBe(next);
  expect(read).toHaveBeenCalledTimes(3);
  pass.dispose();
});

it.each(["resize", "invalidate", "pose"])("never caches a delayed pixel across %s", async (change) => {
  const { pass, draw, read, readAsync } = picking();
  const gate = Promise.withResolvers<void>();
  readAsync.mockReturnValueOnce(gate.promise);
  const old = pass.readAsync(5, 6, 1, 1);
  if (change === "resize") pass.setSize(64, 80);
  if (change === "invalidate") pass.invalidate();
  draw(change === "pose" ? 2 : 1);
  const current = pass.read(5, 6, 1, 1);
  gate.resolve();
  expect(await old).not.toBe(current);
  expect(pass.read(5, 6, 1, 1)).toBe(current);
  expect(read).toHaveBeenCalledOnce();
  pass.dispose();
});

it("restores the camera and render target after a failed ID draw and never reuses a partial pass", () => {
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  camera.layers.enable(3);
  const mask = camera.layers.mask;
  const previous = new WebGLRenderTarget();
  const setTarget = vi.fn<WebGLRenderer["setRenderTarget"]>();
  const render = vi.fn(() => {
    expect(camera.layers.mask).toBe(1 << PICK_LAYER);
    expect(setTarget.mock.calls.at(-1)?.[0]).not.toBe(previous);
  });
  const renderer: Partial<WebGLRenderer> = {
    getRenderTarget: () => previous,
    setRenderTarget: setTarget,
    render,
  };
  const pass = new IdPass(renderer as WebGLRenderer);
  pass.render(scene, camera, 1);
  render.mockImplementationOnce(() => {
    throw new Error("Context lost");
  });
  expect(() => pass.render(scene, camera, 2)).toThrow("Context lost");
  expect(setTarget).toHaveBeenLastCalledWith(previous);
  expect(camera.layers.mask).toBe(mask);
  pass.render(scene, camera, 1);
  pass.render(scene, camera, 1);
  expect(render).toHaveBeenCalledTimes(3);
  pass.dispose();
  previous.dispose();
});
