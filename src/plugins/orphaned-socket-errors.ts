import http from 'node:http';
import https from 'node:https';
import fp from 'fastify-plugin';
import { handleOrphanedSocketErrors } from '../utils/http-agent';

// Don't crash when an upstream drops a connection after the request is done.
// All outbound HTTP clients here use the global agents.
export default fp(
  async (fastify) => {
    const onError = (error: Error) => {
      fastify.log.warn({ err: error }, 'Socket error after the request has finished');
      fastify.Sentry.captureException(error, { captureContext: { level: 'warning' } });
    };

    const stops = [http.globalAgent, https.globalAgent].map((agent) => handleOrphanedSocketErrors(agent, onError));
    fastify.addHook('onClose', async () => {
      stops.forEach((stop) => stop());
    });
  },
  { name: 'orphaned-socket-errors', dependencies: ['@immobiliarelabs/fastify-sentry'] },
);
