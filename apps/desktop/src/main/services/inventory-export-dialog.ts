import { chmodSync, writeFileSync } from 'node:fs';
import { dialog } from 'electron';

export async function saveProfileInventoryDialog(
  fileName: string,
  contents: string,
): Promise<string | undefined> {
  const result = await dialog.showSaveDialog({
    defaultPath: fileName,
    filters: [{ name: 'CSV 表格', extensions: ['csv'] }],
  });
  if (result.canceled || !result.filePath) return undefined;
  writeFileSync(result.filePath, contents, { encoding: 'utf8', mode: 0o600 });
  chmodSync(result.filePath, 0o600);
  return result.filePath;
}
