function assertAscii(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code > 126) {
      if (value[index] === "\n") continue;
      throw new Error("synthetic PDF text must be printable ASCII");
    }
  }
}

export function escapePdfText(value: string): string {
  assertAscii(value);
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function unescapePdfText(value: string): string {
  return value.replace(/\\([\\()])/g, "$1");
}

/** One-page Courier PDF whose text operators are the invoice lines. ASCII only. */
export function buildTextPdf(lines: readonly string[]): Uint8Array {
  const commands = ["BT", "/F1 11 Tf", "72 740 Td"];
  lines.forEach((line, index) => {
    if (index > 0) commands.push("0 -16 Td");
    commands.push(`(${escapePdfText(line)}) Tj`);
  });
  commands.push("ET");
  const stream = commands.join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let index = 1; index < offsets.length; index += 1) {
    pdf += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  assertAscii(pdf);
  return new TextEncoder().encode(pdf);
}

export function extractPdfTextLines(bytes: Uint8Array): string[] {
  const raw = new TextDecoder("latin1").decode(bytes);
  const lines: string[] = [];
  const pattern = /\((?:\\.|[^\\)])*\)\s*Tj/g;
  for (const match of raw.matchAll(pattern)) {
    const literal = match[0].replace(/\)\s*Tj$/, "").slice(1);
    lines.push(unescapePdfText(literal));
  }
  return lines;
}
