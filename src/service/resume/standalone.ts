// Initialize decorator metadata through our declared ORM dependency.
import 'typeorm';
import { createServer } from 'http';
import { handleResume, ROUTE, Runtime } from './http';
import { validId } from './input';
import { resumeRuntime } from './runtime';

// Standalone Web entry. Never bootstrap the main application, mount another
// controller or pass an unknown URL to a general-purpose request logger.
export function createResumeServer(load: () => Promise<Runtime>) {
  let ready: Promise<Runtime> | undefined;
  function runtime() {
    if (!ready) {
      ready = load().catch(e => {
        ready = undefined;
        throw e;
      });
    }
    return ready;
  }
  const server = createServer({ maxHeaderSize: 16384 }, (req, res) => {
    const path = req.url || '';
    if (
      path !== ROUTE &&
      !(path.startsWith(ROUTE + '/') && validId(path.slice(ROUTE.length + 1)))
    ) {
      res.writeHead(404, { 'Cache-Control': 'no-store', Connection: 'close' });
      res.end();
      return;
    }
    const url = new URL(path, 'http://localhost');
    void handleResume(req, res, url, runtime).catch(() => res.destroy());
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 8000;
  server.setTimeout(22000);
  return server;
}

if (require.main === module) {
  createResumeServer(() => resumeRuntime(process.env)).listen(9000);
}
