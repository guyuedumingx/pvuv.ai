import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tipMod = require(path.resolve('workers/console/public/chart-tooltip.js'));

const ZH = {
  '{n} release annotation · hover flag': '{n} 条发版标注 · 悬停标记',
  '{n} release annotations · hover flag': '{n} 条发版标注 · 悬停标记',
  '{n} annotation': '{n} 条发版标注',
  '{n} annotations': '{n} 条发版标注',
  '+{n} more': '还有 {n} 条',
  'Manage': '管理',
  'Close': '关闭',
};
const tZh = (s) => ZH[s] || s;
const tEn = (s) => s;

const SAMPLE_ANNS = Array.from({ length: 9 }, (_, i) => ({
  id: i + 1,
  event_date: i < 4 ? '2026-12-02' : '2026-12-01',
  category: i === 1 ? 'marketing' : 'release',
  title: `v${13 - i}: Zero-friction auto-named create + inline rename + 1-tap demo + vibe tags + SOS + Story sticker guide + /digital-advent-calendar`,
  url: i === 0 ? 'https://example.com/releases/v13' : null,
}));

test('1. Data-point tooltip geometry: beside point, flips left near right edge, stays above invalid strip & inside card', () => {
  const { computeTooltipPosition } = tipMod;

  // Low data point in middle of desktop chart -> right of anchor, above anchor & invalid strip
  const low = computeTooltipPosition({
    hostW: 1080, hostH: 270, hostLeft: 180, hostTop: 320,
    viewportW: 1440, viewportH: 900,
    tipW: 220, tipH: 94,
    anchorX: 300, anchorY: 175,
    safeBottom: 180,
    mode: 'data',
  });
  assert.equal(low.side, 'right');
  assert.equal(low.vplace, 'above');
  assert.ok(low.left >= 300 + 16, 'must sit to the right of hovered dot');
  assert.ok(low.top + 94 <= 175, 'must sit above hovered dot');
  assert.ok(low.top + 94 <= 180, 'must not overlap invalid-traffic strip');
  assert.ok(low.left >= 8 && low.left + 220 <= 1080 - 8, 'must clamp inside card horizontally');

  // High peak point -> right of anchor, top-aligned beside peak, well above invalid strip
  const high = computeTooltipPosition({
    hostW: 1080, hostH: 270, hostLeft: 180, hostTop: 320,
    viewportW: 1440, viewportH: 900,
    tipW: 220, tipH: 94,
    anchorX: 650, anchorY: 36,
    safeBottom: 180,
    mode: 'data',
  });
  assert.equal(high.side, 'right');
  assert.ok(high.left >= 650 + 16, 'must not cover hovered peak dot');
  assert.ok(high.top >= 8 && high.top + 94 <= 180, 'stays inside card and clear of invalid strip');

  // Right-edge data point -> automatically flips LEFT and stays inside card
  const rightEdge = computeTooltipPosition({
    hostW: 1080, hostH: 270, hostLeft: 180, hostTop: 320,
    viewportW: 1440, viewportH: 900,
    tipW: 220, tipH: 94,
    anchorX: 980, anchorY: 160,
    safeBottom: 180,
    mode: 'data',
  });
  assert.equal(rightEdge.side, 'left');
  assert.ok(rightEdge.left + 220 <= 980 - 16, 'must sit cleanly to the left of right-edge dot');
  assert.ok(rightEdge.left >= 8, 'must stay inside card left edge');
});

