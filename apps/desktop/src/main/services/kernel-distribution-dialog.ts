import { dialog } from 'electron';

export async function selectKernelPackageDialog(): Promise<string | undefined> {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    filters: [{ name: '铜葫芦签名内核包', extensions: ['zip'] }],
  });
  return result.canceled ? undefined : result.filePaths[0];
}
