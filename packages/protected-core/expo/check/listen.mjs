import console from 'node:console';
import { createServer } from 'node:http';
import process from 'node:process';
import { setTimeout } from 'node:timers';

// Waits for the result of the application in the simulator.
const server = createServer((request, response) => {
  let text = '';
  request.on('data', (part) => (text += part));
  request.on('end', () => {
    response.end();
    console.log(text);
    process.exit(text.startsWith('ok') ? 0 : 1);
  });
});
server.listen(8099, 'localhost');
setTimeout(() => {
  console.log('no result');
  process.exit(1);
}, 180_000);
