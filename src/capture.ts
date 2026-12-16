import { randomUUID } from 'node:crypto';

export interface Screenshot {
  png: Uint8Array;
  width: number;
  height: number;
}

export interface CaptureRecord extends Screenshot {
  id: string;
  createdAt: string;
}

export interface CaptureStore {
  save(record: CaptureRecord): void;
  saveCapture?(record: CaptureRecord, force?: boolean): string | null;
}

export type CaptureResult =
  | { kind: 'saved'; record: CaptureRecord }
  | { kind: 'duplicate'; id: string; pending: CaptureRecord }
  | { kind: 'no-image' }
  | { kind: 'clipboard-error' | 'save-error'; error: unknown };

export function captureScreenshot(
  readScreenshot: () => Screenshot | null,
  store: CaptureStore,
  options?: { deduplicate?: boolean },
): CaptureResult {
  let screenshot: Screenshot | null;
  try {
    screenshot = readScreenshot();
  } catch (error) {
    return { kind: 'clipboard-error', error };
  }
  if (!screenshot) return { kind: 'no-image' };

  const record: CaptureRecord = {
    ...screenshot,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
  };
  try {
    if (options?.deduplicate !== false && store.saveCapture) {
      const id = store.saveCapture(record);
      if (id !== null) return { kind: 'duplicate', id, pending: record };
    } else {
      store.save(record);
    }
  } catch (error) {
    return { kind: 'save-error', error };
  }
  return { kind: 'saved', record };
}
