/* MyShopSwift — tiny dependency-free QR Code encoder (ISO/IEC 18004, byte mode,
 * versions 1-10, error-correction levels L/M/Q/H). Used by the Clubcard to draw
 * the membership QR in the browser. The mobile app ships a typed copy of the same
 * algorithm (mobile/src/qr.ts); tests/clubcard.test.js asserts both produce the
 * identical module matrix.
 *
 * encode(text, {ecc: "M"})  -> { size, modules: boolean[][] }   (true = dark)
 * toSvg(qr, {border, fg, bg}) -> SVG markup string
 * drawCanvas(ctx, qr, x, y, px, {fg, bg, border})                -> draws onto a 2D canvas
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.MswQR = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var MAX_VERSION = 10;
  var ECC_ORDINAL = { L: 0, M: 1, Q: 2, H: 3 };
  var FORMAT_BITS = { L: 1, M: 0, Q: 3, H: 2 };
  // Index = version (1..10). Source: ISO/IEC 18004 table 9.
  var ECC_PER_BLOCK = [
    [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
    [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
    [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
    [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28]
  ];
  var NUM_BLOCKS = [
    [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
    [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
    [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
    [-1, 1, 1, 2, 4, 4, 6, 6, 8, 8, 11]
  ];

  function utf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") return Array.prototype.slice.call(new TextEncoder().encode(str));
    var out = [], s = unescape(encodeURIComponent(str));
    for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
    return out;
  }

  function numRawDataModules(ver) {
    var size = ver * 4 + 17;
    var result = size * size;
    result -= 8 * 8 * 3;          // finders + separators
    result -= 15 * 2 + 1;         // format info + dark module
    result -= (size - 16) * 2;    // timing
    if (ver >= 2) {
      var n = Math.floor(ver / 7) + 2;
      result -= (n - 1) * (n - 1) * 25;
      result -= (n - 2) * 2 * 20;
      if (ver >= 7) result -= 6 * 3 * 2; // version info
    }
    return result;
  }
  function numDataCodewords(ver, ecc) {
    return Math.floor(numRawDataModules(ver) / 8) - ECC_PER_BLOCK[ecc][ver] * NUM_BLOCKS[ecc][ver];
  }

  // ---- Reed-Solomon over GF(256) / 0x11D ----
  function rsMul(x, y) {
    var z = 0;
    for (var i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d);
      z ^= ((y >>> i) & 1) * x;
    }
    return z;
  }
  function rsDivisor(degree) {
    var result = [];
    for (var i = 0; i < degree - 1; i++) result.push(0);
    result.push(1);
    var root = 1;
    for (var j = 0; j < degree; j++) {
      for (var k = 0; k < result.length; k++) {
        result[k] = rsMul(result[k], root);
        if (k + 1 < result.length) result[k] ^= result[k + 1];
      }
      root = rsMul(root, 0x02);
    }
    return result;
  }
  function rsRemainder(data, divisor) {
    var result = divisor.map(function () { return 0; });
    data.forEach(function (b) {
      var factor = b ^ result.shift();
      result.push(0);
      divisor.forEach(function (coef, i) { result[i] ^= rsMul(coef, factor); });
    });
    return result;
  }

  function appendBits(bits, val, len) {
    for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  }

  function alignmentPositions(ver) {
    if (ver === 1) return [];
    var n = Math.floor(ver / 7) + 2;
    var step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2;
    var result = [6];
    for (var pos = ver * 4 + 10; result.length < n; pos -= step) result.splice(1, 0, pos);
    return result;
  }

  function encode(text, opts) {
    var eccName = ((opts && opts.ecc) || "M").toUpperCase();
    if (!(eccName in ECC_ORDINAL)) throw new Error("Unknown ECC level");
    var ecc = ECC_ORDINAL[eccName];
    var data = utf8Bytes(String(text));

    var version = 0, capacityBits = 0, usedBits = 0;
    for (var v = 1; v <= MAX_VERSION; v++) {
      capacityBits = numDataCodewords(v, ecc) * 8;
      usedBits = 4 + (v < 10 ? 8 : 16) + data.length * 8;
      if (usedBits <= capacityBits) { version = v; break; }
    }
    if (!version) throw new Error("Text too long for this QR encoder");

    var bits = [];
    appendBits(bits, 0x4, 4);                       // byte mode
    appendBits(bits, data.length, version < 10 ? 8 : 16);
    data.forEach(function (b) { appendBits(bits, b, 8); });
    appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
    appendBits(bits, 0, (8 - (bits.length % 8)) % 8);
    for (var pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) appendBits(bits, pad, 8);
    var dataCodewords = [];
    for (var i = 0; i < bits.length; i += 8) {
      var byte = 0;
      for (var j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      dataCodewords.push(byte);
    }

    // ---- split into blocks, add ECC, interleave ----
    var numBlocks = NUM_BLOCKS[ecc][version], blockEccLen = ECC_PER_BLOCK[ecc][version];
    var rawCodewords = Math.floor(numRawDataModules(version) / 8);
    var numShort = numBlocks - (rawCodewords % numBlocks);
    var shortLen = Math.floor(rawCodewords / numBlocks);
    var blocks = [], divisor = rsDivisor(blockEccLen);
    for (var b = 0, k = 0; b < numBlocks; b++) {
      var len = shortLen - blockEccLen + (b < numShort ? 0 : 1);
      var dat = dataCodewords.slice(k, k + len);
      k += len;
      var ec = rsRemainder(dat, divisor);
      if (b < numShort) dat.push(0); // placeholder so columns line up
      blocks.push(dat.concat(ec));
    }
    var all = [];
    for (var col = 0; col < blocks[0].length; col++) {
      blocks.forEach(function (blk, bi) {
        if (col !== shortLen - blockEccLen || bi >= numShort) all.push(blk[col]);
      });
    }

    // ---- draw function patterns ----
    var size = version * 4 + 17;
    var modules = [], isFn = [];
    for (var y = 0; y < size; y++) {
      modules.push(new Array(size).fill(false));
      isFn.push(new Array(size).fill(false));
    }
    function setFn(x, y, dark) { modules[y][x] = dark; isFn[y][x] = true; }

    for (var t = 0; t < size; t++) { setFn(6, t, t % 2 === 0); setFn(t, 6, t % 2 === 0); }
    function finder(cx, cy) {
      for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) {
        var dist = Math.max(Math.abs(dx), Math.abs(dy)), xx = cx + dx, yy = cy + dy;
        if (xx >= 0 && xx < size && yy >= 0 && yy < size) setFn(xx, yy, dist !== 2 && dist !== 4);
      }
    }
    finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
    var ap = alignmentPositions(version);
    for (var a = 0; a < ap.length; a++) for (var c = 0; c < ap.length; c++) {
      if ((a === 0 && c === 0) || (a === 0 && c === ap.length - 1) || (a === ap.length - 1 && c === 0)) continue;
      for (var dy2 = -2; dy2 <= 2; dy2++) for (var dx2 = -2; dx2 <= 2; dx2++)
        setFn(ap[a] + dx2, ap[c] + dy2, Math.max(Math.abs(dx2), Math.abs(dy2)) !== 1);
    }

    function drawFormat(mask) {
      var d = (FORMAT_BITS[eccName] << 3) | mask, rem = d;
      for (var i2 = 0; i2 < 10; i2++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
      var fmt = ((d << 10) | rem) ^ 0x5412;
      function bit(i3) { return ((fmt >>> i3) & 1) !== 0; }
      for (var i4 = 0; i4 <= 5; i4++) setFn(8, i4, bit(i4));
      setFn(8, 7, bit(6)); setFn(8, 8, bit(7)); setFn(7, 8, bit(8));
      for (var i5 = 9; i5 < 15; i5++) setFn(14 - i5, 8, bit(i5));
      for (var i6 = 0; i6 < 8; i6++) setFn(size - 1 - i6, 8, bit(i6));
      for (var i7 = 8; i7 < 15; i7++) setFn(8, size - 15 + i7, bit(i7));
      setFn(8, size - 8, true);
    }
    drawFormat(0); // reserve format area

    if (version >= 7) {
      var rem2 = version;
      for (var i8 = 0; i8 < 12; i8++) rem2 = (rem2 << 1) ^ ((rem2 >>> 11) * 0x1f25);
      var vbits = (version << 12) | rem2;
      for (var i9 = 0; i9 < 18; i9++) {
        var dark = ((vbits >>> i9) & 1) !== 0, ax = size - 11 + (i9 % 3), ay = Math.floor(i9 / 3);
        setFn(ax, ay, dark); setFn(ay, ax, dark);
      }
    }

    // ---- place data bits in zig-zag ----
    var bitIdx = 0, totalBits = all.length * 8;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) {
        for (var jj = 0; jj < 2; jj++) {
          var x = right - jj, upward = ((right + 1) & 2) === 0, yPos = upward ? size - 1 - vert : vert;
          if (!isFn[yPos][x] && bitIdx < totalBits) {
            modules[yPos][x] = ((all[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0;
            bitIdx++;
          }
        }
      }
    }

    // ---- choose mask with lowest penalty ----
    function applyMask(mask) {
      for (var yy = 0; yy < size; yy++) for (var xx = 0; xx < size; xx++) {
        var inv;
        switch (mask) {
          case 0: inv = (xx + yy) % 2 === 0; break;
          case 1: inv = yy % 2 === 0; break;
          case 2: inv = xx % 3 === 0; break;
          case 3: inv = (xx + yy) % 3 === 0; break;
          case 4: inv = (Math.floor(xx / 3) + Math.floor(yy / 2)) % 2 === 0; break;
          case 5: inv = ((xx * yy) % 2) + ((xx * yy) % 3) === 0; break;
          case 6: inv = (((xx * yy) % 2) + ((xx * yy) % 3)) % 2 === 0; break;
          default: inv = (((xx + yy) % 2) + ((xx * yy) % 3)) % 2 === 0;
        }
        if (!isFn[yy][xx] && inv) modules[yy][xx] = !modules[yy][xx];
      }
    }
    function penalty() {
      var result = 0, dark = 0, n = size;
      function runPenalty(getter) {
        var p = 0;
        for (var i = 0; i < n; i++) {
          var run = 1, prev = getter(i, 0);
          for (var j = 1; j < n; j++) {
            var cur = getter(i, j);
            if (cur === prev) { run++; if (run === 5) p += 3; else if (run > 5) p++; }
            else { run = 1; prev = cur; }
          }
          // finder-like 1:1:3:1:1 patterns with 4 light modules either side
          for (var s = 0; s + 11 <= n; s++) {
            var pat1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0], pat2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1], m1 = true, m2 = true;
            for (var q = 0; q < 11; q++) {
              var val = getter(i, s + q) ? 1 : 0;
              if (val !== pat1[q]) m1 = false;
              if (val !== pat2[q]) m2 = false;
            }
            if (m1) p += 40;
            if (m2) p += 40;
          }
        }
        return p;
      }
      result += runPenalty(function (i, j) { return modules[i][j]; });
      result += runPenalty(function (i, j) { return modules[j][i]; });
      for (var y2 = 0; y2 < n - 1; y2++) for (var x2 = 0; x2 < n - 1; x2++) {
        var cc = modules[y2][x2];
        if (cc === modules[y2][x2 + 1] && cc === modules[y2 + 1][x2] && cc === modules[y2 + 1][x2 + 1]) result += 3;
      }
      modules.forEach(function (row) { row.forEach(function (m) { if (m) dark++; }); });
      var total = n * n;
      result += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
      return result;
    }
    var bestMask = 0, bestPenalty = Infinity;
    for (var mask = 0; mask < 8; mask++) {
      applyMask(mask); drawFormat(mask);
      var p = penalty();
      if (p < bestPenalty) { bestPenalty = p; bestMask = mask; }
      applyMask(mask); // undo (XOR is its own inverse)
    }
    applyMask(bestMask); drawFormat(bestMask);

    return { size: size, version: version, ecc: eccName, mask: bestMask, modules: modules };
  }

  function toSvg(qr, opts) {
    opts = opts || {};
    var border = opts.border == null ? 4 : opts.border, fg = opts.fg || "#000", bg = opts.bg || "#fff";
    var dim = qr.size + border * 2, d = [];
    for (var y = 0; y < qr.size; y++) for (var x = 0; x < qr.size; x++)
      if (qr.modules[y][x]) d.push("M" + (x + border) + "," + (y + border) + "h1v1h-1z");
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + dim + " " + dim + '" shape-rendering="crispEdges" role="img" aria-label="Clubcard QR code">' +
      '<rect width="100%" height="100%" fill="' + bg + '"/><path d="' + d.join("") + '" fill="' + fg + '"/></svg>';
  }

  function drawCanvas(ctx, qr, x, y, px, opts) {
    opts = opts || {};
    var border = opts.border == null ? 4 : opts.border, dim = (qr.size + border * 2) * px;
    ctx.fillStyle = opts.bg || "#fff"; ctx.fillRect(x, y, dim, dim);
    ctx.fillStyle = opts.fg || "#000";
    for (var r = 0; r < qr.size; r++) for (var c = 0; c < qr.size; c++)
      if (qr.modules[r][c]) ctx.fillRect(x + (c + border) * px, y + (r + border) * px, px, px);
    return dim;
  }

  return { encode: encode, toSvg: toSvg, drawCanvas: drawCanvas };
});
