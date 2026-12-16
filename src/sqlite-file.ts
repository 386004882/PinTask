import { pathToFileURL } from 'node:url';

export function existingSqliteFile(filename: string): URL {
  const uri = pathToFileURL(filename);
  uri.search = 'mode=rw';
  return uri;
}
