import { Directory, File } from 'expo-file-system';
import * as DocumentPicker from 'expo-document-picker';
import { Platform } from 'react-native';

/**
 * Getting a backup out of the app and back in.
 *
 * The web path covers the browser and the desktop shell: both download, and
 * both have a file input. Nothing here touches the shell's bridge, so an
 * installed desktop app gets backups with its next web build.
 */

export function backupFileName(now: Date = new Date()): string {
  const part = (value: number) => String(value).padStart(2, '0');
  return `fluentflow-backup-${now.getFullYear()}-${part(now.getMonth() + 1)}-${part(now.getDate())}.json`;
}

/** Hand the file to the user. False when they backed out of choosing a folder. */
export async function saveBackupFile(name: string, contents: string): Promise<boolean> {
  if (Platform.OS === 'web') {
    const url = URL.createObjectURL(new Blob([contents], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // The download reads the blob after this returns, so it cannot go at once.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return true;
  }

  let folder: Directory;
  try {
    folder = await Directory.pickDirectoryAsync();
  } catch (cause) {
    if (/cancel/i.test(String(cause))) return false;
    throw cause;
  }
  folder.createFile(name, 'application/json').write(contents);
  return true;
}

/** The contents of a file the user picks, or null when they pick none. */
export async function pickBackupFile(): Promise<string | null> {
  const result = await DocumentPicker.getDocumentAsync({
    // Wide, because some file providers do not know a .json file's type. What
    // is inside decides whether it is a backup.
    type: Platform.OS === 'web' ? ['application/json', '.json'] : '*/*',
    copyToCacheDirectory: true,
    multiple: false,
    base64: false,
  });
  const asset = result.canceled ? undefined : result.assets[0];
  if (!asset) return null;
  return asset.file ? asset.file.text() : new File(asset.uri).text();
}
