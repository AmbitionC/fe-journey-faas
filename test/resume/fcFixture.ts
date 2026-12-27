import { readFileSync } from 'fs';
import { createServer, RequestListener, Server } from 'http';
import { join } from 'path';
import { runInNewContext } from 'vm';
import { handleResume, Runtime } from '../../src/service/resume/http';

// Run the repository's actual FC router. Stub only the bootstrap graph and
// replace its production datasource factory with the isolated fixture. No
// global require patches, real credentials, deployment or production sockets.
export function fcFixture(
  runtime: (() => Promise<Runtime>) | undefined,
  events: string[]
): Promise<Server> {
  return new Promise((resolve, reject) => {
    const services = {
      get: () => ({ getMainFramework: () => ({}) }),
      getAsync: async () => ({}),
    };
    class BootstrapStarter {
      start() {
        return { initializer: async () => {} };
      }
      getApplicationContext() {
        return services;
      }
    }
    const modules = {
      http: {
        createServer: (listener: RequestListener) => ({
          listen: () => {
            const server = createServer(listener);
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => resolve(server));
          },
        }),
      },
      path: { join },
      './dist/common/mainCompatDefaults': require('../../src/common/mainCompatDefaults'),
      '@midwayjs/fc-starter': { BootstrapStarter },
      './dist/common/clientIp': require('../../src/common/clientIp'),
      './dist/service/resume/http': { handleResume },
      './dist/service/resume/shared': runtime
        ? { createSharedResume: () => runtime }
        : require('../../src/service/resume/shared'),
    };
    const capture = (...args: unknown[]) =>
      events.push(args.map(String).join(' '));
    runInNewContext(readFileSync('server.js', 'utf8'), {
      __dirname: process.cwd(),
      URL,
      Buffer,
      console: { log: capture, error: capture, warn: capture },
      require: (name: string) => modules[name] || {},
      process: {
        env: {},
        on: () => {},
        exit: () => reject(new Error('Fixture bootstrap failed')),
      },
    });
  });
}
