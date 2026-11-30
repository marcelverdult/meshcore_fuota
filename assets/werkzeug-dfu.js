(function (root) {
  // Serial DFU for nRF52 repeaters with the Adafruit bootloader (single bank, application only).
  // Protocol rebuilt from the behaviour of adafruit-nrfutil `dfu serial --singlebank --touch 1200`
  // (nordicsemi/dfu/dfu_transport_serial.py, util.py, crc16.py, dfu.py) and the Adafruit nRF52 bootloader
  // (lib/sdk11 dfu_transport_serial.c); no code taken from either. Runs in the browser (Web Serial) and in Node.
  // A transport is { open(baud), write(bytes), read(ms) -> bytes (empty on timeout), close() }.
  "use strict";

  var isNode = typeof process === "object" && !!(process.versions && process.versions.node);
  var nodeReq = isNode && typeof require === "function" ? require : null;

  // error texts by key; err.key picks the text, err.message is the German one
  var TEXT = {
    sha256: ["Prüfsumme stimmt nicht: die Datei ist beschädigt oder nicht die erwartete. Nicht geflasht.",
      "Checksum mismatch: the file is damaged or not the expected one. Nothing was flashed."],
    zip: ["Die Datei ist kein lesbares DFU-Paket (ZIP).", "The file is not a readable DFU package (ZIP)."],
    manifest: ["Im Paket fehlt manifest.json, die .dat oder die .bin.", "The package lacks manifest.json, the .dat or the .bin."],
    onlyApp: ["Das Paket enthält Bootloader oder SoftDevice. Das Werkzeug schreibt nur die Anwendung.",
      "The package contains a bootloader or SoftDevice. The tool only writes the application."],
    size: ["Die Firmware hat eine ungültige Größe.", "The firmware has an invalid size."],
    open: ["Der serielle Port lässt sich nicht öffnen. Ist er in einem anderen Programm offen?",
      "Cannot open the serial port. Is it open in another program?"],
    bootloader: ["Der Bootloader-Port ist nicht erschienen. Gerät neu einstecken und erneut versuchen.",
      "The bootloader port did not appear. Replug the device and try again."],
    ackTimeout: ["Das Gerät antwortet nicht mehr (keine Bestätigung). Flashe erneut.",
      "The device stopped answering (no acknowledgement). Flash again."],
    ackWrong: ["Das Gerät hat ein Paket dreimal nicht angenommen. Flashe erneut.",
      "The device rejected a packet three times. Flash again."],
    aborted: ["Abgebrochen. Flashe erneut.",
      "Aborted. Flash again."]
  };
  function DfuError(key, detail) {
    var t = TEXT[key] || [key, key];
    var e = new Error(t[0] + (detail ? " (" + detail + ")" : ""));
    e.name = "DfuError"; e.key = key; e.de = t[0]; e.en = t[1]; e.detail = detail || "";
    return e;
  }
  function text(key, lang) { var t = TEXT[key]; return t ? t[lang === "en" ? 1 : 0] : key; }

  // ---- checksums ----
  // CRC-16/CCITT (init 0xFFFF) as the bootloader checks it over HCI header plus payload
  function crc16(b, crc) {
    crc = crc === undefined ? 0xffff : crc;
    for (var i = 0; i < b.length; i++) {
      crc = ((crc >> 8) | (crc << 8)) & 0xffff;
      crc ^= b[i];
      crc ^= (crc & 0xff) >> 4;
      crc = (crc ^ (crc << 12)) & 0xffff;
      crc = (crc ^ ((crc & 0xff) << 5)) & 0xffff;
    }
    return crc;
  }
  var CRC32 = null;
  function crc32(b) {
    if (!CRC32) {
      CRC32 = new Uint32Array(256);
      for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC32[n] = c >>> 0; }
    }
    var x = 0xffffffff;
    for (var i = 0; i < b.length; i++) x = CRC32[(x ^ b[i]) & 0xff] ^ (x >>> 8);
    return (x ^ 0xffffffff) >>> 0;
  }
  function hex(b) { var s = ""; for (var i = 0; i < b.length; i++) s += (b[i] < 16 ? "0" : "") + b[i].toString(16); return s; }
  async function sha256Hex(b) {
    if (root.crypto && root.crypto.subtle) return hex(new Uint8Array(await root.crypto.subtle.digest("SHA-256", b)));
    return nodeReq("node:crypto").createHash("sha256").update(b).digest("hex");
  }

  // ---- ZIP (stored or deflate, central directory, CRC-32 checked) ----
  async function inflateRaw(b) {
    if (nodeReq) return new Uint8Array(nodeReq("node:zlib").inflateRawSync(b));
    var s = new Blob([b]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  async function readZip(zip) {
    var dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength), files = {}, eocd = -1;
    for (var i = zip.length - 22; i >= 0 && i >= zip.length - 22 - 65535; i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw DfuError("zip", "no end record");
    var count = dv.getUint16(eocd + 10, true), p = dv.getUint32(eocd + 16, true);
    for (var n = 0; n < count; n++) {
      if (p + 46 > zip.length || dv.getUint32(p, true) !== 0x02014b50) throw DfuError("zip", "central directory");
      var flags = dv.getUint16(p + 8, true), method = dv.getUint16(p + 10, true), crc = dv.getUint32(p + 16, true);
      var csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true);
      var nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      var off = dv.getUint32(p + 42, true), name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nlen));
      p += 46 + nlen + xlen + clen;
      if (flags & 1) throw DfuError("zip", "encrypted");
      if (dv.getUint32(off, true) !== 0x04034b50) throw DfuError("zip", "local header " + name);
      var start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true), raw = zip.subarray(start, start + csize);
      var data = null;
      try { data = method === 0 ? raw : method === 8 ? await inflateRaw(raw) : null; } catch (e) { throw DfuError("zip", "inflate " + name); }
      if (!data) throw DfuError("zip", "method " + method);
      if (data.length !== usize || crc32(data) !== crc) throw DfuError("zip", "crc " + name);
      files[name] = data;
    }
    return files;
  }
  // manifest.json plus the application .dat and .bin; anything else than an application is refused
  async function readPackage(zip) {
    var f = await readZip(zip), m;
    try { m = JSON.parse(new TextDecoder().decode(f["manifest.json"])).manifest; } catch (e) { throw DfuError("manifest", "manifest.json"); }
    if (!m) throw DfuError("manifest", "manifest.json");
    if (m.softdevice || m.bootloader || m.softdevice_bootloader) throw DfuError("onlyApp");
    var a = m.application;
    if (!a || !f[a.dat_file] || !f[a.bin_file]) throw DfuError("manifest", a ? a.bin_file + "/" + a.dat_file : "application");
    var bin = f[a.bin_file];
    if (!bin.length || bin.length % 4) throw DfuError("size", String(bin.length));
    return { manifest: m, dat: f[a.dat_file], bin: bin };
  }

  // ---- HCI packets in SLIP frames ----
  var START = 3, INIT = 1, DATA = 4, STOP = 5, MODE_APP = 4, CHUNK = 512;
  var PAGE = 4096, ERASE_S = 0.0897, WRITE_S = (PAGE / 4) * 0.0001;
  function u32(v) { return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]; }
  function slipEncode(b) {
    var o = [0xc0];
    for (var i = 0; i < b.length; i++) {
      if (b[i] === 0xc0) o.push(0xdb, 0xdc); else if (b[i] === 0xdb) o.push(0xdb, 0xdd); else o.push(b[i]);
    }
    o.push(0xc0);
    return Uint8Array.from(o);
  }
  // content between two 0xC0, unescaped; null if an escape is broken
  function slipDecode(b) {
    var o = [];
    for (var i = 0; i < b.length; i++) {
      if (b[i] !== 0xdb) { o.push(b[i]); continue; }
      var c = b[++i];
      if (c === 0xdc) o.push(0xc0); else if (c === 0xdd) o.push(0xdb); else return null;
    }
    return Uint8Array.from(o);
  }
  // header: seq, next seq, integrity check and reliable bits, type 14, 12 bit length, header checksum
  function hciPacket(seq, payload) {
    var len = payload.length, h = [seq | (((seq + 1) & 7) << 3) | 0x40 | 0x80, 14 | ((len & 0xf) << 4), (len >> 4) & 0xff];
    h.push((-(h[0] + h[1] + h[2])) & 0xff);
    var body = new Uint8Array(4 + len + 2);
    body.set(h, 0); body.set(payload, 4);
    var crc = crc16(body.subarray(0, 4 + len));
    body[4 + len] = crc & 0xff; body[5 + len] = crc >> 8;
    return slipEncode(body);
  }
  function concat(a, b) { var o = new Uint8Array(a.length + b.length); o.set(a, 0); o.set(b, a.length); return o; }
  // the frames of one application update in sending order, with the pause after each frame in seconds
  function buildFrames(pkg) {
    var len = pkg.bin.length, out = [], seq = 0;
    function add(payload, pause) { seq = (seq + 1) & 7; out.push({ seq: seq, frame: hciPacket(seq, payload), pause: pause }); }
    add(Uint8Array.from([].concat(u32(START), u32(MODE_APP), u32(0), u32(0), u32(len))), Math.max(0.5, (Math.floor(len / PAGE) + 1) * ERASE_S));
    add(concat(concat(Uint8Array.from(u32(INIT)), pkg.dat), new Uint8Array(2)), 0);
    for (var i = 0, n = 0; i < len; i += CHUNK, n++) {
      var last = i + CHUNK >= len;
      add(concat(Uint8Array.from(u32(DATA)), pkg.bin.subarray(i, i + CHUNK)), (n % 8 === 0 ? WRITE_S : 0) + (last ? WRITE_S : 0));
      out[out.length - 1].data = true;
    }
    add(Uint8Array.from(u32(STOP)), 0);
    return out;
  }

  // ---- running the update ----
  function sleeper(signal) {
    return function (s) {
      return new Promise(function (ok, fail) {
        if (signal && signal.aborted) return fail(DfuError("aborted"));
        var t = setTimeout(done, s * 1000);
        function done() { if (signal) signal.removeEventListener("abort", stop); ok(); }
        function stop() { clearTimeout(t); fail(DfuError("aborted")); }
        if (signal) signal.addEventListener("abort", stop);
      });
    };
  }
  // reads until one non-empty SLIP frame with a valid header arrives; returns its ack number
  async function readAck(port, buf, timeoutMs, signal) {
    var end = Date.now() + timeoutMs;
    for (;;) {
      if (signal && signal.aborted) throw DfuError("aborted");
      var a = buf.b.indexOf(0xc0);
      while (a >= 0) {
        var z = buf.b.indexOf(0xc0, a + 1);
        if (z < 0) break;
        var f = slipDecode(buf.b.subarray(a + 1, z));
        buf.b = buf.b.subarray(z);
        a = 0;
        if (f && f.length >= 4 && ((f[0] + f[1] + f[2] + f[3]) & 0xff) === 0) { buf.b = buf.b.subarray(1); return (f[0] >> 3) & 7; }
      }
      var left = end - Date.now();
      if (left <= 0) throw DfuError("ackTimeout");
      var chunk = await port.read(Math.min(left, 200));
      if (chunk && chunk.length) buf.b = concat(buf.b, chunk);
    }
  }

  // 1200 baud touch: the application sees baud 1200 and DTR falling and restarts into the serial bootloader
  async function touch1200(port, wait) {
    try { await port.open(1200); } catch (e) { throw DfuError("open", e && e.message); }
    await wait(0.1);
    await port.close();
    await wait(1.5);
  }

  // opts: zip (bytes), sha256 (hex, required), app (transport for the touch, optional),
  // bootloader (transport, or async function returning one: the browser asks a second port dialog there),
  // onProgress({ phase, sent, total }), signal (AbortSignal), ackTimeoutMs (1000), sleep (s -> Promise, for tests)
  async function flash(opts) {
    var progress = opts.onProgress || function () {}, signal = opts.signal, wait = opts.sleep || sleeper(signal);
    var zip = opts.zip instanceof Uint8Array ? opts.zip : new Uint8Array(opts.zip);
    if (!opts.sha256) throw DfuError("sha256", "no checksum given");
    progress({ phase: "verify" });
    if ((await sha256Hex(zip)) !== String(opts.sha256).toLowerCase().trim()) throw DfuError("sha256");
    var pkg = await readPackage(zip), frames = buildFrames(pkg), total = pkg.bin.length;
    if (signal && signal.aborted) throw DfuError("aborted");
    if (opts.app) { progress({ phase: "touch" }); await touch1200(opts.app, wait); }
    progress({ phase: "bootloader" });
    var port = typeof opts.bootloader === "function" ? await opts.bootloader() : opts.bootloader;
    if (!port) throw DfuError("bootloader");
    try { await port.open(115200); } catch (e) { throw DfuError("open", e && e.message); }
    var buf = { b: new Uint8Array(0) }, sent = 0;
    try {
      await wait(0.1);
      for (var i = 0; i < frames.length; i++) {
        var fr = frames[i], expect = (fr.seq + 1) & 7, ok = false;
        progress({ phase: i === 0 ? "erase" : i === 1 ? "init" : fr.data ? "data" : "stop", sent: sent, total: total });
        for (var tries = 0; tries < 3 && !ok; tries++) {
          if (signal && signal.aborted) throw DfuError("aborted");
          await port.write(fr.frame);
          ok = (await readAck(port, buf, opts.ackTimeoutMs || 1000, signal)) === expect;
        }
        if (!ok) throw DfuError("ackWrong", "frame " + i);
        if (fr.data) sent = Math.min(total, sent + CHUNK);
        if (fr.pause) await wait(fr.pause);
      }
      progress({ phase: "activate", sent: total, total: total });
    } finally {
      try { await port.close(); } catch (e) {}
    }
    await wait(ERASE_S + WRITE_S);
    progress({ phase: "done", sent: total, total: total });
    return { size: total, frames: frames.length };
  }

  // ---- transports ----
  // Web Serial: one read loop per open port feeds a queue, read(ms) takes what arrived
  function webSerialTransport(sp) {
    var reader = null, queue = [], waiter = null, loop = null;
    function wake() { if (waiter) { var w = waiter; waiter = null; w(); } }
    return {
      port: sp,
      open: async function (baud) {
        await sp.open({ baudRate: baud });
        reader = sp.readable.getReader(); queue = [];
        loop = (async function () {
          try { for (;;) { var r = await reader.read(); if (r.done) break; queue.push(r.value); wake(); } } catch (e) {}
        })();
      },
      write: async function (b) { var w = sp.writable.getWriter(); try { await w.write(b); } finally { w.releaseLock(); } },
      read: async function (ms) {
        if (!queue.length) await new Promise(function (ok) { waiter = ok; setTimeout(wake, ms); });
        var all = new Uint8Array(0); while (queue.length) all = concat(all, queue.shift()); return all;
      },
      close: async function () {
        if (reader) { try { await reader.cancel(); } catch (e) {} await loop; reader.releaseLock(); reader = null; }
        try { await sp.setSignals({ dataTerminalReady: false }); } catch (e) {}
        await sp.close();
      }
    };
  }
  // Node: the caller passes the SerialPort class of the npm package `serialport`, so this file needs no install
  function nodeSerialTransport(SerialPort, path) {
    var sp = null, queue = [], waiter = null;
    function wake() { if (waiter) { var w = waiter; waiter = null; w(); } }
    function call(fn) { return new Promise(function (ok, fail) { fn(function (e) { if (e) fail(e); else ok(); }); }); }
    return {
      path: path,
      open: async function (baud) {
        sp = new SerialPort({ path: path, baudRate: baud, autoOpen: false }); queue = [];
        sp.on("data", function (d) { queue.push(new Uint8Array(d)); wake(); });
        await call(function (cb) { sp.open(cb); });
      },
      write: function (b) { return call(function (cb) { sp.write(Buffer.from(b), function (e) { if (e) return cb(e); sp.drain(cb); }); }); },
      // serialport resolves its read from a native poll callback without running the microtask queue, so arrived
      // bytes wait for the next timer of the process (measured at the bootloader: ACK 99 ms instead of 5 ms).
      // A 2 ms tick while waiting lets them through; it stops as soon as data came or the time is up.
      read: async function (ms) {
        if (!queue.length) {
          var end = Date.now() + ms, tick = null;
          await new Promise(function (ok) { waiter = ok; tick = setInterval(function () { if (Date.now() >= end) wake(); }, 2); });
          clearInterval(tick);
        }
        var all = new Uint8Array(0); while (queue.length) all = concat(all, queue.shift()); return all;
      },
      close: async function () { if (sp && sp.isOpen) await call(function (cb) { sp.close(cb); }); sp = null; }
    };
  }

  var api = {
    flash: flash, readZip: readZip, readPackage: readPackage, buildFrames: buildFrames, touch1200: touch1200,
    hciPacket: hciPacket, slipEncode: slipEncode, slipDecode: slipDecode, crc16: crc16, crc32: crc32, sha256Hex: sha256Hex,
    webSerialTransport: webSerialTransport, nodeSerialTransport: nodeSerialTransport, DfuError: DfuError, text: text, TEXT: TEXT
  };
  if (typeof module === "object" && module.exports) module.exports = api; else root.fuotaDfu = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
