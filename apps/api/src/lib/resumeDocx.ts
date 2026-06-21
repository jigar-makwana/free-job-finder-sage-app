import { createHash } from "node:crypto";
import JSZip from "jszip";

export const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

type DocxOptions = {
  title: string;
  body: string;
  baseFileName?: string;
  baseFileBase64?: string | null;
  variantSeed?: string;
};

const FONTS = ["Calibri", "Aptos", "Georgia", "Cambria", "Arial"];
const ACCENTS = ["1f4e79", "2563eb", "047857", "7c3aed", "b45309", "be123c", "0f766e", "4338ca", "374151", "7f1d1d"];

function extension(fileName?: string): string {
  const match = /\.([a-z0-9]+)$/i.exec((fileName || "").trim());
  return match ? match[1].toLowerCase() : "";
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function templateVariant(seed = "") {
  const hash = createHash("sha256").update(seed || String(Date.now())).digest();
  const index = hash[0] % 50;
  return {
    index,
    font: FONTS[index % FONTS.length],
    accent: ACCENTS[Math.floor(index / FONTS.length) % ACCENTS.length],
    margin: 720 + (index % 5) * 72
  };
}

function isHeading(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (trimmed.length > 72) return false;
  if (/^[A-Z][A-Z0-9\s/&().+-]+$/.test(trimmed)) return true;
  return /^(summary|experience|skills|projects|education|certifications|cover letter|highlights)\b:?$/i.test(trimmed);
}

function paragraph(text: string, pPr = "", rPr = "", style?: string): string {
  const stylePr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : pPr;
  return `<w:p>${stylePr}<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

function bodyParagraphs(body: string, pPr = "", rPr = ""): string {
  return body
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return "<w:p/>";
      if (isHeading(trimmed)) return paragraph(trimmed, pPr, rPr, "Heading1");
      return paragraph(line, pPr, rPr);
    })
    .join("");
}

function defaultStyles(font: string, accent: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}"/><w:sz w:val="22"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:spacing w:after="220"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="${accent}"/><w:sz w:val="34"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:spacing w:before="180" w:after="80"/></w:pPr>
    <w:rPr><w:b/><w:caps/><w:color w:val="${accent}"/><w:sz w:val="23"/></w:rPr>
  </w:style>
</w:styles>`;
}

function defaultDocument(title: string, body: string, seed?: string): { zip: JSZip; variant: number } {
  const variant = templateVariant(seed);
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`
  );
  zip.folder("_rels")?.file(
    ".rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.folder("word")?.folder("_rels")?.file(
    "document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`
  );
  zip.folder("word")?.file("styles.xml", defaultStyles(variant.font, variant.accent));
  zip.folder("word")?.file(
    "document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${paragraph(title, "", "", "Title")}
    ${bodyParagraphs(body)}
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="${variant.margin}" w:right="${variant.margin}" w:bottom="${variant.margin}" w:left="${variant.margin}" w:header="360" w:footer="360" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`
  );
  return { zip, variant: variant.index };
}

function firstMatch(value: string, pattern: RegExp): string {
  return pattern.exec(value)?.[0] || "";
}

async function renderFromBaseDocx(baseFileBase64: string, title: string, body: string): Promise<Buffer | null> {
  try {
    const zip = await JSZip.loadAsync(Buffer.from(baseFileBase64, "base64"));
    const documentFile = zip.file("word/document.xml");
    if (!documentFile) return null;

    const xml = await documentFile.async("string");
    const bodyMatch = /<w:body[\s\S]*?>([\s\S]*?)<\/w:body>/i.exec(xml);
    if (!bodyMatch) return null;

    const originalBody = bodyMatch[1];
    const sectPr = firstMatch(originalBody, /<w:sectPr[\s\S]*?<\/w:sectPr>/i);
    const pPr = firstMatch(originalBody, /<w:pPr[\s\S]*?<\/w:pPr>/i);
    const rPr = firstMatch(originalBody, /<w:rPr[\s\S]*?<\/w:rPr>/i);
    const nextBody = `${paragraph(title, pPr, rPr)}${bodyParagraphs(body, pPr, rPr)}${sectPr || "<w:sectPr/>"}`;
    zip.file("word/document.xml", xml.replace(bodyMatch[1], nextBody));
    return await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  } catch {
    return null;
  }
}

export async function renderResumeDocx(options: DocxOptions): Promise<Buffer> {
  if (extension(options.baseFileName) === "docx" && options.baseFileBase64) {
    const fromBase = await renderFromBaseDocx(options.baseFileBase64, options.title, options.body);
    if (fromBase) return fromBase;
  }

  const { zip } = defaultDocument(options.title, options.body, options.variantSeed);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
