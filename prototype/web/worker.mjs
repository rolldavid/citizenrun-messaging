// The core lives here, out of reach of the variables of the page.
import { measure } from './conversation.mjs';

postMessage(await measure());
