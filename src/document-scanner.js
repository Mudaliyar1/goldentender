import { existsSync, readdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export function configureDocumentScanner(config, env = process.env, platform = process.platform) {
  if (config.scanner) return { ...config, scannerKind: 'clamav' };
  const executable = platform === 'win32' ? 'clamscan.exe' : 'clamscan';
  const clamPaths = (env.PATH || '').split(delimiter).filter(Boolean).map(path => join(path, executable));
  const clam = clamPaths.find(path => existsSync(path));
  if (clam) return { ...config, scanner: clam, scannerKind: 'clamav' };
  if (platform === 'win32') {
    const paths = [];
    if (env.ProgramData) {
      const platformDir = join(env.ProgramData, 'Microsoft', 'Windows Defender', 'Platform');
      try {
        const versions = readdirSync(platformDir, { withFileTypes: true })
          .filter(entry => entry.isDirectory() && /^\d+(?:\.\d+)+-\d+$/.test(entry.name))
          .sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
        paths.push(...versions.map(entry => join(platformDir, entry.name, 'MpCmdRun.exe')));
      } catch { /* Fall back to the installed Defender executable. */ }
    }
    if (env.ProgramFiles) paths.push(join(env.ProgramFiles, 'Windows Defender', 'MpCmdRun.exe'));
    const defender = paths.find(path => existsSync(path));
    if (defender) return { ...config, scanner: defender, scannerKind: 'defender' };
  }
  return config;
}
