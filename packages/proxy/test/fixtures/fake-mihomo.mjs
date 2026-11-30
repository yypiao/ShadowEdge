import { createServer } from 'node:net';

let source = '';
for await (const chunk of process.stdin) source += chunk;
const match = source.match(/^mixed-port:\s*(\d+)\s*$/m);
if (!match) process.exit(2);
const server = createServer((socket) => socket.end());
server.listen(Number(match[1]), '127.0.0.1');
const close = () => server.close(() => process.exit(0));
process.on('SIGTERM', close);
process.on('SIGINT', close);
