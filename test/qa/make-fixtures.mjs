// QA fixtures for the PDF editor. Writes into test/qa/fixtures/.
import fs from "node:fs";
import * as mupdf from "mupdf";
import { PDFDocument, StandardFonts, rgb, degrees, PDFName, PDFArray, PDFNumber } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";

const OUT = new URL("./fixtures/", import.meta.url);
fs.mkdirSync(OUT, { recursive: true });
const w = (name, bytes) => fs.writeFileSync(new URL(name, OUT), bytes);

async function base() {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const helv = await pdf.embedFont(StandardFonts.Helvetica);
  const helvB = await pdf.embedFont(StandardFonts.HelveticaBold);
  const arial = await pdf.embedFont(fs.readFileSync("C:/Windows/Fonts/arial.ttf"), { subset: true });
  return { pdf, helv, helvB, arial };
}

// 1) rotated pages 0/90/180/270, each with a coloured background + a marker word "ROTxxx"
{
  const { pdf, helv } = await base();
  for (const rot of [0, 90, 180, 270]) {
    const p = pdf.addPage([400, 600]);
    p.setRotation(degrees(rot));
    p.drawRectangle({ x: 0, y: 0, width: 400, height: 600, color: rgb(0.85, 0.85, 0.85) });
    // place text so it reads upright in the rotated view
    const opts = { size: 20, font: helv, color: rgb(0, 0, 0) };
    if (rot === 0) p.drawText(`ROT${rot} marker`, { ...opts, x: 50, y: 500 });
    if (rot === 90) p.drawText(`ROT${rot} marker`, { ...opts, x: 100, y: 50, rotate: degrees(90) });
    if (rot === 180) p.drawText(`ROT${rot} marker`, { ...opts, x: 350, y: 100, rotate: degrees(180) });
    if (rot === 270) p.drawText(`ROT${rot} marker`, { ...opts, x: 300, y: 550, rotate: degrees(270) });
  }
  w("rotated.pdf", await pdf.save());
}

// 2) non-zero MediaBox and a CropBox inside it
{
  const { pdf, helv } = await base();
  const p = pdf.addPage([612, 792]);
  p.setMediaBox(100, 200, 612, 792); // x0=100 y0=200 w=612 h=792
  p.drawRectangle({ x: 100, y: 200, width: 612, height: 792, color: rgb(0.85, 0.85, 0.85) });
  p.drawText("Offset media box text", { x: 150, y: 900, size: 16, font: helv });
  const p2 = pdf.addPage([612, 792]);
  p2.setCropBox(50, 50, 500, 600);
  p2.drawRectangle({ x: 0, y: 0, width: 612, height: 792, color: rgb(0.85, 0.85, 0.85) });
  p2.drawText("Cropped page text", { x: 100, y: 500, size: 16, font: helv });
  w("offset.pdf", await pdf.save());
}

// 3) tight leading + same-line neighbours + mixed styles in one line
{
  const { pdf, helv, helvB, arial } = await base();
  const p = pdf.addPage([595, 842]);
  // three lines with leading == font size (12pt font, 12pt leading)
  p.drawText("Line ALPHA above", { x: 50, y: 760, size: 12, font: helv });
  p.drawText("Line BRAVO middle", { x: 50, y: 748, size: 12, font: helv });
  p.drawText("Line CHARLIE below", { x: 50, y: 736, size: 12, font: helv });
  // same baseline, different style: "Price: " regular + "100" bold + " USD" regular, glyphs abutting
  const s = 14;
  let x = 50;
  p.drawText("Price:", { x, y: 680, size: s, font: helv }); x += helv.widthOfTextAtSize("Price:", s);
  p.drawText("100", { x, y: 680, size: s, font: helvB, color: rgb(0.8, 0, 0) }); x += helvB.widthOfTextAtSize("100", s);
  p.drawText("USD", { x, y: 680, size: s, font: helv });
  // two words on one line with a single normal space, colour change at the second word
  p.drawText("Hello", { x: 50, y: 640, size: 14, font: helv });
  p.drawText("World", { x: 50 + helv.widthOfTextAtSize("Hello ", 14), y: 640, size: 14, font: helv, color: rgb(0, 0, 0.8) });
  // Vietnamese line
  p.drawText("Số tiền: một triệu đồng", { x: 50, y: 600, size: 14, font: arial });
  // text on a coloured background (background must survive the edit)
  p.drawRectangle({ x: 40, y: 520, width: 300, height: 40, color: rgb(0.2, 0.6, 0.2) });
  p.drawText("On green background", { x: 50, y: 535, size: 14, font: helv, color: rgb(1, 1, 1) });
  w("layout.pdf", await pdf.save());
}

// 4) CJK text
{
  const { pdf } = await base();
  const fontBytes = fs.readFileSync("C:/Windows/Fonts/malgun.ttf");
  const kr = await pdf.embedFont(fontBytes, { subset: true });
  const p = pdf.addPage([595, 842]);
  p.drawText("한국어 텍스트 Korean", { x: 50, y: 760, size: 16, font: kr });
  w("cjk.pdf", await pdf.save());
}

// 5) form fields (AcroForm)
{
  const { pdf, helv } = await base();
  const p = pdf.addPage([595, 842]);
  p.drawText("Form label: Name", { x: 50, y: 760, size: 12, font: helv });
  const form = pdf.getForm();
  const tf = form.createTextField("name");
  tf.setText("prefilled value");
  tf.addToPage(p, { x: 50, y: 700, width: 200, height: 24 });
  w("form.pdf", await pdf.save());
}

// 6) many pages
{
  const { pdf, helv } = await base();
  for (let i = 0; i < 300; i++) {
    const p = pdf.addPage([595, 842]);
    for (let j = 0; j < 40; j++) p.drawText(`Page ${i + 1} line ${j + 1} lorem ipsum dolor sit amet`, { x: 40, y: 800 - j * 18, size: 11, font: helv });
  }
  w("many-pages.pdf", await pdf.save());
}

// 7) encrypted variants via mupdf
{
  const src = fs.readFileSync(new URL("layout.pdf", OUT));
  const doc = mupdf.Document.openDocument(src, "application/pdf");
  w("enc-user.pdf", doc.saveToBuffer("encrypt=aes-256,user-password=user,owner-password=owner").asUint8Array());
  w("enc-owner-only.pdf", doc.saveToBuffer("encrypt=aes-128,owner-password=owner,permissions=-4").asUint8Array());
}

// 8) broken inputs
w("empty.pdf", new Uint8Array());
w("not-a-pdf.pdf", Buffer.from("hello, this is plain text pretending to be a pdf\n".repeat(10)));
w("header-only.pdf", Buffer.from("%PDF-1.7\n%garbage garbage\n"));
{
  const src = fs.readFileSync(new URL("layout.pdf", OUT));
  w("truncated.pdf", src.subarray(0, Math.floor(src.length * 0.6)));
}
// big file: valid PDF padded with a large comment-free stream to ~ 49 MB and ~51 MB
for (const [name, mb] of [["big-49mb.pdf", 49], ["big-51mb.pdf", 51]]) {
  const { pdf, helv } = await base();
  const p = pdf.addPage([595, 842]);
  p.drawText("Big file text", { x: 50, y: 760, size: 14, font: helv });
  const filler = pdf.context.flateStream ? null : null;
  const raw = pdf.context.stream(Buffer.alloc(mb * 1024 * 1024 - 4096, 0x41), {});
  pdf.context.register(raw);
  w(name, await pdf.save({ useObjectStreams: false }));
}
console.log("fixtures written to", OUT.pathname);
