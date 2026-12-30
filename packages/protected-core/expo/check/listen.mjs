import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import process from 'node:process';

// Takes the result of the application in the simulator and puts it into a file. run-ios.sh ends it.
const [, , file] = process.argv;
const server = createServer((request, response) => {
  let text = '';
  request.on('data', (part) => (text += part));
  request.on('end', () => {
    response.end();
    writeFileSync(file, `protected-core-check: ${text}\n`);
  });
});
server.listen(8099, 'localhost');
