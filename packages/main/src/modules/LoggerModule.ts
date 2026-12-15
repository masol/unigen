import log from 'electron-log/main';
import type { AppModule } from '../AppModule.js';
import { ModuleContext } from '../types/ModuleContext.js';

class LoggerModule implements AppModule {
  enable({ app }: ModuleContext): void {
    log.initialize();
    log.info(`Logger initialized in the path: "${log.transports.file.getFile().path}"`);

    app.on('ready', () => {
      log.info('app ready');
    });
  }
}

export function loggerModule(...args: ConstructorParameters<typeof LoggerModule>) {
  return new LoggerModule(...args);
}
