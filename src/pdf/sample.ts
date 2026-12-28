import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export async function createSamplePdf(): Promise<ArrayBuffer> {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const form = pdfDoc.getForm();

  // Page 1: Interactive Agreement & Form
  const page1 = pdfDoc.addPage([612, 792]);
  const ink = rgb(0.11, 0.12, 0.15);
  const muted = rgb(0.42, 0.45, 0.5);
  const line = rgb(0.84, 0.86, 0.89);
  const accent = rgb(0.31, 0.27, 0.9);

  page1.drawRectangle({ x: 54, y: 724, width: 32, height: 4, color: accent });
  page1.drawText('PROJECT HANDOFF & SIGN-OFF FORM', {
    x: 54,
    y: 696,
    size: 18,
    font: bold,
    color: ink,
  });
  page1.drawText('Sample interactive PDF generated locally in Folio — fill fields, add notes, or sign below.', {
    x: 54,
    y: 676,
    size: 10,
    font,
    color: muted,
  });

  page1.drawLine({ start: { x: 54, y: 660 }, end: { x: 558, y: 660 }, thickness: 1, color: line });

  // Section 1: Contact details
  page1.drawText('1. Participant Details', { x: 54, y: 634, size: 12, font: bold, color: ink });

  const addLabeledField = (label: string, name: string, x: number, y: number, w: number, h = 24, def = '') => {
    page1.drawText(label, { x, y: y + h + 5, size: 9, font: bold, color: muted });
    const tf = form.createTextField(name);
    tf.setText(def);
    tf.addToPage(page1, {
      x,
      y,
      width: w,
      height: h,
      borderColor: line,
      backgroundColor: rgb(0.98, 0.98, 0.99),
      borderWidth: 1,
    });
    tf.setFontSize(11);
  };

  addLabeledField('FULL NAME', 'full_name', 54, 584, 240, 26, '');
  addLabeledField('EMAIL ADDRESS', 'email', 314, 584, 244, 26, '');
  addLabeledField('ORGANIZATION / TEAM', 'organization', 54, 532, 240, 26, '');

  page1.drawText('ROLE', { x: 314, y: 563, size: 9, font: bold, color: muted });
  const roleDropdown = form.createDropdown('role');
  roleDropdown.addOptions(['Engineer', 'Designer', 'Founder', 'Reviewer', 'Other']);
  roleDropdown.addToPage(page1, {
    x: 314,
    y: 532,
    width: 244,
    height: 26,
    borderColor: line,
    backgroundColor: rgb(0.98, 0.98, 0.99),
    borderWidth: 1,
  });
  roleDropdown.select('Engineer');
  roleDropdown.setFontSize(11);

  // Section 2: Checklist
  page1.drawText('2. Verification Checklist', { x: 54, y: 486, size: 12, font: bold, color: ink });

  const checks: Array<[string, string, boolean]> = [
    ['check_local', 'Confirmed that all PDF edits stay 100% local in my browser', true],
    ['check_palette', 'Tried pressing Cmd+K (or Ctrl+K) to open the command palette', false],
    ['check_export', 'Ready to export a clean or flattened PDF with Cmd+S', false],
  ];

  checks.forEach(([name, label, checked], i) => {
    const cy = 454 - i * 28;
    const cb = form.createCheckBox(name);
    cb.addToPage(page1, {
      x: 54,
      y: cy,
      width: 15,
      height: 15,
      borderColor: line,
      borderWidth: 1,
    });
    if (checked) cb.check();
    page1.drawText(label, { x: 78, y: cy + 3, size: 10.5, font, color: ink });
  });

  // Section 3: Notes
  page1.drawText('3. Additional Notes', { x: 54, y: 356, size: 12, font: bold, color: ink });
  const notes = form.createTextField('notes');
  notes.enableMultiline();
  notes.addToPage(page1, {
    x: 54,
    y: 264,
    width: 504,
    height: 82,
    borderColor: line,
    backgroundColor: rgb(0.98, 0.98, 0.99),
    borderWidth: 1,
  });
  notes.setFontSize(10.5);

  // Section 4: Signature block
  page1.drawText('4. Signature & Date', { x: 54, y: 222, size: 12, font: bold, color: ink });
  page1.drawRectangle({
    x: 54,
    y: 126,
    width: 316,
    height: 80,
    borderColor: line,
    borderWidth: 1,
    color: rgb(0.99, 0.99, 1),
  });
  page1.drawText('Use the Sign tool (S) to place your signature here', {
    x: 68,
    y: 136,
    size: 8.5,
    font,
    color: muted,
  });

  page1.drawRectangle({
    x: 390,
    y: 126,
    width: 168,
    height: 80,
    borderColor: line,
    borderWidth: 1,
    color: rgb(0.99, 0.99, 1),
  });
  page1.drawText('Use Date tool (D) here', {
    x: 404,
    y: 136,
    size: 8.5,
    font,
    color: muted,
  });

  page1.drawText('Page 1 of 2  •  Folio Sample Document', { x: 54, y: 48, size: 8.5, font, color: muted });

  // Page 2: Notes / Markup Sandbox
  const page2 = pdfDoc.addPage([612, 792]);
  page2.drawText('APPENDIX — ANNOTATION & PAGE TOOLS SANDBOX', {
    x: 54,
    y: 716,
    size: 14,
    font: bold,
    color: ink,
  });
  page2.drawLine({ start: { x: 54, y: 702 }, end: { x: 558, y: 702 }, thickness: 1, color: line });

  const paragraphs = [
    'Try highlighting this line with the Highlight tool (H), or covering text with Whiteout (W).',
    'Open the left thumbnail rail to drag and reorder pages, rotate clockwise (R), duplicate, or merge another PDF.',
    'Everything you change auto-saves in IndexedDB so you can pick up right where you left off next time you open Folio.',
  ];

  paragraphs.forEach((p, idx) => {
    page2.drawText(p, {
      x: 54,
      y: 660 - idx * 42,
      size: 11,
      font,
      color: ink,
      maxWidth: 504,
      lineHeight: 16,
    });
  });

  // Flat (non-AcroForm) fill-in lines & checkboxes to demonstrate auto-detection
  page2.drawText('AUTO-DETECTED FILL-IN FIELDS (FLAT PDF — NO ACROFORM)', {
    x: 54,
    y: 516,
    size: 10.5,
    font: bold,
    color: accent,
  });

  page2.drawText('Reviewer Name:', { x: 54, y: 478, size: 11, font, color: ink });
  page2.drawLine({ start: { x: 146, y: 475 }, end: { x: 356, y: 475 }, thickness: 1, color: ink });

  page2.drawText('Date:', { x: 380, y: 478, size: 11, font, color: ink });
  page2.drawLine({ start: { x: 416, y: 475 }, end: { x: 558, y: 475 }, thickness: 1, color: ink });

  page2.drawText('Department: __________________________', { x: 54, y: 438, size: 11, font, color: ink });

  page2.drawRectangle({ x: 54, y: 394, width: 14, height: 14, borderColor: ink, borderWidth: 1 });
  page2.drawText('Approved as submitted', { x: 76, y: 397, size: 11, font, color: ink });
  page2.drawRectangle({ x: 230, y: 394, width: 14, height: 14, borderColor: ink, borderWidth: 1 });
  page2.drawText('Approved with revisions', { x: 252, y: 397, size: 11, font, color: ink });

  page2.drawText('Additional comments:', { x: 54, y: 354, size: 10, font: bold, color: muted });
  page2.drawRectangle({
    x: 54,
    y: 268,
    width: 504,
    height: 78,
    borderColor: line,
    borderWidth: 1,
    color: rgb(0.99, 0.99, 1),
  });

  page2.drawText('Page 2 of 2  •  Folio Sample Document', { x: 54, y: 48, size: 8.5, font, color: muted });

  const bytes = await pdfDoc.save();
  return new Uint8Array(bytes).buffer;
}
