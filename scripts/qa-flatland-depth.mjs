// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { createServer } from "vite";
const require = createRequire(import.meta.url);
const { chromium } = require(
  process.env.GRID_QA_PLAYWRIGHT_MODULE || "playwright",
);
// Optional GPU regression harness: Playwright is supplied externally, not a
// production dependency. Run from the repository root; artifacts stay local.
fs.mkdirSync("output/playwright", { recursive: true });
fs.writeFileSync(
  "output/playwright/FlatlandDepth-before.js",
  execFileSync("git", [
    "show",
    "da6310778f33034a33424e608760b11124e81e36:src/core/FlatlandDepth.js",
  ]),
);
const server = await createServer({
  cacheDir: ".vite-qa",
  server: { host: "127.0.0.1", port: 0 },
});
await server.listen();
const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
try {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.GRID_QA_CHROMIUM
      ? { executablePath: process.env.GRID_QA_CHROMIUM }
      : {}),
  });
  const page = await browser.newPage({ viewport: { width: 680, height: 700 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await page.goto(origin + "/test/fixtures/flatland-depth.html");
  await page.waitForFunction(() => !!window.draw);
  for (const mode of ["spatial", "before", "after"]) {
    await page.evaluate((m) => draw(m), mode);
    await page.screenshot({ path: `output/playwright/${mode}.png` });
  }
  const result = await page.evaluate(async () => {
    const {
      THREE,
      root,
      front,
      inside,
      entities,
      scene,
      camera,
      renderer,
      MToonMaterial,
    } = qa;
    const results = {};
    const pixel = () => {
      const p = new Uint8Array(4),
        gl = renderer.getContext();
      gl.readPixels(320, 320, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p);
      return [...p];
    };
    for (const mode of ["spatial", "before", "after"])
      results[mode] = draw(mode);
    manager.destroy();
    const imageRoot = new THREE.Group();
    imageRoot.position.z = -0.2;
    const image = new THREE.Mesh(
      new THREE.PlaneGeometry(1.5, 1.5),
      new THREE.MeshBasicMaterial({
        color: "blue",
        transparent: true,
        depthWrite: false,
      }),
    );
    image.rotation.x = -Math.PI / 2;
    image.position.set(0, 100, 0.4);
    imageRoot.add(image);
    scene.add(imageRoot);
    entities.push({ id: "image", mesh: imageRoot });
    results.northImage = draw("after");
    imageRoot.position.z = 0.4;
    image.position.set(0, -100, -0.2);
    results.southImage = draw("after");
    manager.destroy();
    image.material.opacity = 0.5;
    results.blendedImage = draw("after");
    manager.destroy();
    image.material.opacity = 1;
    image.material.alphaTest = 0.5;
    image.material.map = new THREE.DataTexture(
      new Uint8Array([255, 255, 255, 0]),
      1,
      1,
    );
    image.material.map.needsUpdate = true;
    image.material.needsUpdate = true;
    results.cutoutHole = draw("after");
    manager.destroy();
    scene.remove(imageRoot);
    entities.pop();
    root.remove(front, inside);
    function skin(y, color) {
      const g = new THREE.PlaneGeometry(1.5, 1.5),
        count = g.attributes.position.count;
      g.setAttribute(
        "skinIndex",
        new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4),
      );
      const w = new Float32Array(count * 4);
      for (let i = 0; i < count; i++) w[i * 4] = 1;
      g.setAttribute("skinWeight", new THREE.Float32BufferAttribute(w, 4));
      const mesh = new THREE.SkinnedMesh(
        g,
        new MToonMaterial({ color: new THREE.Color(color) }),
      );
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.y = y;
      const bone = new THREE.Bone();
      mesh.add(bone);
      root.add(mesh);
      mesh.bind(new THREE.Skeleton([bone]));
      return { mesh, bone };
    }
    const outer = skin(0.01, "green"),
      inner = skin(0, "red");
    results.skinned = draw("after");
    manager.destroy();
    outer.bone.position.z = 0.01;
    outer.bone.updateMatrixWorld(true);
    results.animatedSkin = draw("after");
    let disposals = 0;
    for (let i = 0; i < 3; i++) {
      manager.destroy();
      const expected = [outer.mesh.material, inner.mesh.material];
      draw("after");
      for (const v of manager.materials.values())
        v.material.addEventListener("dispose", () => disposals++);
      manager.destroy();
      if (
        outer.mesh.material !== expected[0] ||
        inner.mesh.material !== expected[1]
      )
        throw Error("material restoration failed");
    }
    results.reloadDisposals = disposals;
    results.restoredSpatial = draw("spatial");
    manager?.destroy();
    root.remove(outer.mesh, inner.mesh);
    const slopeGeometry = new THREE.BufferGeometry();
    slopeGeometry.setAttribute(
      "position",
      new THREE.Float32BufferAttribute(
        [-0.75, 2, -0.5, 0.75, 2, -0.5, 0, 0, 1],
        3,
      ),
    );
    const slope = new THREE.Mesh(
      slopeGeometry,
      new THREE.MeshBasicMaterial({ color: "green", side: THREE.DoubleSide }),
    );
    const internal = new THREE.Mesh(
      new THREE.PlaneGeometry(1.5, 1.5),
      new THREE.MeshBasicMaterial({ color: "red" }),
    );
    internal.rotation.x = -Math.PI / 2;
    internal.position.y = 1.3;
    root.add(slope, internal);
    results.slopedOuter = draw("after");
    return results;
  });
  console.log(JSON.stringify(result, null, 2));
  assert.equal(result.before[0] > 200, true);
  for (const key of [
    "spatial",
    "after",
    "northImage",
    "cutoutHole",
    "skinned",
    "animatedSkin",
    "restoredSpatial",
    "slopedOuter",
  ])
    assert.equal(result[key][1] > 100 && result[key][0] < 10, true, key);
  assert.ok(result.southImage[2] > 200 && result.southImage[1] < 10);
  assert.ok(result.blendedImage[1] > 30 && result.blendedImage[2] > 30);
  assert.equal(result.reloadDisposals, 6);
  assert.deepEqual(errors, []);
  fs.writeFileSync(
    "output/playwright/gpu-results.json",
    JSON.stringify(result, null, 2),
  );
  await browser.close();
} finally {
  await server.close();
}
