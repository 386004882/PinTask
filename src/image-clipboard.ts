import { clipboard, nativeImage } from 'electron';
import type { Screenshot } from './capture';

export function copyStoredImage(image: Screenshot | null): boolean {
  if (!image) return false;
  const decoded = nativeImage.createFromBuffer(Buffer.from(image.png));
  if (decoded.isEmpty()) return false;
  clipboard.writeImage(decoded);
  return true;
}
