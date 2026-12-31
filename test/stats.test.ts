import assert from "node:assert/strict";
import { test } from "node:test";
import { above, betaBelow, interval, side } from "../src/stats.ts";

const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

test("the beta distribution agrees with its closed forms", () => {
  near(betaBelow(0.3, 1, 1), 0.3);
  near(betaBelow(0.3, 4, 1), 0.3 ** 4);
  near(betaBelow(0.3, 1, 4), 1 - 0.7 ** 4);
  near(betaBelow(0.5, 30, 30), 0.5);
  // I_x(2, 3) = 6x² - 8x³ + 3x⁴
  near(betaBelow(0.7, 2, 3), 6 * 0.49 - 8 * 0.343 + 3 * 0.2401);
});

test("four forks that agree are enough at 95%", () => {
  assert.equal(side({ failed: 3, of: 3 }, 0.5, 0.95), "unsure");
  assert.equal(side({ failed: 4, of: 4 }, 0.5, 0.95), "above");
  assert.equal(side({ failed: 0, of: 4 }, 0.5, 0.95), "below");
  near(above({ failed: 5, of: 10 }, 0.5), 0.5);
});

test("an interval narrows as forks agree", () => {
  const [few, many] = [interval({ failed: 4, of: 4 }), interval({ failed: 40, of: 40 })];
  assert.ok(few[0] < many[0] && many[0] > 0.9);
});
