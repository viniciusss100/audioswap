import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createApp } from './server.js';

const config = loadConfig();
const logger = createLogger(config.logLevel);
const { app, shutdown } = createApp(config, logger);

const server = app.listen(config.port, config.host, () => {
  logger.info('Stremio Audio Swap Add-on listening', {
    url: `http://${config.host}:${config.port}`,
    publicUrl: config.publicUrl,
  });
});

function handleSignal(signal: string): void {
  logger.info('Received shutdown signal', { signal });
  shutdown();
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', () => handleSignal('SIGINT'));
process.on('SIGTERM', () => handleSignal('SIGTERM'));
