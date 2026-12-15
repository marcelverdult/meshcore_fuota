/* FUOTA-Werkzeug, Konfigurator: Befehle, Pruefung vor dem Senden, Zeilenprotokoll, Konfig-Sequenz.
 * Keine Abhaengigkeiten. Laeuft im Browser (window.WerkzeugCli) und unter Node (require). Transport austauschbar:
 *   transport.writeLine(text)      Promise; sendet text plus "\r" (Zeilenende der Firmware)
 *   transport.readLines(timeoutMs) Promise<string[]>; wartet hoechstens timeoutMs auf das erste Byte, gibt dann die
 *                                  bis zur ersten Sendepause (Adapter: etwa 100 ms) angekommenen Zeilen zurueck,
 *                                  ohne Zeilenende; [] wenn nichts kam.
 * Alle Grenzen nach dem Code des PoC-Repos (Stand 1.18-Linie, MESHCORE_FUOTA-Zweig), Datei:Zeile im Kommentar.
 *
 * ZEILENPROTOKOLL (examples/simple_repeater/main.cpp:128-170, src/helpers/fuota/fuota_cli_line.h):
 *  - Puffer command[160]. Jedes Byte ausser '\n' kommt in den Puffer und wird sofort zurueckgesendet (Echo). '\r' beendet
 *    die Zeile (Echo, dann '\n'). '\n' wird verworfen, "\r\n" und "\r" enden die Zeile also je einmal. Wir senden "\r".
 *  - Der Puffer fasst 159 Zeichen; ist er voll, gilt die Zeile als fertig und das letzte Zeichen wird durch das
 *    Zeilenende ersetzt: hoechstens 158 Zeichen Inhalt (MAX_LINE). Eine laengere Zeile wird NICHT gesendet.
 *  - Antwort: "  -> " plus Text plus Zeilenende (main.cpp:166-168), Text hoechstens 159 Zeichen (reply[160]). Mehrzeilige
 *    Antworten (filter ... list) tragen '\n' im Text. Ein Befehl mit leerer Antwort (z. B. reboot) bekommt keine Zeile:
 *    das ist ein Timeout. Zwischendurch koennen Log-Zeilen des Geraets kommen ("fuota: ..."), sie sind keine Antwort.
 *  - Gesendet wird jede Zeile erst nach der Antwort der vorigen (die Firmware hat keinen Zeilenspeicher ueber die Antwort).
 *
 * AUSGESCHLOSSEN (nie angeboten, siehe EXCLUDED, jeweils mit Grund):
 *  - get/set prv.key (CommonCLI.cpp:637, :890) Identitaet; ein Fehler macht den Knoten fuer das Netz zu einem anderen.
 *  - password, guest.password (CommonCLI.cpp:322, :610) sperrt aus, wenn falsch getippt; Zugangsdaten gehoeren nicht in
 *    eine Webseite.
 *  - erase (CommonCLI.cpp:340) loescht das Dateisystem inklusive Identitaet und Einstellungen.
 *  - poweroff, shutdown (CommonCLI.cpp:56) schaltet das Geraet ab, per USB nur durch Strom wieder zu holen.
 *  - start ota (CommonCLI.cpp:283) schickt den Knoten in das BLE-DFU des Bootloaders, offline bis Strom weg
 *    (fuota_cli_gate.c: eigene Sperre dafuer).
 *  - reboot, clkreboot (CommonCLI.cpp:57-64) trennt die USB-Verbindung mitten in der Sequenz; der Nutzer startet neu.
 *  - fuota apply|begin|mbegin|pbegin|w|mw|pw|end|mend|pend|papply|offer|flood|retract|cert|forget|confirm|clear|cmdtime|
 *    hash|slot|uf2: Update-Ablauf, loeschen Kampagnen oder starten den Tausch/Neustart (FuotaNRF52.cpp:6934-7090).
 *  - Testbefehle (nur mit FUOTA_TEST_CMDS, im Release-Build nicht vorhanden, FuotaNRF52.cpp:1619): badoffer remote tamper
 *    hear deaf fake tflood probe duty peak log reqver life unban stat hang hangboot; filter corrupt|selftest|bench
 *    (ChannelFilterNode.cpp:140-175), filter hopcorrupt (HopFilterNode.cpp:81).
 *  - set freq (nur USB, ohne Pruefung), set af, set dutycycle, set cad, set int.thresh, set radio.rxgain,
 *    set path.hash.mode, region ..., gps ..., sensor ..., bridge.*: nicht im Auftrag (Mindestumfang), also nicht angeboten.
 *
 * ADVERT.INTERVAL-FALLE: CommonCLI.cpp:212-218 (savePrefs): ist advert_interval*2 < 60, wird der Wert 0 (aus). Das
 * laeuft bei JEDEM Befehl, der speichert (alle set, filter add/del), nicht nur bei set name. In der FUOTA-Linie lehnt der
 * Setter alles ausser 0 und 60..510 ab (CommonCLI.cpp:590-600, FuotaDefaults.h:21-22; gespeichert Minuten/2 = 30..255):
 * ein so gesetzter Wert wird nie auf 0 gesetzt. Die Falle trifft nur einen Altwert 1..29 in /prefs.json (Stock-Neuinstall,
 * examples/simple_repeater/MyMesh.cpp:957 setzt 1 = 2 min; die Firmware legt beim Start 360 min darunter,
 * FuotaDefaults.h:132, aber eine Datei mit adv_int gewinnt). Bei 1.17.1 (Stock-Setter) gilt dasselbe, dort auch fuer
 * kleine Werte. Darum steht advert.interval am ENDE der Sequenz, nach dem letzten speichernden Befehl, und wird per
 * get zurueckgelesen. Der Wert ist Minuten/2: ein ungerader Wert kommt abgerundet zurueck (61 -> 60).
 * NICHT VERIFIZIERT: Verhalten der 1.17.1-fuota1-Setter (hier gelten die Grenzen der 1.18-Linie).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WerkzeugCli = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_LINE = 158;            // main.cpp:25 command[160], fuota_cli_line.h: voller Puffer
  var NAME_MAX_BYTES = 31;       // CommonCLI.h:30 node_name[32]
  var ADVERT_NAME_BYTES = 31;    // MeshCore.h:12 MAX_ADVERT_DATA_SIZE 32 minus 1 Byte Kopf (AdvertDataHelpers.cpp:5-23)
  var ADVERT_NAME_BYTES_WITH_LOCATION = 23;   // dazu 8 Byte Standort (lat, lon je 4 Byte)
  var REPLY_PREFIX = '  -> ';    // main.cpp:167

  // ---- Zahlen: gleiche Regeln wie FuotaStrict.h (Zeile 25-90) ----------------------------------------------------
  function isBlank(c) { return c === ' ' || c === '\t' || c === '\r' || c === '\n'; }
  function skip(s, i) { while (i < s.length && isBlank(s[i])) i++; return i; }
  // fuotaParseInt: [Blanks][+|-]Ziffern[Blanks], Bereich lo..hi, Wert ab 1000000010 abgelehnt (Schritt ueber 100000000)
  function parseInt_(s, lo, hi) {
    var i = skip(s, 0), neg = false;
    if (s[i] === '-' || s[i] === '+') { neg = s[i] === '-'; i++; }
    if (!(s[i] >= '0' && s[i] <= '9') || s[i] === undefined) return null;
    var v = 0;
    while (s[i] >= '0' && s[i] <= '9') {
      if (v > 100000000) return null;
      v = v * 10 + (s.charCodeAt(i) - 48);
      i++;
    }
    if (skip(s, i) < s.length) return null;
    if (neg) v = -v;
    return v < lo || v > hi ? null : v;
  }
  // fuotaParseDecimal: [Blanks][+|-]Ziffern[.Ziffern][Blanks], mindestens eine Ziffer, Punkt als Trenner
  function parseDecimal(s, lo, hi) {
    var i = skip(s, 0), start = i;
    if (s[i] === '-' || s[i] === '+') i++;
    var digits = 0;
    while (s[i] >= '0' && s[i] <= '9') { i++; digits++; }
    if (s[i] === '.') { i++; while (s[i] >= '0' && s[i] <= '9') { i++; digits++; } }
    if (digits === 0 || skip(s, i) < s.length) return null;
    var v = Number(s.slice(start, i));
    return v >= lo && v <= hi ? v : null;
  }
  // fuotaParseOnOff: ganzes Wort on|off, kleingeschrieben
  function parseOnOff(s) {
    var t = s.slice(skip(s, 0)), e = t.length;
    while (e > 0 && isBlank(t[e - 1])) e--;
    t = t.slice(0, e);
    return t === 'on' ? 'on' : t === 'off' ? 'off' : null;
  }

  function msg(de, en) { return { de: de, en: en }; }
  function fail(de, en) { return { ok: false, error: msg(de, en) }; }
  function good(value) { return { ok: true, value: value }; }
  function trim(s) { return String(s === undefined || s === null ? '' : s).replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ''); }

  // ---- Werte pruefen (jeder gibt {ok, value} mit bereinigtem Text oder {ok:false, error:{de,en}}) ---------------------
  function intIn(lo, hi, de, en) {
    return function (raw) {
      var t = trim(raw), v = parseInt_(t, lo, hi);
      return v === null ? fail(de, en) : good(String(v));
    };
  }
  function onOff(raw) {
    var v = parseOnOff(trim(raw));
    return v ? good(v) : fail('Nur on oder off.', 'Only on or off.');
  }
  function decimalIn(lo, hi, de, en) {
    return function (raw) {
      var t = trim(raw);
      if (t.indexOf(',') >= 0) return fail('Bitte einen Punkt statt Komma nehmen, zum Beispiel 52.5.', 'Use a point, not a comma, for example 52.5.');
      var v = parseDecimal(t, lo, hi);
      return v === null ? fail(de, en) : good(t.replace(/^\+/, ''));
    };
  }
  function advertMinutes(raw) {   // FuotaDefaults.h:21-22, :107 (0 oder 60..510)
    var v = parseInt_(trim(raw), 0, 510);
    if (v === null || (v !== 0 && v < 60)) return fail('0 (aus) oder 60 bis 510 Minuten.', '0 (off) or 60 to 510 minutes.');
    return good(String(v));
  }
  function floodAdvertHours(raw) {   // FuotaDefaults.h:30-32, :99 (0 oder 24..255)
    var v = parseInt_(trim(raw), 0, 255);
    if (v === null || (v !== 0 && v < 24)) return fail('0 (aus) oder 24 bis 255 Stunden.', '0 (off) or 24 to 255 hours.');
    return good(String(v));
  }
  // Bytes nach UTF-8 (Umlaut 2, Emoji 4): die Firmware zaehlt Bytes (node_name[32]), nicht Zeichen
  function utf8Length(s) { return new TextEncoder().encode(s).length; }
  // So viel vom Namen passt in den Advert (AdvertDataHelpers.cpp:21, validUtf8PrefixLength): ganze Zeichen, nie mitten im UTF-8
  // Kartenwert fuer das Feld lat/lon: auf 5 Nachkommastellen (etwa 1 m) gerundet, ohne Endnullen, in den Wertebereich
  // geklemmt (die Karte kann eine Laenge ausserhalb von -180..180 liefern, wenn man sie ueber die Datumsgrenze schiebt).
  function coordText(v, limit) {
    if (typeof v !== 'number' || !isFinite(v)) return '';
    var x = Math.max(-limit, Math.min(limit, v));
    var t = x.toFixed(5).replace(/0+$/, '').replace(/\.$/, '');
    return t === '-0' ? '0' : t;
  }

  function advertName(name, hasLocation) {
    var limit = hasLocation ? ADVERT_NAME_BYTES_WITH_LOCATION : ADVERT_NAME_BYTES, out = '', used = 0;
    for (var ch of name) { var n = utf8Length(ch); if (used + n > limit) break; out += ch; used += n; }
    return out;
  }
  function hasControl(s) { for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); if (c < 0x20 || c === 0x7f) return true; } return false; }
  function nodeName(raw) {   // CommonCLI.cpp:27-33 isValidName, CommonCLI.cpp:624; main.cpp:139-142 nimmt jedes Byte an
    var s = String(raw === undefined || raw === null ? '' : raw);
    if (!s.length) return fail('Der Name fehlt.', 'The name is missing.');
    if (hasControl(s)) return fail('Keine Steuerzeichen im Namen.', 'No control characters in the name.');
    if (/[\[\]\\:,?*]/.test(s)) return fail('Nicht erlaubt sind [ ] \\ : , ? *', 'Not allowed: [ ] \\ : , ? *');
    if (utf8Length(s) > NAME_MAX_BYTES) return fail('Zu lang: höchstens 31 Byte. Umlaute zählen 2 Byte.', 'Too long: at most 31 bytes. Umlauts count 2 bytes.');
    return good(s);
  }
  var HOP_TYPES = ['req', 'response', 'txt', 'ack', 'advert', 'grptxt', 'grpdata', 'anonreq', 'path', 'trace', 'multipart', 'control', null, null, 'fuota', 'raw'];   // RoutingPolicy.h:106-110
  function floodMaxType(raw) {   // "<typ> <hops|off>", RoutingPolicy.h:121-173, CommonCLI.cpp:689-706
    var t = trim(raw), m = /^(\S+) (\S+)$/.exec(t);
    if (!m) return fail('Form: <Typ> <Hops 0-64 oder off>, zum Beispiel grpdata 4.', 'Form: <type> <hops 0-64 or off>, for example grpdata 4.');
    var word = m[1], hopsText = m[2], type = -1;
    if (/^[0-9]+$/.test(word)) { type = Number(word); if (type >= 16) type = -1; }
    else type = HOP_TYPES.indexOf(word);
    if (type < 0 || HOP_TYPES[type] === null && !/^[0-9]+$/.test(word)) return fail('Unbekannter Pakettyp.', 'Unknown packet type.');
    if (hopsText !== 'off' && !(/^[0-9]+$/.test(hopsText) && hopsText.length < 4 && Number(hopsText) <= 64)) return fail('Hops 0 bis 64 oder off.', 'Hops 0 to 64 or off.');
    if (type === 14 && hopsText !== 'off') return fail('FUOTA-Pakete lassen sich nicht begrenzen (FuotaDefaults.h:89).', 'FUOTA packets cannot be limited (FuotaDefaults.h:89).');
    return good(word + ' ' + hopsText);
  }
  function radio(raw) {   // set radio f,bw,sf,cr (CommonRadioPrefs.cpp:43-60); strenger als die Firmware (strtof/atoi)
    var p = raw && typeof raw === 'object' ? raw : null;
    if (!p) { var a = trim(raw).split(','); p = { freq: a[0], bw: a[1], sf: a[2], cr: a[3] }; if (a.length !== 4) return fail('Vier Werte: Frequenz,Bandbreite,SF,CR.', 'Four values: frequency,bandwidth,SF,CR.'); }
    var f = decimalIn(150, 2500, '', '')(p.freq), b = decimalIn(7, 500, '', '')(p.bw);
    var sf = intIn(5, 12, '', '')(p.sf), cr = intIn(5, 8, '', '')(p.cr);
    if (!f.ok || trim(p.freq) === '' || parseDecimal(trim(p.freq), 150, 2500) === null) return fail('Frequenz 150 bis 2500 MHz, Punkt als Trenner.', 'Frequency 150 to 2500 MHz, point as separator.');
    if (parseDecimal(trim(p.bw), 7, 500) === null || !b.ok) return fail('Bandbreite 7 bis 500 kHz, Punkt als Trenner.', 'Bandwidth 7 to 500 kHz, point as separator.');
    if (!sf.ok) return fail('Spreizfaktor (SF) 5 bis 12.', 'Spreading factor (SF) 5 to 12.');
    if (!cr.ok) return fail('Codierrate (CR) 5 bis 8.', 'Coding rate (CR) 5 to 8.');
    return good(f.value + ',' + b.value + ',' + sf.value + ',' + cr.value);
  }
  function channelName(s) {   // ChannelFilter.h:222-228 addEntry
    if (typeof s !== 'string' || s.length < 2 || s[0] !== '#') return 'Der Name beginnt mit # und hat 1 bis 30 weitere Zeichen.';
    if (s.length > 31) return 'Höchstens 31 Zeichen.';
    for (var i = 1; i < s.length; i++) { var c = s.charCodeAt(i); if (c <= 0x20 || c === 0x7f || c > 0x7e) return 'Keine Leerzeichen, Steuer- oder Nicht-ASCII-Zeichen.'; }
    return null;
  }
  function channelAdd(raw) {   // filter channel add #name [hops N]; ChannelFilter.h:350-383
    var t = trim(raw), m = /^(\S+)(?: hops ([0-9]+))?$/.exec(t);
    if (!m) return fail('Form: #name oder #name hops N (N 1 bis 64).', 'Form: #name or #name hops N (N 1 to 64).');
    var e = channelName(m[1]);
    if (e) return fail(e, 'Name: starts with #, 1 to 30 more characters, no blanks, ASCII.');
    if (m[2] !== undefined && (m[2].length > 7 || Number(m[2]) < 1 || Number(m[2]) > 64)) return fail('Hops 1 bis 64 (ohne hops: verwerfen).', 'Hops 1 to 64 (without hops: drop).');
    return good(m[1] + (m[2] !== undefined ? ' hops ' + Number(m[2]) : ''));
  }
  function channelDel(raw) { var t = trim(raw), e = channelName(t); return e ? fail(e, 'Name: starts with #, 1 to 30 more characters.') : good(t); }
  function hexIn(min, even) {   // HopFilter.h:244-257 hexWord (1..64 Hex), :296-299 add braucht 6..64, gerade
    return function (raw) {
      var t = trim(raw);
      if (!/^[0-9a-fA-F]+$/.test(t) || t.length > 64) return fail('Hex-Ziffern, höchstens 64.', 'Hex digits, at most 64.');
      if (t.length < min || (even && t.length % 2)) return fail('Mindestens 6 Hex-Ziffern, gerade Anzahl.', 'At least 6 hex digits, an even number.');
      return good(t.toLowerCase());
    };
  }
  function page(raw) { var t = trim(raw); return t === '' ? good('') : intIn(1, 255, 'Seite 1 oder höher.', 'Page 1 or higher.')(t); }
  function oneOf(list, de, en) { return function (raw) { var t = trim(raw); return list.indexOf(t) >= 0 ? good(t) : fail(de, en); }; }
  function none(raw) { return trim(raw) === '' ? good('') : fail('Dieser Befehl hat keinen Wert.', 'This command takes no value.'); }

  // ---- Befehlstabelle ----------------------------------------------------------------------------------------------
  // key: Schluessel; set/get: Befehlsanfang (Wert wird mit Blank angehaengt); validate: Pruefung; range: Grenze als Text;
  // src: Quelle; de/en: Bedeutung; danger: Hinweis (oder ''); reply: erwartete Antwort bei Erfolg (set).
  var OKRE = /^OK/;
  var COMMANDS = [
    { key: 'name', set: 'set name', get: 'get name', validate: nodeName, range: '1..31 Byte (UTF-8), nicht [ ] \\ : , ? *', src: 'CommonCLI.cpp:27-33, :624-631; CommonCLI.h:30',
      de: 'Name des Repeaters im Netz, frei wählbar bis 31 Byte.', en: 'Name of the repeater in the network, free to choose up to 31 bytes.', danger: '', reply: OKRE },
    { key: 'lat', set: 'set lat', get: 'get lat', validate: decimalIn(-90, 90, 'Breite -90 bis 90 Grad, Punkt als Trenner.', 'Latitude -90 to 90 degrees, point as separator.'), range: '-90..90, [+-]Ziffern[.Ziffern]', src: 'CommonCLI.cpp:645-657, FuotaDefaults.h:70-75, FuotaStrict.h:62-76',
      de: 'Breitengrad des Standorts, der im Advert steht.', en: 'Latitude of the site that goes into the advert.', danger: '', reply: OKRE },
    { key: 'lon', set: 'set lon', get: 'get lon', validate: decimalIn(-180, 180, 'Länge -180 bis 180 Grad, Punkt als Trenner.', 'Longitude -180 to 180 degrees, point as separator.'), range: '-180..180', src: 'CommonCLI.cpp:658-670, FuotaDefaults.h:73-75',
      de: 'Längengrad des Standorts, der im Advert steht.', en: 'Longitude of the site that goes into the advert.', danger: '', reply: OKRE },
    { key: 'radio', set: 'set radio', get: 'get radio', validate: radio, range: 'Frequenz 150..2500 MHz, Bandbreite 7..500 kHz, SF 5..12, CR 5..8', src: 'CommonRadioPrefs.cpp:36-60',
      de: 'Funkparameter Frequenz, Bandbreite, Spreizfaktor, Codierrate; gilt erst nach einem Neustart des Geräts.', en: 'Radio settings frequency, bandwidth, spreading factor, coding rate; they apply after the device restarts.', danger: 'Falsche Funkwerte trennen den Repeater vom Netz.', reply: OKRE },
    { key: 'tx', set: 'set tx', get: 'get tx', validate: intIn(-9, 30, 'Sendeleistung -9 bis 30 dBm.', 'Transmit power -9 to 30 dBm.'), range: '-9..30 dBm (Firmware; die Boardgrenze sitzt im Funktreiber, FuotaDefaults.h:60-64)', src: 'CommonRadioPrefs.cpp:182-193, FuotaDefaults.h:60-64',
      de: 'Sendeleistung des Funkchips in dBm.', en: 'Transmit power of the radio chip in dBm.', danger: 'Mehr als die Antenne und das Board vertragen kann das Funkmodul beschädigen; Boardgrenzen sind NICHT VERIFIZIERT (nur Heltec T096: 22, FuotaBoards.cpp:117).', reply: OKRE },
    { key: 'advert.interval', set: 'set advert.interval', get: 'get advert.interval', validate: advertMinutes, range: '0 (aus) oder 60..510 Minuten', src: 'CommonCLI.cpp:590-600, FuotaDefaults.h:21-22, :107-110',
      de: 'Abstand der Zero-Hop-Adverts in Minuten (gespeichert in Schritten von 2).', en: 'Interval of the zero-hop adverts in minutes (stored in steps of 2).', danger: 'Siehe Falle in savePrefs: immer am Ende der Sequenz setzen und zurückprüfen.', reply: OKRE },
    { key: 'flood.advert.interval', set: 'set flood.advert.interval', get: 'get flood.advert.interval', validate: floodAdvertHours, range: '0 (aus) oder 24..255 Stunden', src: 'CommonCLI.cpp:573-589, FuotaDefaults.h:30-37, :99-103',
      de: 'Abstand der Flood-Adverts in Stunden.', en: 'Interval of the flood adverts in hours.', danger: 'Flood-Adverts belasten alle Repeater im Netz.', reply: OKRE },
    { key: 'repeat', set: 'set repeat', get: 'get repeat', validate: onOff, range: 'on | off', src: 'CommonCLI.cpp:632-644',
      de: 'Ob der Repeater fremde Pakete weiterleitet.', en: 'Whether the repeater forwards other nodes\' packets.', danger: 'off macht aus dem Repeater einen stillen Knoten.', reply: /^OK - repeat is now/ },
    { key: 'flood.max', set: 'set flood.max', get: 'get flood.max', validate: intIn(0, 64, 'Hops 0 bis 64.', 'Hops 0 to 64.'), range: '0..64', src: 'CommonCLI.cpp:725-740, FuotaStrict.h:112',
      de: 'Höchste Hop-Zahl, bei der ein Flood-Paket noch weitergeleitet wird.', en: 'Highest hop count at which a flood packet is still forwarded.', danger: '', reply: OKRE },
    { key: 'flood.max.type', set: 'set flood.max.type', get: 'get flood.max.type', validate: floodMaxType, range: '<Typ|0..15> <0..64|off>; fuota nur mit off', src: 'CommonCLI.cpp:689-706, RoutingPolicy.h:97-173, FuotaDefaults.h:80-96',
      de: 'Eigene Hop-Grenze für einen Pakettyp (zum Beispiel grpdata); off entfernt die Ausnahme.', en: 'Own hop limit for one packet type (for example grpdata); off removes the exception.', danger: '', reply: OKRE },
    { key: 'flood.max.advert', set: 'set flood.max.advert', get: 'get flood.max.advert', validate: intIn(0, 64, 'Hops 0 bis 64.', 'Hops 0 to 64.'), range: '0..64', src: 'CommonCLI.cpp:707-724',
      de: 'Hop-Grenze für weitergeleitete Adverts.', en: 'Hop limit for forwarded adverts.', danger: '', reply: OKRE },
    { key: 'flood.max.unscoped', set: 'set flood.max.unscoped', get: 'get flood.max.unscoped', validate: intIn(0, 64, 'Hops 0 bis 64.', 'Hops 0 to 64.'), range: '0..64', src: 'CommonCLI.cpp:671-688',
      de: 'Hop-Grenze für Flood-Pakete ohne Region.', en: 'Hop limit for flood packets without a region.', danger: '', reply: OKRE },
    { key: 'filter', set: 'set filter', get: 'get filter', validate: onOff, range: 'on | off', src: 'ChannelFilter.h:201-207, :468-478, :481-487',
      de: 'Schaltet den Kanalfilter und den Hop-Filter ein oder aus; on bei beschädigter Datei stellt die Werksliste wieder her.', en: 'Switches the channel filter and the hop filter on or off; on with a damaged file restores the factory list.', danger: '', reply: /^OK filter/ },
    { key: 'filter.channel.add', set: 'filter channel add', validate: channelAdd, range: '#Name (2..31 Zeichen) [hops 1..64], höchstens 8 Einträge', src: 'ChannelFilter.h:222-248, :350-383',
      de: 'Fügt einen Kanal zur Filterliste hinzu; ohne hops wird er verworfen, mit hops N nur bis N Hops weitergeleitet.', en: 'Adds a channel to the filter list; without hops it is dropped, with hops N it is forwarded for up to N hops.', danger: '', reply: /^OK #/ },
    { key: 'filter.channel.del', set: 'filter channel del', validate: channelDel, range: '#Name aus der Liste', src: 'ChannelFilter.h:385-404',
      de: 'Nimmt einen Kanal aus der Filterliste.', en: 'Removes a channel from the filter list.', danger: '', reply: /^OK deleted/ },
    { key: 'filter.channel.list', set: 'filter channel list', validate: page, range: '[Seite]', src: 'ChannelFilter.h:437-460', read: true,
      de: 'Zeigt die Filterliste.', en: 'Shows the filter list.', danger: '', reply: /./ },
    { key: 'filter.hop.add', set: 'filter hop add', validate: hexIn(6, true), range: '6..64 Hex-Ziffern, gerade Anzahl (die ersten 3 Bytes zählen), höchstens 8', src: 'HopFilter.h:244-257, :290-318',
      de: 'Sperrt den Weg über einen Nachbar-Repeater (Anfang seines Schlüssels).', en: 'Blocks the path through a neighbour repeater (start of its key).', danger: 'Der eigene Repeater wird abgelehnt.', reply: /^OK added/ },
    { key: 'filter.hop.del', set: 'filter hop del', validate: hexIn(1, false), range: '1..64 Hex-Ziffern', src: 'HopFilter.h:340-367',
      de: 'Nimmt einen Nachbarn aus der Hop-Liste.', en: 'Removes a neighbour from the hop list.', danger: '', reply: /^OK deleted/ },
    { key: 'filter.hop.list', set: 'filter hop list', validate: page, range: '[Seite]', src: 'HopFilter.h:397-430', read: true,
      de: 'Zeigt die Hop-Liste.', en: 'Shows the hop list.', danger: '', reply: /./ },
    { key: 'fuota.auto', set: 'fuota auto', get: 'fuota auto', validate: oneOf(['now', 'on', 'delay', 'off'], 'now, on, delay oder off.', 'now, on, delay or off.'), range: 'now | on (= now) | delay | off', src: 'FuotaNRF52.cpp:6238-6275, fuota_cli_gate.c:49',
      de: 'Ob und wann das Gerät ein fertig geladenes Update selbst einspielt.', en: 'Whether and when the device installs a fully loaded update by itself.', danger: 'now startet ein bereites Update nach wenigen Sekunden; das Gerät ist dann kurz offline.', reply: /^auto / },
    { key: 'fuota.relay', set: 'fuota relay', get: 'fuota relay', validate: onOff, range: 'on | off', src: 'FuotaNRF52.cpp:6335-6341',
      de: 'Ob der Repeater Updates anbietet und weiterreicht.', en: 'Whether the repeater offers and passes on updates.', danger: 'off: der Repeater hilft Updates nicht weiter.', reply: /^relay / }
  ];
  // nur Lesen (get/fuota-Abfragen ohne Wert)
  var READS = [
    { key: 'ver', line: 'ver', src: 'CommonCLI.cpp:342', de: 'Firmware-Version und Build.', en: 'Firmware version and build.' },
    { key: 'board', line: 'board', src: 'CommonCLI.cpp:344', de: 'Boardname.', en: 'Board name.' },
    { key: 'fuota.status', line: 'fuota status', src: 'FuotaNRF52.cpp:6930', de: 'Update-Status.', en: 'Update status.' },
    { key: 'fuota.info', line: 'fuota info', src: 'FuotaNRF52.cpp:6931', de: 'Update-Einzelheiten.', en: 'Update details.' },
    { key: 'fuota.board', line: 'fuota board', src: 'FuotaNRF52.cpp:6934', de: 'Erkanntes Board.', en: 'Detected board.' }
  ];
  var EXCLUDED = [
    ['prv.key', 'Identität des Knotens'], ['password', 'Aussperren, Zugangsdaten'], ['guest.password', 'Zugangsdaten'],
    ['erase', 'löscht Dateisystem'], ['poweroff', 'schaltet ab'], ['shutdown', 'schaltet ab'], ['start ota', 'BLE-DFU, offline'],
    ['reboot', 'trennt USB mitten in der Sequenz'], ['clkreboot', 'wie reboot'],
    ['fuota apply|begin|mbegin|pbegin|w|mw|pw|end|mend|pend|papply|offer|flood|retract|cert|forget|confirm|clear|cmdtime|hash|slot|uf2', 'Update-Ablauf'],
    ['fuota radio|stats|air|via|acct', 'reine Diagnose, Antwortformat NICHT VERIFIZIERT, nicht angeboten']
  ];
  // alle fuota-Unterbefehle der Firmware (FuotaNRF52.cpp:6921-7157); release: im Release-Build vorhanden, offered: im Werkzeug
  var FUOTA_SUB = [
    ['status', 1, 1], ['info', 1, 1], ['auto', 1, 1], ['relay', 1, 1], ['board', 1, 1], ['begin', 1, 0], ['mbegin', 1, 0], ['pbegin', 1, 0],
    ['w', 1, 0], ['mw', 1, 0], ['pw', 1, 0], ['end', 1, 0], ['mend', 1, 0], ['pend', 1, 0], ['papply', 1, 0], ['offer', 1, 0], ['radio', 1, 0],
    ['stats', 1, 0], ['air', 1, 0], ['via', 1, 0], ['flood', 1, 0], ['retract', 1, 0], ['cert', 1, 0], ['forget', 1, 0], ['apply', 1, 0],
    ['confirm', 1, 0], ['clear', 1, 0], ['cmdtime', 1, 0], ['hash', 1, 0], ['slot', 1, 0], ['acct', 1, 0], ['uf2', 1, 0],
    ['badoffer', 0, 0], ['remote', 0, 0], ['tamper', 0, 0], ['hear', 0, 0], ['deaf', 0, 0], ['fake', 0, 0], ['tflood', 0, 0], ['probe', 0, 0],
    ['duty', 0, 0], ['peak', 0, 0], ['log', 0, 0], ['reqver', 0, 0], ['life', 0, 0], ['unban', 0, 0], ['stat', 0, 0], ['hang', 0, 0], ['hangboot', 0, 0]
  ].map(function (a) { return { sub: a[0], release: !!a[1], offered: !!a[2] }; });
  // Werksliste des Kanalfilters (ChannelFilter.h:35-39); hops 0 = verwerfen
  var FACTORY_CHANNELS = [['#wardriving', 0], ['#bots', 3], ['#bot', 3], ['#wetter', 3], ['#test', 3], ['#ping', 3]];

  var byKey = {};
  COMMANDS.forEach(function (c) { byKey[c.key] = c; });

  function validate(key, value) {
    var c = byKey[key];
    if (!c) return fail('Unbekannter Schlüssel: ' + key, 'Unknown key: ' + key);
    var r = c.validate(value);
    if (r.ok && !c.validate.length === 0) return r;
    return r;
  }
  function buildLine(key, value) {   // Wert pruefen und die fertige Zeile bauen (ohne Zeilenende)
    var c = byKey[key], r = validate(key, value);
    if (!r.ok) return r;
    var line = c.set + (r.value !== '' ? ' ' + r.value : '');
    if (line.length > MAX_LINE) return fail('Die Zeile ist länger als 158 Zeichen.', 'The line is longer than 158 characters.');
    return { ok: true, value: r.value, line: line };
  }
  function getLine(key) {
    var c = byKey[key];
    if (c && c.get) return c.get;
    for (var i = 0; i < READS.length; i++) if (READS[i].key === key) return READS[i].line;
    return null;
  }

  // ---- Antworten -------------------------------------------------------------------------------------------------
  var ERRRE = /^(Err|ERR|Error|ERROR)\b|^unknown config|^Unknown command|^\?\?:/;
  function parseReply(lines) {   // lines: Zeilen seit dem Senden; liefert {found, text, noise}
    var text = null, noise = [];
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (l.indexOf(REPLY_PREFIX) === 0) { text = text === null ? l.slice(REPLY_PREFIX.length) : text + '\n' + l.slice(REPLY_PREFIX.length); }
      else if (text !== null) text += '\n' + l;          // Folgezeile einer mehrzeiligen Antwort
      else noise.push(l);                                 // Echo des Befehls oder Log-Zeile des Geraets
    }
    return { found: text !== null, text: text, noise: noise };
  }
  function getValue(text) { return text !== null && text.indexOf('> ') === 0 ? text.slice(2) : null; }

  function now() { return Date.now(); }

  // Zeilenpuffer fuer einen Transport (Browser-Adapter und Tests): push(text) legt Bytes ab, readLines(ms) wartet auf das
  // erste Byte und dann auf eine Sendepause von quietMs. Es gibt nur einen Wartenden; jeder Timer wird beim Wecken
  // abgebrochen, sonst weckt ein alter Timer ein spaeteres Warten zu frueh (Fehler "timeout" nach set name, 30.11.).
  function createLineBuffer(opts) {
    opts = opts || {};
    var quietMs = opts.quietMs === undefined ? 100 : opts.quietMs;
    var setT = opts.setTimeout || setTimeout, clearT = opts.clearTimeout || clearTimeout;
    var text = '', waiter = null;
    function release(w) { if (waiter !== w) return; waiter = null; clearT(w.timer); w.done(); }
    function wake() { if (waiter) release(waiter); }
    function wait(ms) {
      return new Promise(function (done) {
        var w = { done: done, timer: null };
        waiter = w;
        w.timer = setT(function () { release(w); }, ms);
      });
    }
    return {
      push: function (t) { text += t; wake(); },
      readLines: async function (ms) {
        if (!text) { if (ms <= 0) return []; await wait(ms); if (!text) return []; }
        for (;;) { var before = text.length; await wait(quietMs); if (text.length === before) break; }
        var lines = text.split(/\r\n|\r|\n/).filter(function (l) { return l !== ''; }); text = '';
        return lines;
      }
    };
  }
  // Sitzung auf einem Transport: genau ein Befehl nach dem anderen, Antwort mit Zeitgrenze
  function createSession(transport, opts) {
    opts = opts || {};
    var timeoutMs = opts.timeoutMs || 2000, idleMs = opts.idleMs || 150;
    var chain = Promise.resolve();
    function exchange(line) {
      if (line.length > MAX_LINE) return Promise.resolve({ kind: 'invalid', line: line, text: null, error: msg('Zeile zu lang.', 'Line too long.') });
      if (/[\r\n]/.test(line)) return Promise.resolve({ kind: 'invalid', line: line, text: null, error: msg('Kein Zeilenende in der Zeile.', 'No line end inside the line.') });
      var run = function () {
        return transport.readLines(0).catch(function () { return []; }).then(function () { return transport.writeLine(line); }).then(function () {
          var all = [], deadline = now() + timeoutMs, got = false;
          function step() {
            var left = got ? idleMs : deadline - now();
            if (left <= 0) return Promise.resolve();
            return transport.readLines(left).then(function (ls) {
              if (!ls.length) return;
              all = all.concat(ls);
              if (parseReply(all).found) got = true;
              return step();
            });
          }
          return step().then(function () {
            var p = parseReply(all);
            if (!p.found) return { kind: 'timeout', line: line, text: null, noise: p.noise };
            return { kind: ERRRE.test(p.text) ? 'error' : 'reply', line: line, text: p.text, noise: p.noise };
          });
        });
      };
      var next = chain.then(run);
      chain = next.catch(function () {});
      return next;
    }
    function send(key, value, extraExpect) {   // pruefen, senden, Antwort einordnen
      var b = buildLine(key, value);
      if (!b.ok) return Promise.resolve({ kind: 'invalid', key: key, text: null, error: b.error });
      return exchange(b.line).then(function (r) {
        r.key = key;
        if (r.kind === 'reply' && byKey[key] && !byKey[key].reply.test(r.text)) r.kind = 'unexpected';
        return r;
      });
    }
    function get(key) {
      var l = getLine(key);
      if (!l) return Promise.resolve({ kind: 'invalid', key: key, text: null, error: msg('Kein Lesebefehl.', 'No read command.') });
      return exchange(l).then(function (r) { r.key = key; r.value = getValue(r.text); return r; });
    }
    function probe() { return exchange('ver'); }
    return { exchange: exchange, send: send, get: get, probe: probe };
  }

  // ---- Konfig-Sequenz ------------------------------------------------------------------------------------------------
  // settings: { name: 'text', lat, lon, radio: {freq,bw,sf,cr}, tx, repeat, 'flood.max', 'flood.max.advert',
  //   'flood.max.unscoped', floodMaxType: ['grpdata 4', ...], 'flood.advert.interval', filter: 'on'|'off',
  //   channels: [{name, hops}] (hops 0 oder fehlt = verwerfen), channelsReplace: true (Werksliste erst loeschen),
  //   hops: ['hex', ...], 'fuota.auto', 'fuota.relay', 'advert.interval' }
  // Reihenfolge: alle speichernden Befehle zuerst, advert.interval ZULETZT (Falle in savePrefs), dann get-Pruefung.
  function planConfig(s) {
    var errors = [], steps = [];
    function add(key, value, label) {
      var b = buildLine(key, value);
      if (!b.ok) errors.push({ key: key, error: b.error }); else steps.push({ key: key, line: b.line, value: b.value, label: label || key });
    }
    var has = function (k) { return s[k] !== undefined && s[k] !== null && s[k] !== ''; };
    if (has('name')) add('name', s.name);
    ['lat', 'lon'].forEach(function (k) { if (has(k)) add(k, s[k]); });
    if (s.radio) add('radio', s.radio);
    ['tx', 'repeat', 'flood.max', 'flood.max.advert', 'flood.max.unscoped', 'flood.advert.interval'].forEach(function (k) { if (has(k)) add(k, s[k]); });
    (s.floodMaxType || []).forEach(function (v) { add('flood.max.type', v); });
    if (has('filter')) add('filter', s.filter);
    if (s.channelsReplace) FACTORY_CHANNELS.forEach(function (c) { add('filter.channel.del', c[0]); });
    (s.channelsDel || []).forEach(function (n) { add('filter.channel.del', n); });   // Loeschen vor Anlegen: so passt die Liste (8 Eintraege)
    (s.channels || []).forEach(function (c) { add('filter.channel.add', c.name + (c.hops ? ' hops ' + c.hops : '')); });
    (s.hopsDel || []).forEach(function (h) { add('filter.hop.del', h); });
    (s.hops || []).forEach(function (h) { add('filter.hop.add', h); });
    ['fuota.auto', 'fuota.relay'].forEach(function (k) { if (has(k)) add(k, s[k]); });
    if (has('advert.interval')) add('advert.interval', s['advert.interval'], 'advert.interval (zuletzt)');
    return { errors: errors, steps: steps, verify: has('advert.interval') ? { key: 'advert.interval', expect: String(Math.floor(Number(s['advert.interval']) / 2) * 2) } : null };
  }
  // Fuehrt den Plan aus; bricht beim ersten Fehler ab (nichts mehr senden). onStep(step, result) fuer die Anzeige.
  function applyConfig(session, settings, onStep) {
    var plan = planConfig(settings);
    if (plan.errors.length) return Promise.resolve({ ok: false, stage: 'validate', errors: plan.errors, results: [] });
    var results = [];
    var seq = session.probe().then(function (p) {
      if (p.kind === 'timeout') return { ok: false, stage: 'probe', results: results, error: msg('Keine Antwort vom Gerät.', 'No answer from the device.') };
      var i = 0;
      function next() {
        if (i >= plan.steps.length) return verify();
        var st = plan.steps[i++];
        return session.send(st.key, st.value).then(function (r) {
          results.push(r); if (onStep) onStep(st, r);
          if (r.kind !== 'reply') return { ok: false, stage: 'send', step: st, result: r, results: results };
          return next();
        });
      }
      function verify() {
        if (!plan.verify) return { ok: true, stage: 'done', results: results };
        return session.get(plan.verify.key).then(function (g) {
          results.push(g); if (onStep) onStep({ key: 'verify', line: getLine(plan.verify.key) }, g);
          var ok = g.value === plan.verify.expect;
          return { ok: ok, stage: ok ? 'done' : 'verify', results: results, expected: plan.verify.expect, got: g.value };
        });
      }
      return next();
    });
    return seq;
  }
  // ---- Filterlisten (Kanalfilter, Hop-Filter): lesen, vergleichen, Aenderung als del/add planen ----------------------------
  // Antwortform (nur im Code gelesen, am Geraet noch nicht gesehen: siehe Bericht):
  //   Kanal: "<Seite>/<Seiten>\n<n> #name <hash> drop|hops<N> <Treffer>/<verworfen>" (ChannelFilter.h:412-460), leer "filter list empty",
  //          beschaedigt "filter off, file damaged (<grund>)"
  //   Hop:   "<Seite>/<Seiten> on|off\n<n> <6 Hex> 1B:<a> 2B:<b> 3B:<c>" (HopFilter.h:370-430), leer "hop list empty",
  //          beschaedigt "hop filter off, file damaged (<grund>)"
  var LIST_KINDS = {
    channel: { list: 'filter channel list', head: /^(\d+)\/(\d+)$/, line: /^\d+ (#\S+) [0-9a-f]{2} (drop|hops([0-9]+)) ([0-9]+)\/([0-9]+)$/, empty: /^filter list empty$/, damaged: /^filter off, file damaged \(([^)]*)\)$/ },
    hop: { list: 'filter hop list', head: /^(\d+)\/(\d+) (on|off)$/, line: /^\d+ ([0-9a-f]{6}) 1B:([0-9]+) 2B:([0-9]+) 3B:([0-9]+)$/, empty: /^hop list empty$/, damaged: /^hop filter off, file damaged \(([^)]*)\)$/ }
  };
  // Eine Antwortseite lesen: {state: 'ok'|'empty'|'damaged'|'unknown', page, pages, switchOn (nur Hop), entries, reason}
  function parseFilterList(kind, text) {
    var k = LIST_KINDS[kind], t = trim(text), r;
    if (k.empty.test(t)) return { state: 'empty', page: 1, pages: 1, entries: [] };
    if ((r = k.damaged.exec(t))) return { state: 'damaged', entries: [], reason: r[1] };
    var lines = t.split('\n'), h = k.head.exec(lines[0]);
    if (!h) return { state: 'unknown', entries: [], raw: t };
    var out = { state: 'ok', page: Number(h[1]), pages: Number(h[2]), switchOn: h[3] === undefined ? undefined : h[3] === 'on', entries: [] };
    for (var i = 1; i < lines.length; i++) {
      var m = k.line.exec(lines[i]);
      if (!m) return { state: 'unknown', entries: [], raw: t };
      out.entries.push(kind === 'channel' ? { name: m[1], hops: m[3] === undefined ? 0 : Number(m[3]), hits: Number(m[4]), dropped: Number(m[5]) }
        : { prefix: m[1], dropped: [Number(m[2]), Number(m[3]), Number(m[4])] });
    }
    return out;
  }
  // Alle Seiten lesen und zusammenfuegen; bei einem Fehler oder einer Zeitueberschreitung {state:'error', kind, text}
  function readFilterList(session, kind) {
    var k = LIST_KINDS[kind], all = [], first = null;
    function page(n) {
      return session.exchange(n === 1 ? k.list : k.list + ' ' + n).then(function (r) {
        if (r.kind !== 'reply') return { state: 'error', kind: r.kind, text: r.text, entries: [] };
        var p = parseFilterList(kind, r.text);
        if (p.state !== 'ok') return p;
        if (first === null) first = p;
        all = all.concat(p.entries);
        return p.page < p.pages && n < 8 ? page(n + 1) : { state: 'ok', pages: p.pages, switchOn: first.switchOn, entries: all };
      });
    }
    return page(1);
  }
  function hopPrefix(raw) { var t = trim(raw).toLowerCase(); return /^[0-9a-f]{6,64}$/.test(t) && t.length % 2 === 0 ? t.slice(0, 6) : null; }   // Filter nutzt die ersten 3 Bytes
  // Unterschied Ist (Geraet) zu Soll (Tabelle): ein geaenderter Kanal wird geloescht und neu angelegt (kein Aendern-Befehl,
  // ChannelFilter.h:350-404); Loeschen kommt vor Anlegen
  function diffChannels(current, desired) {
    var cur = {}, want = {}, del = [], add = [];
    current.forEach(function (e) { cur[e.name] = e; });
    desired.forEach(function (e) { want[e.name] = e; });
    current.forEach(function (e) { if (!want[e.name] || want[e.name].hops !== e.hops) del.push(e.name); });
    desired.forEach(function (e) { if (!cur[e.name] || cur[e.name].hops !== e.hops) add.push({ name: e.name, hops: e.hops }); });
    return { del: del, add: add };
  }
  function diffHops(current, desired) {   // Praefixe (6 Hex)
    var del = current.filter(function (p) { return desired.indexOf(p) < 0; });
    var add = desired.filter(function (p) { return current.indexOf(p) < 0; });
    return { del: del, add: add };
  }
  // Nach dem Schreiben: stimmt die gelesene Liste mit dem Soll ueberein (Reihenfolge egal)? {ok, missing:[], extra:[], wrong:[]}
  function compareChannels(read, desired) {
    var got = {}, missing = [], extra = [], wrong = [];
    read.forEach(function (e) { got[e.name] = e; });
    desired.forEach(function (e) { if (!got[e.name]) missing.push(e.name); else if (got[e.name].hops !== e.hops) wrong.push({ name: e.name, got: got[e.name].hops, want: e.hops }); });
    var want = {}; desired.forEach(function (e) { want[e.name] = 1; });
    read.forEach(function (e) { if (!want[e.name]) extra.push(e.name); });
    return { ok: !missing.length && !extra.length && !wrong.length, missing: missing, extra: extra, wrong: wrong };
  }
  function compareHops(read, desired) {
    var missing = desired.filter(function (p) { return read.indexOf(p) < 0; }), extra = read.filter(function (p) { return desired.indexOf(p) < 0; });
    return { ok: !missing.length && !extra.length, missing: missing, extra: extra };
  }

  // Ist-Zustand: alle get-Befehle nacheinander
  function readState(session) {
    var keys = ['ver', 'board', 'name', 'lat', 'lon', 'radio', 'tx', 'repeat', 'advert.interval', 'flood.advert.interval', 'flood.max',
      'flood.max.type', 'flood.max.advert', 'flood.max.unscoped', 'filter', 'filter.channel.list', 'filter.hop.list', 'fuota.auto', 'fuota.relay'];
    var state = {};
    return keys.reduce(function (p, k) {
      return p.then(function () {
        var c = byKey[k];
        var q = c && c.read ? session.exchange(c.set) : session.get(k);
        return q.then(function (r) { state[k] = { kind: r.kind, text: r.text, value: r.value !== undefined ? r.value : getValue(r.text) }; });
      });
    }, Promise.resolve()).then(function () { return state; });
  }

  return {
    MAX_LINE: MAX_LINE, NAME_MAX_BYTES: NAME_MAX_BYTES, ADVERT_NAME_BYTES: ADVERT_NAME_BYTES, ADVERT_NAME_BYTES_WITH_LOCATION: ADVERT_NAME_BYTES_WITH_LOCATION, REPLY_PREFIX: REPLY_PREFIX,
    COMMANDS: COMMANDS, READS: READS, EXCLUDED: EXCLUDED, FUOTA_SUB: FUOTA_SUB, FACTORY_CHANNELS: FACTORY_CHANNELS, HOP_TYPES: HOP_TYPES,
    validate: validate, buildLine: buildLine, getLine: getLine, utf8Length: utf8Length, advertName: advertName, coordText: coordText,
    parseFilterList: parseFilterList, readFilterList: readFilterList, hopPrefix: hopPrefix, diffChannels: diffChannels, diffHops: diffHops, compareChannels: compareChannels, compareHops: compareHops,
    parseReply: parseReply, getValue: getValue, createSession: createSession, createLineBuffer: createLineBuffer, planConfig: planConfig, applyConfig: applyConfig, readState: readState,
    _parse: { int: parseInt_, decimal: parseDecimal, onOff: parseOnOff }
  };
});
