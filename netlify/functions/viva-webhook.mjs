import { webhook } from '../lib/handlers.mjs';
export default (request, context) => webhook(request, context);
