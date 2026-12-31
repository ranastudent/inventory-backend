// Code 128 barcode encoder (subsets B and C) drawn as vector bars, so labels print sharp at any size.
const PATTERNS = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
  "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
  "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
  "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
  "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
  "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
  "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
  "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
  "114131", "311141", "411131", "211412", "211214", "211232", "2331112"
];
export const CODE128_PATTERNS = PATTERNS;
const START_B = 104;
const START_C = 105;
const STOP = 106;

export function canEncode(text: string) {
  return text.length > 0 && text.length <= 48 && /^[\x20-\x7E]+$/.test(text);
}

/** Symbol values including start, checksum and stop */
export function code128Values(text: string): number[] {
  if (!canEncode(text)) throw new Error("Barcode text must be 1-48 printable ASCII characters");
  const numeric = /^\d+$/.test(text) && text.length % 2 === 0 && text.length >= 4;
  const values = numeric ? [START_C] : [START_B];
  if (numeric) for (let i = 0; i < text.length; i += 2) values.push(Number(text.slice(i, i + 2)));
  else for (const ch of text) values.push(ch.charCodeAt(0) - 32);
  let sum = values[0];
  for (let i = 1; i < values.length; i++) sum += values[i] * i;
  values.push(sum % 103, STOP);
  return values;
}

/** Alternating bar/space module widths, starting with a bar */
export function code128Modules(text: string): number[] {
  return code128Values(text).flatMap((v) => PATTERNS[v].split("").map(Number));
}

/** Draws the barcode with its quiet zone inside the box (x, y, width, height). */
export function drawCode128(doc: PDFKit.PDFDocument, text: string, x: number, y: number, width: number, height: number) {
  const modules = code128Modules(text);
  const total = modules.reduce((a, b) => a + b, 0) + 20; // 10-module quiet zone each side
  const m = width / total;
  let cx = x + 10 * m;
  doc.save().fillColor("#000");
  modules.forEach((w, i) => {
    if (i % 2 === 0) doc.rect(cx, y, w * m, height).fill();
    cx += w * m;
  });
  doc.restore();
  return m;
}
