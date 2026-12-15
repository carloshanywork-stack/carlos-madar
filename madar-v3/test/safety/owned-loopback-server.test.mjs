import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { startOwnedLoopbackServer } from '../../src/safety/owned-loopback-server.mjs';

test('owned V3 listener binds only loopback and refuses an occupied port without probing it', async () => {
  let receivedRequests = 0;
  const occupant = createServer((request, response) => {
    receivedRequests += 1;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ product: 'MADAR V3', externalConnections: 'disabled' }));
  });
  await new Promise((resolveListen, rejectListen) => {
    occupant.once('error', rejectListen);
    occupant.listen(0, '127.0.0.1', resolveListen);
  });

  try {
    const port = occupant.address().port;
    await assert.rejects(startOwnedLoopbackServer(() => {}, { port }), (error) => error.code === 'EADDRINUSE');
    assert.equal(receivedRequests, 0, 'the process occupying the fixed endpoint receives no health probe');
    await assert.rejects(startOwnedLoopbackServer(() => {}, { host: '0.0.0.0', port: 4174 }), /IPv4 loopback only/);
  } finally {
    await new Promise((resolveClose) => occupant.close(resolveClose));
  }
});
