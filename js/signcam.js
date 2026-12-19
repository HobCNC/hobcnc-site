/* HobCNC sign CAM: lays out text on a board, builds pocket toolpaths
   and writes G-code for grblHAL. Plain script; needs opentype.js and
   clipper-lib loaded first. Exposes window.SignCAM. */
(function (root) {
  'use strict';

  // Machine settings. Check these against your own machine and bit.
  var CAM = {
    toolDia: 3.175,      // mm, 1/8" flat end mill
    stepover: 0.4,       // fraction of tool diameter
    depth: 3.0,          // mm, total pocket depth
    stepDown: 1.0,       // mm per pass
    feed: 1000,          // mm/min cutting
    plunge: 300,         // mm/min plunging
    rpm: 18000,          // spindle speed (S word)
    safeZ: 15,           // mm, start/end height
    travelZ: 3,          // mm, between loops
    margin: 12.7,        // mm, clear border around the text (1/2")
    lineGap: 0.25,       // fraction of line height between lines
    cornerR: 6           // mm, board corner radius (preview only)
  };

  var SCALE = 1000; // clipper works in integers: 1 unit = 1 micron
  var C = root.ClipperLib;

  function flattenPath(cmds) {
    // opentype commands (y down) -> array of closed polylines (y up), mm units of the font size
    var polys = [], cur = null, x = 0, y = 0, sx = 0, sy = 0, N = 8;
    function pt(px, py) { cur.push([px, -py]); }
    for (var i = 0; i < cmds.length; i++) {
      var c = cmds[i];
      if (c.type === 'M') { if (cur && cur.length > 2) polys.push(cur); cur = []; x = sx = c.x; y = sy = c.y; pt(x, y); }
      else if (c.type === 'L') { x = c.x; y = c.y; pt(x, y); }
      else if (c.type === 'Q') {
        for (var t = 1; t <= N; t++) { var s = t / N, u = 1 - s;
          pt(u*u*x + 2*u*s*c.x1 + s*s*c.x, u*u*y + 2*u*s*c.y1 + s*s*c.y); }
        x = c.x; y = c.y;
      } else if (c.type === 'C') {
        for (var k = 1; k <= N; k++) { var a = k / N, b = 1 - a;
          pt(b*b*b*x + 3*b*b*a*c.x1 + 3*b*a*a*c.x2 + a*a*a*c.x,
             b*b*b*y + 3*b*b*a*c.y1 + 3*b*a*a*c.y2 + a*a*a*c.y); }
        x = c.x; y = c.y;
      } else if (c.type === 'Z') { if (cur && cur.length > 2) polys.push(cur); cur = null; x = sx; y = sy; }
    }
    if (cur && cur.length > 2) polys.push(cur);
    return polys;
  }

  function bbox(polys) {
    var b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    polys.forEach(function (p) { p.forEach(function (q) {
      if (q[0] < b.x0) b.x0 = q[0]; if (q[0] > b.x1) b.x1 = q[0];
      if (q[1] < b.y0) b.y0 = q[1]; if (q[1] > b.y1) b.y1 = q[1]; }); });
    return b;
  }

  function toClip(polys) {
    return polys.map(function (p) { return p.map(function (q) { return { X: Math.round(q[0] * SCALE), Y: Math.round(q[1] * SCALE) }; }); });
  }
  function fromClip(paths) {
    return paths.map(function (p) { return p.map(function (q) { return [q.X / SCALE, q.Y / SCALE]; }); });
  }
  function union(paths) {
    var c = new C.Clipper(), out = new C.Paths();
    c.AddPaths(paths, C.PolyType.ptSubject, true);
    c.Execute(C.ClipType.ctUnion, out, C.PolyFillType.pftNonZero, C.PolyFillType.pftNonZero);
    return out;
  }
  function offset(paths, mm) {
    var o = new C.ClipperOffset(2, 0.04 * SCALE), out = new C.Paths();
    o.AddPaths(paths, C.JoinType.jtRound, C.EndType.etClosedPolygon);
    o.Execute(out, mm * SCALE);
    return out;
  }
  // drop points closer than 0.08 mm to the last kept one
  function thin(loop) {
    var out = [loop[0]];
    for (var i = 1; i < loop.length; i++) {
      var a = out[out.length - 1], b = loop[i];
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) >= 0.08) out.push(b);
    }
    return out;
  }
  function area(paths) { var a = 0; paths.forEach(function (p) { a += C.Clipper.Area(p); }); return Math.abs(a) / (SCALE * SCALE); }

  // Lay out up to N lines of text centred on a board. Returns text region in mm.
  function layout(font, lines, boardW, boardH) {
    var raw = [], lineBoxes = [], unit = 100;
    lines.forEach(function (line) {
      var polys = flattenPath(font.getPath(line, 0, 0, unit).commands);
      raw.push(polys);
      lineBoxes.push(polys.length ? bbox(polys) : null);
    });
    var asc = font.ascender / font.unitsPerEm * unit, desc = -font.descender / font.unitsPerEm * unit;
    var lineH = asc + desc, gap = lineH * CAM.lineGap;
    var widest = 0;
    lineBoxes.forEach(function (b) { if (b) widest = Math.max(widest, b.x1 - b.x0); });
    var totalH = lines.length * lineH + (lines.length - 1) * gap;
    var availW = boardW - 2 * CAM.margin, availH = boardH - 2 * CAM.margin;
    if (widest <= 0 || availW <= 0 || availH <= 0) return { polys: [], letterHeight: 0 };
    var s = Math.min(availW / widest, availH / totalH);
    var out = [];
    var top = boardH / 2 + totalH * s / 2;
    raw.forEach(function (polys, i) {
      var b = lineBoxes[i]; if (!b) return;
      var baseline = top - (asc + i * (lineH + gap)) * s;
      var dx = boardW / 2 - (b.x0 + b.x1) / 2 * s;
      polys.forEach(function (p) { out.push(p.map(function (q) { return [q[0] * s + dx, q[1] * s + baseline]; })); });
    });
    // cap height of an "H" gives the customer a real letter size
    var capH = (font.tables.os2 && font.tables.os2.sCapHeight ? font.tables.os2.sCapHeight : font.ascender * 0.7) / font.unitsPerEm * unit * s;
    return { polys: out, letterHeight: capH };
  }

  // Build everything: cut region, preview shapes, toolpath loops, coverage.
  function plan(font, lines, boardW, boardH) {
    var lay = layout(font, lines, boardW, boardH);
    if (!lay.polys.length) return { empty: true };
    var r = CAM.toolDia / 2, step = CAM.toolDia * CAM.stepover;
    var region = union(toClip(lay.polys));
    var first = offset(region, -r);
    var cut = offset(first, r); // what the bit can actually reach
    var levels = [], cur = first, guard = 0;
    while (cur.length && guard++ < 400) { levels.push(cur); cur = offset(cur, -step); }
    var want = area(region), got = area(cut);
    return {
      empty: false,
      letterHeight: lay.letterHeight,
      coverage: want ? got / want : 1,
      cutTree: polyTree(cut),
      levels: levels.map(function (lv) { return fromClip(C.Clipper.CleanPolygons(lv, 0.03 * SCALE)).map(thin); }),
      region: region
    };
  }

  // Clipper paths -> nested [{outer, holes:[...] }] for 3D shapes.
  function polyTree(paths) {
    var c = new C.Clipper(), tree = new C.PolyTree();
    c.AddPaths(paths, C.PolyType.ptSubject, true);
    c.Execute(C.ClipType.ctUnion, tree, C.PolyFillType.pftNonZero, C.PolyFillType.pftNonZero);
    var shapes = [];
    function walk(node, lvl) {
      node.Childs().forEach(function (outer) {
        var holes = [];
        outer.Childs().forEach(function (h) { holes.push(fromClip([h.Contour()])[0]); walk(h, lvl + 1); });
        shapes.push({ outer: fromClip([outer.Contour()])[0], holes: holes, top: lvl === 0 });
      });
    }
    walk(tree, 0);
    return shapes;
  }

  function ascii(s) {
    return String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7E]/g, '?').replace(/[()]/g, '');
  }
  function f(n) { return (Math.round(n * 1000) / 1000).toFixed(3).replace(/\.?0+$/, '') || '0'; }

  function gcode(p, info) {
    var L = [], passes = Math.max(1, Math.ceil(CAM.depth / CAM.stepDown - 1e-9));
    L.push('(HobCNC sign order ' + ascii(info.order) + ')');
    info.lines.forEach(function (t, i) { L.push('(Line ' + (i + 1) + ': ' + ascii(t) + ')'); });
    L.push('(Font: ' + ascii(info.font) + ')');
    L.push('(Board: ' + f(info.boardW) + ' x ' + f(info.boardH) + ' mm, ' + ascii(info.wood) + ')');
    L.push('(Origin: X0 Y0 = lower-left corner of board, Z0 = top of board)');
    L.push('(Tool: ' + f(CAM.toolDia) + ' mm flat end mill)');
    L.push('(Pocket depth ' + f(CAM.depth) + ' mm in ' + passes + ' passes)');
    L.push('(Generated for grblHAL)');
    L.push('G21 G90 G17 G94');
    L.push('G54');
    L.push('G0 Z' + f(CAM.safeZ));
    L.push('M3 S' + CAM.rpm);
    L.push('G4 P3');
    var loops = [];
    for (var lv = p.levels.length - 1; lv >= 0; lv--) loops = loops.concat(p.levels[lv]); // inside out, outline last
    for (var k = 1; k <= passes; k++) {
      var z = -Math.min(CAM.depth, k * CAM.stepDown);
      L.push('(Pass ' + k + ' Z' + f(z) + ')');
      loops.forEach(function (loop) {
        if (loop.length < 3) return;
        L.push('G0 X' + f(loop[0][0]) + ' Y' + f(loop[0][1]));
        L.push('G0 Z1');
        L.push('G1 Z' + f(z) + ' F' + CAM.plunge);
        L.push('G1 X' + f(loop[1][0]) + ' Y' + f(loop[1][1]) + ' F' + CAM.feed);
        for (var i = 2; i < loop.length; i++) L.push('G1 X' + f(loop[i][0]) + ' Y' + f(loop[i][1]));
        L.push('G1 X' + f(loop[0][0]) + ' Y' + f(loop[0][1]));
        L.push('G0 Z' + f(CAM.travelZ));
      });
    }
    L.push('G0 Z' + f(CAM.safeZ));
    L.push('M5');
    L.push('G0 X0 Y0');
    L.push('M30');
    return L.join('\n') + '\n';
  }

  root.SignCAM = { CAM: CAM, plan: plan, gcode: gcode };
})(typeof window !== 'undefined' ? window : globalThis);
