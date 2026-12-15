import { createServer } from 'node:http';

export async function startOwnedLoopbackServer(handler, { host = '127.0.0.1', port } = {}) {
  if (typeof handler !== 'function') throw new TypeError('an owned HTTP request handler is required');
  if (host !== '127.0.0.1') throw new Error('the owned V3 API must bind to IPv4 loopback only');
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new TypeError('the loopback port must be an integer from 0 to 65535');
  }

  const server = createServer(handler);
  try {
    await new Promise((resolveListen, rejectListen) => {
      const onError = (error) => {
        server.off('listening', onListening);
        rejectListen(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolveListen();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      try {
        server.listen(port, host);
      } catch (error) {
        server.off('error', onError);
        server.off('listening', onListening);
        rejectListen(error);
      }
    });
  } catch (error) {
    try { server.close(); } catch {}
    throw error;
  }
  return server;
}
