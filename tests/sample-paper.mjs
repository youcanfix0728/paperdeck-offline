import { writeFile } from 'node:fs/promises';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const pdf = await PDFDocument.create();
const fixedDate = new Date('2026-12-04T00:00:00Z');
pdf.setCreationDate(fixedDate);
pdf.setModificationDate(fixedDate);
pdf.setTitle('Pharmacokinetic observation');
const body = await pdf.embedFont(StandardFonts.Helvetica);
const heading = await pdf.embedFont(StandardFonts.HelveticaBold);
const page = pdf.addPage([595, 842]);
page.drawText('Pharmacokinetic observation', { x: 54, y: 745, font: heading, size: 20 });
page.drawText('The glomerular filtration rate remained stable during the study.', { x: 54, y: 670, font: body, size: 12 });
page.drawText('The measured plasma concentration was 12 mg/L.', { x: 54, y: 649, font: body, size: 12 });
page.drawText('Blood samples were analyzed to estimate the elimination rate.', { x: 54, y: 600, font: body, size: 12 });
page.drawText('The same analytical method was used for all samples.', { x: 54, y: 579, font: body, size: 12 });
page.drawRectangle({ x: 54, y: 510, width: 480, height: 2, color: rgb(.09, .39, .31) });
await writeFile(process.argv[2], await pdf.save());