test('2. Mobile viewport & annotation popover geometry: never overflows viewport - 24px, flips on edge badges', () => {
  const { computeTooltipPosition } = tipMod;

  // Mobile 375px short chart (hostH=105, tipH=94) -> docks below card instead of covering hovered point
  const mobile = computeTooltipPosition({
    hostW: 335, hostH: 105, hostLeft: 20, hostTop: 380,
    viewportW: 375, viewportH: 812,
    tipW: 260, tipH: 94,
    anchorX: 165, anchorY: 52,
    mode: 'data',
  });
  assert.equal(mobile.side, 'center');
  assert.equal(mobile.vplace, 'below-card');
  const vpLeft = 20 + mobile.left;
  assert.ok(vpLeft >= 12 && vpLeft + 260 <= 375 - 12, 'mobile tooltip stays within viewport - 24px');

  // Annotation badge at left edge (00:00) -> popover opens to the RIGHT of badge
  const popLeftBadge = computeTooltipPosition({
    hostW: 1080, hostH: 270, hostLeft: 180, hostTop: 320,
    viewportW: 1440, viewportH: 900,
    tipW: 360, tipH: 165,
    anchorX: 70, anchorY: 32, anchorW: 18, anchorH: 15,
    gap: 8, mode: 'popover',
  });
  assert.equal(popLeftBadge.side, 'right');
  assert.ok(popLeftBadge.left >= 70 + 9 + 8, 'popover sits beside left-edge badge without covering it');
  assert.ok(popLeftBadge.left + 360 <= 1080 - 8);

  // Annotation badge at right edge (last day) -> popover flips LEFT of badge
  const popRightBadge = computeTooltipPosition({
    hostW: 1080, hostH: 270, hostLeft: 180, hostTop: 320,
    viewportW: 1440, viewportH: 900,
    tipW: 360, tipH: 165,
    anchorX: 1030, anchorY: 32, anchorW: 18, anchorH: 15,
    gap: 8, mode: 'popover',
  });
  assert.equal(popRightBadge.side, 'left');
  assert.ok(popRightBadge.left + 360 <= 1030 - 9 - 8, 'popover flips left of right-edge badge');
  assert.ok(popRightBadge.left >= 8);

  // Popover on narrow mobile 375px (max width 351px) -> stays strictly inside [12, 363] and below badge
  const popMobile = computeTooltipPosition({
    hostW: 335, hostH: 105, hostLeft: 20, hostTop: 380,
    viewportW: 375, viewportH: 812,
    tipW: 351, tipH: 170,
    anchorX: 36, anchorY: 22, anchorW: 12, anchorH: 12,
    gap: 8, mode: 'popover',
  });
  assert.equal(20 + popMobile.left, 12, 'mobile max-width popover aligns to 12px viewport margin');
  assert.ok(popMobile.top > 22, 'mobile popover drops below badge so badge stays visible');
});

test('3. Compact annotation summary row: strictly 1 line and never leaks full annotation titles', () => {
  const { buildAnnotationSummaryRow } = tipMod;
  assert.equal(buildAnnotationSummaryRow([], tZh), '');
  assert.equal(buildAnnotationSummaryRow(null, tZh), '');

  const zhRow = buildAnnotationSummaryRow(SAMPLE_ANNS.slice(0, 4), tZh);
  assert.ok(zhRow.includes('🚩 4 条发版标注'), `expected zh count, got: ${zhRow}`);
  assert.equal((zhRow.match(/class="tt-ann-sum"/g) || []).length, 1);
  assert.ok(!zhRow.includes('Zero-friction'), 'must NEVER leak full annotation title into data tooltip');
  assert.ok(!zhRow.includes('/digital-advent-calendar'), 'must NEVER leak full annotation title into data tooltip');

  const enSingle = buildAnnotationSummaryRow(SAMPLE_ANNS.slice(0, 1), tEn);
  assert.ok(enSingle.includes('🚩 1 release annotation'));
  assert.ok(!enSingle.includes('Zero-friction'));
});

