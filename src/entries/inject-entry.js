import { VideoSpeedExtension } from '../content/inject.js';
import { logger } from '../utils/logger.js';

// Module-private guard (never exposed on window or Symbol.for registry)
let booted = false;

if (!booted) {
  booted = true;
  const extension = new VideoSpeedExtension();
  extension.initialize().catch((error) => {
    logger.error(`Video Speed Controller startup error: ${error.message}`);
  });
}

