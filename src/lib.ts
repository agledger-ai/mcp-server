// The library surface of the package: importing `@agledger/mcp-server` loads
// this module, which starts nothing. `dist/index.js` is the `agledger-mcp` bin.
export { AgledgerMcpServer, SERVER_VERSION } from './server.js';
export type { AgledgerMcpServerOptions } from './server.js';