test('4. Annotation popover HTML: max 5 single-line ellipsis items + full text in title + "+N more" overflow', () => {
  const { buildAnnotationPopoverHtml } = tipMod;
  const meta = { release: { icon: '🚀' }, marketing: { icon: '📣' }, note: { icon: '📝' } };

  // 4 annotations (same day) -> shows all 4, no "+N more" button
  const html4 = buildAnnotationPopoverHtml(SAMPLE_ANNS.slice(0, 4), '2026-12-02', meta, tZh);
  assert.equal((html4.match(/class="ann-pop-item"/g) || []).length, 4);
  assert.ok(!html4.includes('ann-pop-more'), 'should not show overflow button when <= 5 items');
  assert.ok(html4.includes('title="v13: Zero-friction auto-named create'), 'full title must be preserved in title attribute');
  assert.ok(html4.includes('href="https://example.com/releases/v13"'), 'optional URL renders as link');
  assert.ok(html4.includes('2026-12-02 · 4 条发版标注'));

  // 9 annotations (multi-day week bucket) -> strictly 5 items + "还有 4 条"
  const html9Zh = buildAnnotationPopoverHtml(SAMPLE_ANNS, '2026-11-30 → 2026-12-06', meta, tZh);
  assert.equal((html9Zh.match(/class="ann-pop-item"/g) || []).length, 5);
  assert.ok(html9Zh.includes('class="ann-pop-more"'), 'must render overflow button when > 5 items');
  assert.ok(html9Zh.includes('还有 4 条'), `expected zh overflow text, got: ${html9Zh}`);

  const html9En = buildAnnotationPopoverHtml(SAMPLE_ANNS, '2026-11-30 → 2026-12-06', meta, tEn);
  assert.equal((html9En.match(/class="ann-pop-item"/g) || []).length, 5);
  assert.ok(html9En.includes('+4 more'));

  // Escapes HTML safely in titles
  const xssHtml = buildAnnotationPopoverHtml(
    [{ event_date: '2026-12-02', category: 'release', title: '<img src=x onerror=alert(1)>' }],
    '2026-12-02',
    meta,
    tEn,
  );
  assert.ok(!xssHtml.includes('<img'), 'HTML in annotation title must be escaped');
  assert.ok(xssHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('5. Console CSS & chart integration hygiene: pointer-events, max-width caps, badge layering, no full titles in data tooltips', () => {
  const css = fs.readFileSync(path.resolve('workers/console/public/console.css'), 'utf8');
  const siteHtml = fs.readFileSync(path.resolve('workers/console/public/site.html'), 'utf8');
  const modulesJs = fs.readFileSync(path.resolve('workers/console/public/site-modules.js'), 'utf8');
  const deepJs = fs.readFileSync(path.resolve('workers/console/public/site-deep.js'), 'utf8');
  const publicHtml = fs.readFileSync(path.resolve('workers/console/public/public.html'), 'utf8');

  // CSS guarantees
  const ttBlock = css.slice(css.indexOf('.tt {'), css.indexOf('.tt[hidden]'));
  assert.ok(ttBlock.includes('pointer-events: none'), '.tt must stay pointer-events: none');
  assert.ok(ttBlock.includes('max-width: min(300px, calc(100vw - 24px))'), '.tt must enforce compact & mobile max-width');
  assert.ok(!ttBlock.includes('white-space: nowrap'), '.tt must not force nowrap across whole tooltip');

  const popBlock = css.slice(css.indexOf('.ann-pop {'), css.indexOf('.ann-pop[hidden]'));
  assert.ok(popBlock.includes('max-width: min(360px, calc(100vw - 24px))'), '.ann-pop must cap at 360px / viewport - 24px');
  assert.ok(css.includes('.ann-pop-txt') && css.includes('text-overflow: ellipsis'), 'annotation items must use single-line ellipsis');

  // Neither main chart nor growth chart dumps full a.title into data-point tooltips
  assert.ok(!siteHtml.includes('esc(a.title)'), 'site.html must not dump full annotation title into hover tooltip');
  assert.ok(!modulesJs.includes('C.esc(a.title)'), 'site-modules.js must not dump full annotation title into hover tooltip');
  assert.ok(siteHtml.includes('buildAnnotationSummaryRow'));
  assert.ok(modulesJs.includes('buildAnnotationSummaryRow'));

  // Interactive badges sit AFTER hit rects in SVG DOM order so pointer events reach them
  assert.ok(siteHtml.indexOf('id="chairHit"') < siteHtml.indexOf('${ann.badgesSvg}'), 'site.html badges must render above #chairHit');
  assert.ok(modulesJs.indexOf('id="grHit"') < modulesJs.indexOf('+ ann.badgesSvg'), 'site-modules.js badges must render above #grHit');

  // All 4 charts wire PVChartTip positioning
  assert.ok(siteHtml.includes('/chart-tooltip.js') && siteHtml.includes('PVChartTip.positionTooltip'));
  assert.ok(modulesJs.includes('PVChartTip.positionTooltip'));
  assert.ok(deepJs.includes('PVChartTip.positionTooltip'));
  assert.ok(publicHtml.includes('/chart-tooltip.js') && publicHtml.includes('PVChartTip.positionTooltip'));
});
