import test from "node:test";
import assert from "node:assert/strict";
import {glassColor} from "../../src/night/GlassModel.mjs";

test("glass respects dark and light text even against a contrasting desktop", () => {
  assert.equal(glassColor("rgb(18, 18, 18)", "rgb(255, 255, 255)", true), "rgb(18 18 18 / 65%)");
  assert.equal(glassColor("rgb(255, 255, 255)", "rgb(0, 0, 0)", false), "rgb(255 255 255 / 80%)");
  assert.equal(glassColor("rgb(255, 255, 255)", "rgb(128, 128, 128)", true), "rgb(255 255 255)");
  assert.equal(glassColor("transparent", "rgb(255, 255, 255)", false), "rgb(20 21 24 / 65%)");
});
