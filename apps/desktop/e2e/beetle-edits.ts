import { inflateSync } from "node:zlib";

// tools/samples/generate.py builds the body first and weights it to Body, followed by the twelve leg segments.
export const BODY_VERTICES = 42;
export const BEETLE_VERTICES = BODY_VERTICES + 12 * 162;
export const WALK_FRAME = 12;

/**
 * Edit only the copied Blender 7.4 sample. The vertex array is deflated, so expand it once and relocate the
 * absolute node ends. Keeping the array unpacked makes the three exports deterministic across zlib versions.
 */
export function beetleEdits(sample: Buffer) {
  const file = Buffer.from(sample);
  if (file.readUInt32LE(23) !== 7400) throw new Error("Expected the Blender FBX 7.4 beetle sample.");
  const nodes: { offset: number; end: number; name: string; data: number }[] = [];
  function visit(start: number, stop: number) {
    for (let offset = start; offset + 13 <= stop; ) {
      const end = file.readUInt32LE(offset);
      if (end === 0) break;
      const data = offset + 13 + file.readUInt8(offset + 12);
      const children = data + file.readUInt32LE(offset + 8);
      if (end < children || end > stop) throw new Error("Invalid beetle node.");
      nodes.push({ offset, end, name: file.toString("ascii", offset + 13, data), data });
      visit(children, end);
      offset = end;
    }
  }
  visit(27, file.length);
  const mesh = nodes.find(({ name }) => name === "Vertices");
  if (!mesh || file.readUInt8(mesh.data) !== 100 || file.readUInt32LE(mesh.data + 5) !== 1) {
    throw new Error("Expected the beetle's compressed double-precision vertex array.");
  }
  const start = mesh.data + 13;
  const end = start + file.readUInt32LE(mesh.data + 9);
  const points = inflateSync(file.subarray(start, end));
  if (points.length !== BEETLE_VERTICES * 24) throw new Error("The beetle topology changed.");
  for (const { offset, end: limit } of nodes) {
    if (limit >= end) file.writeUInt32LE(limit + points.length - (end - start), offset);
  }
  file.writeUInt32LE(points.length + 13, mesh.offset + 8);
  file.writeUInt32LE(0, mesh.data + 5);
  file.writeUInt32LE(points.length, mesh.data + 9);
  const raise = () => {
    for (let vertex = 0; vertex < BODY_VERTICES; vertex++) {
      const z = 24 * vertex + 16;
      points.writeDoubleLE(points.readDoubleLE(z) + 0.01, z);
    }
    return Buffer.concat([file.subarray(0, start), points, file.subarray(end)]);
  };
  const first = raise();
  const second = raise();

  // Only the Body's vertical walk curve starts at 170 mm. Move one baked key by 25 mm.
  const body = nodes.filter(
    ({ name, data }) =>
      name === "KeyValueFloat" &&
      file.readUInt32LE(data + 1) === 31 &&
      file.readUInt32LE(data + 5) === 0 &&
      file.readFloatLE(data + 13) === Math.fround(0.17),
  );
  if (body.length !== 1 || !body[0]) throw new Error("Expected a single vertical Body curve.");
  const key = body[0].data + 13 + WALK_FRAME * 4;
  file.writeFloatLE(file.readFloatLE(key) + 0.025, key);
  const animation = Buffer.concat([file.subarray(0, start), points, file.subarray(end)]);
  return { first, second, animation };
}
