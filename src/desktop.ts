import { clipboard } from 'electron';
import type { Screenshot } from './capture';

export function readClipboardScreenshot(): Screenshot | null {
  const image = clipboard.readImage();
  if (image.isEmpty()) return null;

  const png = image.toPNG();
  // PNG dimensions are pixel dimensions, independent of Electron image scale factors.
  if (png.length < 24 || png.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('Clipboard image could not be encoded as PNG');
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (!width || !height) throw new Error('Clipboard image has invalid dimensions');
  return { png, width, height };
}

