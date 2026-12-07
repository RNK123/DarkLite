import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseColor,
  parseBareRgbTriplet,
  parseBareHslTriplet,
  parseBareOklchTriplet,
} from '../../src/core/color-parse.js';

function approxRgb(actual, expected, tol = 2.0, alphaTol = 0.02) {
  assert.ok(actual, `Expected color ${expected}, got null`);
  for (let i = 0; i < 3; i++) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= tol,
      `Channel ${i}: got ${actual[i].toFixed(2)}, expected ${expected[i]} (tol ${tol})`
    );
  }
  if (expected.length === 4) {
    assert.ok(
      Math.abs(actual[3] - expected[3]) <= alphaTol,
      `Alpha: got ${actual[3]}, expected ${expected[3]}`
    );
  }
}

describe('parseColor — CSS Color Level 4', () => {
  it('parses 3, 4, 6, and 8 digit hex colors', () => {
    approxRgb(parseColor('#fff'), [255, 255, 255, 1], 0.01);
    approxRgb(parseColor('#000'), [0, 0, 0, 1], 0.01);
    approxRgb(parseColor('#f0a8'), [255, 0, 170, 136 / 255], 0.01, 0.005);
    approxRgb(parseColor('#1a73e8'), [26, 115, 232, 1], 0.01);
    approxRgb(parseColor('#1a73e880'), [26, 115, 232, 128 / 255], 0.01, 0.005);
    assert.equal(parseColor('#12'), null);
    assert.equal(parseColor('#12345'), null);
    assert.equal(parseColor('#zzzzzz'), null);
  });

  it('parses rgb/rgba comma and modern space/slash syntax', () => {
    approxRgb(parseColor('rgb(255, 128, 0)'), [255, 128, 0, 1]);
    approxRgb(parseColor('rgba(10, 20, 30, 0.5)'), [10, 20, 30, 0.5]);
    approxRgb(parseColor('rgb(10 20 30 / 50%)'), [10, 20, 30, 0.5]);
    approxRgb(parseColor('rgb(100% 0% 50% / .25)'), [255, 0, 127.5, 0.25]);
    approxRgb(parseColor('rgb(none 100 200 / none)'), [0, 100, 200, 0]);
    assert.equal(parseColor('rgb(var(--x) / 0.5)'), null);
    assert.equal(parseColor('rgb(from red r g b)'), null);
  });

  it('parses hsl/hsla with deg, turn, rad, grad units', () => {
    approxRgb(parseColor('hsl(0, 100%, 50%)'), [255, 0, 0, 1]);
    approxRgb(parseColor('hsl(120deg 100% 50% / 0.8)'), [0, 255, 0, 0.8]);
    approxRgb(parseColor('hsl(0.5turn 100% 50%)'), [0, 255, 255, 1]);
    approxRgb(parseColor('hsl(200grad 100% 50%)'), [0, 255, 255, 1]);
    approxRgb(parseColor(`hsla(${Math.PI}rad, 100%, 50%, 0.4)`), [0, 255, 255, 0.4]);
  });

  it('parses hwb()', () => {
    approxRgb(parseColor('hwb(0 0% 0%)'), [255, 0, 0, 1]);
    approxRgb(parseColor('hwb(0 100% 0%)'), [255, 255, 255, 1]);
    approxRgb(parseColor('hwb(0 50% 50%)'), [127.5, 127.5, 127.5, 1]);
    approxRgb(parseColor('hwb(240 20% 20% / 0.5)'), [51, 51, 204, 0.5]);
  });

  it('parses oklab() and oklch()', () => {
    approxRgb(parseColor('oklab(1 0 0)'), [255, 255, 255, 1], 1);
    approxRgb(parseColor('oklab(0 0 0)'), [0, 0, 0, 1], 1);
    approxRgb(parseColor('oklab(50% 0 0)'), [99, 99, 99, 1], 2);
    approxRgb(parseColor('oklch(0.6279 0.2577 29.23)'), [255, 0, 0, 1], 3);
    approxRgb(parseColor('oklch(98.5% 0.002 247.8 / 80%)'), [249, 250, 251, 0.8], 3);
  });

  it('parses CIE lab() and lch()', () => {
    approxRgb(parseColor('lab(100 0 0)'), [255, 255, 255, 1], 2);
    approxRgb(parseColor('lab(0 0 0)'), [0, 0, 0, 1], 2);
    approxRgb(parseColor('lab(54.29 80.81 69.89)'), [255, 0, 0, 1], 4);
    approxRgb(parseColor('lch(50% 0 0 / 0.5)'), [119, 119, 119, 0.5], 3);
  });

  it('parses color() wide-gamut spaces', () => {
    approxRgb(parseColor('color(srgb 1 0.5 0 / 0.75)'), [255, 127.5, 0, 0.75], 1);
    approxRgb(parseColor('color(srgb-linear 1 1 1)'), [255, 255, 255, 1], 1);
    approxRgb(parseColor('color(display-p3 0.5 0.5 0.5)'), [127.5, 127.5, 127.5, 1], 2);
    approxRgb(parseColor('color(a98-rgb 0 0 0)'), [0, 0, 0, 1], 1);
    approxRgb(parseColor('color(rec2020 1 1 1)'), [255, 255, 255, 1], 2);
    approxRgb(parseColor('color(xyz-d65 0.95047 1 1.08883)'), [255, 255, 255, 1], 2);
  });

  it('parses color-mix() and light-dark()', () => {
    approxRgb(parseColor('color-mix(in srgb, #ffffff, #000000)'), [127.5, 127.5, 127.5, 1], 1);
    approxRgb(parseColor('color-mix(in srgb, red 25%, blue)'), [63.75, 0, 191.25, 1], 2);
    approxRgb(parseColor('color-mix(in srgb, white 20%, black 20%)'), [127.5, 127.5, 127.5, 0.4], 2);
    approxRgb(parseColor('light-dark(#ffffff, #141618)'), [20, 22, 24, 1], 0.1);
  });

  it('parses named CSS colors and transparent', () => {
    approxRgb(parseColor('rebeccapurple'), [102, 51, 153, 1], 0.01);
    approxRgb(parseColor('WhiteSmoke'), [245, 245, 245, 1], 0.01);
    approxRgb(parseColor('transparent'), [0, 0, 0, 0], 0.01);
    assert.equal(parseColor('notacolor'), null);
    assert.equal(parseColor('10px'), null);
  });

  it('parses bare Tailwind / shadcn triplets', () => {
    const r1 = parseBareRgbTriplet('255 255 255');
    assert.ok(r1 && !r1.comma);
    approxRgb(r1.rgb, [255, 255, 255, 1], 0.01);

    const r2 = parseBareRgbTriplet('30, 41, 59');
    assert.ok(r2 && r2.comma);
    approxRgb(r2.rgb, [30, 41, 59, 1], 0.01);
    assert.equal(parseBareRgbTriplet('10px 20px 30px'), null);
    assert.equal(parseBareRgbTriplet('300 0 0'), null);

    const h1 = parseBareHslTriplet('222.2 84% 4.9%');
    assert.ok(h1 && !h1.comma);
    assert.ok(h1.rgb[0] < 10 && h1.rgb[2] < 30);

    const o1 = parseBareOklchTriplet('0.985 0.002 247.8');
    assert.ok(o1);
    approxRgb(o1.rgb, [249, 250, 251, 1], 3);
  });
});
