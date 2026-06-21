import { createRequire } from "node:module";

// These are CJS libraries; loading them via createRequire avoids ESM/CJS
// interop quirks (and pdf-parse's "run as main" debug wrapper).
const require = createRequire(import.meta.url);

type XlsxLib = {
  read: (data: Buffer, opts: { type: "buffer" }) => { SheetNames: string[]; Sheets: Record<string, unknown> };
  utils: { sheet_to_csv: (sheet: unknown) => string };
};
type PdfParse = (data: Buffer) => Promise<{ text: string }>;
type Mammoth = { extractRawText: (input: { buffer: Buffer }) => Promise<{ value: string }> };

type TesseractWorker = {
  recognize: (image: Buffer) => Promise<{ data: { text: string } }>;
  terminate: () => Promise<void>;
};
type TesseractLib = {
  createWorker: (
    langs: string,
    oem: number,
    options: Record<string, unknown>
  ) => Promise<TesseractWorker>;
};

// Bundled English traineddata (see Dockerfile + apps/api/tessdata). Overridable for
// local dev where the repo path differs from the container's /app.
const TESSDATA_PATH = (process.env.TESSDATA_PATH ?? "/app/tessdata").replace(/\/$/, "");

function extension(fileName: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(fileName.trim());
  return match ? match[1].toLowerCase() : "";
}

/**
 * OCR an image to text via tesseract.js (CPU, no GPU / no sidecar). Uses the
 * bundled eng data so it works offline. Reads text out of screenshots / scanned
 * job postings; it does not interpret non-text image content.
 */
async function ocrImage(bytes: Buffer): Promise<string> {
  if (bytes.length > 12 * 1024 * 1024) {
    throw new Error("Image too large for OCR (max ~12MB)");
  }
  const { createWorker } = require("tesseract.js") as TesseractLib;
  const worker = await createWorker("eng", 1, {
    langPath: TESSDATA_PATH,
    cachePath: "/tmp",
    gzip: false,
    cacheMethod: "none"
  });
  try {
    const { data } = await worker.recognize(bytes);
    return (data.text ?? "").trim();
  } finally {
    await worker.terminate();
  }
}

/**
 * Extract plain text from an uploaded file's bytes so URLs and company names can
 * be scanned/extracted. Supports csv/txt/md/json, xlsx/xls, pdf, docx, and images
 * (png/jpg/webp/… via OCR); anything else falls back to a best-effort UTF-8 decode.
 */
export async function extractText(fileName: string, bytes: Buffer): Promise<string> {
  const ext = extension(fileName);

  switch (ext) {
    case "json": {
      const raw = bytes.toString("utf8");
      try {
        return JSON.stringify(JSON.parse(raw));
      } catch {
        return raw;
      }
    }
    case "xlsx":
    case "xls": {
      const XLSX = require("xlsx") as XlsxLib;
      const workbook = XLSX.read(bytes, { type: "buffer" });
      return workbook.SheetNames.map((name) =>
        XLSX.utils.sheet_to_csv(workbook.Sheets[name])
      ).join("\n");
    }
    case "pdf": {
      // Require the lib entry directly to bypass pdf-parse's index.js debug
      // wrapper (which reads a test fixture when it thinks it's run as main).
      const pdfParse = require("pdf-parse/lib/pdf-parse.js") as PdfParse;
      const parsed = await pdfParse(bytes);
      return parsed.text ?? "";
    }
    case "docx": {
      const mammoth = require("mammoth") as Mammoth;
      const result = await mammoth.extractRawText({ buffer: bytes });
      return result.value ?? "";
    }
    case "png":
    case "jpg":
    case "jpeg":
    case "webp":
    case "bmp":
    case "gif":
    case "tif":
    case "tiff":
      return ocrImage(bytes);
    default:
      // csv, txt, md, and unknown types: treat as UTF-8 text.
      return bytes.toString("utf8");
  }
}
