import console from 'node:console';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

// Hosting panels may launch this file directly, without the npm start command.
// Existing process environment variables retain precedence over the local file.
try {
  process.loadEnvFile(fileURLToPath(new URL('./.env', import.meta.url)));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

import('./src/server.js').catch(error => {
  console.error('Startup failed', error.name, error.code || '', error.message);
  process.exitCode = 1;
});
