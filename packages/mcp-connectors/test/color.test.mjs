/**
 * 颜色帮助函数单测（不依赖浏览器）。
 *
 * 帮助函数以 `/* ==== mcx-color-helpers ==== *​/` 标记区内嵌在 client.js，
 * 这里按标记提取后求值，保证测试对象与线上代码是同一份。
 *
 * 运行：node test/color.test.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'client.js'), 'utf8');
const BEGIN = '/* ==== mcx-color-helpers-begin ==== */';
const END = '/* ==== mcx-color-helpers-end ==== */';
const start = src.indexOf(BEGIN);
const end = src.indexOf(END);
if (start < 0 || end < 0 || end < start) {
  console.error('✕ client.js 中未找到 mcx-color-helpers 标记区');
  process.exit(1);
}
const region = src.slice(start + BEGIN.length, end);

const sandbox = new Function('"use strict";\n' + region + '\nreturn { parseCssColor, relLuminance, contrastRatio, mixOver, pickAutoFg, toCss };')();
const {
  parseCssColor, relLuminance, contrastRatio, mixOver, pickAutoFg, toCss,
} = sandbox;

let failed = 0;
const eq = (name, actual, expected, tol = 0) => {
  const bothArr = Array.isArray(actual) && Array.isArray(expected);
  const ok = tol > 0 && bothArr
    ? actual.length === expected.length && actual.every((v, i) => Math.abs(v - expected[i]) <= tol)
    : tol > 0 && !bothArr
      ? Math.abs(actual - expected) <= tol
      : JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) { failed++; console.error(`✕ ${name}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`); }
  else console.log(`✓ ${name}`);
};

/* ---- parseCssColor ---- */
eq('parse #000000', parseCssColor('#000000'), [0, 0, 0, 1]);
eq('parse #fff', parseCssColor('#fff'), [255, 255, 255, 1]);
eq('parse #0052d9', parseCssColor('#0052d9'), [0, 82, 217, 1]);
eq('parse rgb()', parseCssColor('rgb(0, 82, 217)'), [0, 82, 217, 1]);
eq('parse rgba()', parseCssColor('rgba(255, 255, 255, 0.15)'), [255, 255, 255, 0.15]);
eq('parse transparent', parseCssColor('rgba(0, 0, 0, 0)'), [0, 0, 0, 0]);
eq('parse 非颜色返回 null', parseCssColor('inherit'), null);
eq('parse 空串返回 null', parseCssColor(''), null);

/* ---- relLuminance（WCAG 相对亮度）---- */
eq('luminance 黑=0', relLuminance([0, 0, 0, 1]), 0, 1e-9);
eq('luminance 白=1', relLuminance([255, 255, 255, 1]), 1, 1e-9);
// 腾讯蓝 #0052D9 的相对亮度 ≈ 0.1104（手算参考值）
eq('luminance 腾讯蓝', relLuminance([0, 82, 217, 1]), 0.1104, 0.002);

/* ---- contrastRatio（WCAG 对比度）---- */
eq('contrast 黑白=21', contrastRatio([0, 0, 0, 1], [255, 255, 255, 1]), 21, 0.01);
// #767676 对白是经典 AA 阈值灰 ≈ 4.54:1
eq('contrast #767676/白', contrastRatio([118, 118, 118, 1], [255, 255, 255, 1]), 4.54, 0.05);
eq('contrast 腾讯蓝/白', contrastRatio([0, 82, 217, 1], [255, 255, 255, 1]), 6.54, 0.05);
eq('contrast 对称性', contrastRatio([255, 255, 255, 1], [0, 82, 217, 1]), contrastRatio([0, 82, 217, 1], [255, 255, 255, 1]), 1e-9);

/* ---- mixOver（alpha 合成到不透明底）---- */
eq('mix 白15%到腾讯蓝', mixOver([255, 255, 255, 0.15], [0, 82, 217, 1]), [38, 108, 223, 1], 1.01);
eq('mix alpha=1 原样', mixOver([10, 20, 30, 1], [200, 200, 200, 1]), [10, 20, 30, 1], 1e-9);
eq('mix alpha=0 取底色', mixOver([10, 20, 30, 0], [200, 210, 220, 1]), [200, 210, 220, 1], 1e-9);

/* ---- pickAutoFg（背景亮度取黑白：核心诉求）---- */
const LIGHT = JSON.stringify([255, 255, 255, 1]);
const DARK = JSON.stringify(pickAutoFg([255, 255, 255, 1])); // 浅底 → 深色（具体色值由实现定）
eq('蓝底→白字', JSON.stringify(pickAutoFg([0, 82, 217, 1])), LIGHT);
eq('纯白底→深字', JSON.stringify(pickAutoFg([255, 255, 255, 1])), DARK);
eq('淡蓝底(#f0f6fc)→深字', JSON.stringify(pickAutoFg([240, 246, 252, 1])), DARK);
eq('纯黑底→白字', JSON.stringify(pickAutoFg([0, 0, 0, 1])), LIGHT);
eq('深灰底(#15181d)→白字', JSON.stringify(pickAutoFg([21, 24, 29, 1])), LIGHT);
// 自动色的对比度必须不劣于 4.5:1（AA）
for (const bg of [[0, 82, 217, 1], [255, 255, 255, 1], [240, 246, 252, 1], [21, 24, 29, 1], [0, 0, 0, 1]]) {
  const fg = pickAutoFg(bg);
  const c = contrastRatio(fg, bg);
  eq(`AA 达标 bg=rgb(${bg.slice(0, 3).join(',')}) ratio=${c.toFixed(2)}`, c >= 4.5 ? c : -1, c);
}

/* ---- toCss ---- */
eq('toCss 输出 rgb()', toCss([38, 108, 223, 1]), 'rgb(38, 108, 223)');

console.log(failed === 0 ? '\n全部通过 ✓' : `\n${failed} 项失败 ✕`);
process.exit(failed === 0 ? 0 : 1);
