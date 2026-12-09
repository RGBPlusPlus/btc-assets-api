import type http from 'node:http';
import type { Duplex } from 'node:stream';

type OrphanedSocketErrorListener = (error: Error) => void;
type CreateConnection = (...args: unknown[]) => Duplex | null | undefined;
type PatchableAgent = http.Agent & { createConnection: CreateConnection };

interface AgentPatch {
  listeners: Set<OrphanedSocketErrorListener>;
  restore: () => void;
}

const patches = new WeakMap<http.Agent, AgentPatch>();

function notify(listeners: Set<OrphanedSocketErrorListener>, error: Error) {
  for (const listener of listeners) {
    try {
      listener(error);
    } catch {
      // a failing listener must not crash the process
    }
  }
}

function patchAgent(agent: http.Agent): AgentPatch {
  const target = agent as PatchableAgent;
  const hadOwnCreateConnection = Object.prototype.hasOwnProperty.call(target, 'createConnection');
  const original = target.createConnection;
  const listeners = new Set<OrphanedSocketErrorListener>();
  // open sockets, so we can remove our listeners on restore
  const sockets = new Map<Duplex, { onError: (error: Error) => void; onClose: () => void }>();

  // false after restore, in case another wrapper still calls us
  let active = true;

  const patched: CreateConnection = function (this: http.Agent, ...args) {
    const socket = original.apply(this, args);
    if (!socket || !active) {
      return socket;
    }
    const onError = (error: Error) => {
      // someone else handles it
      if (socket.listenerCount('error') > 1) {
        return;
      }
      // nobody else listens: this would have been an uncaught exception
      if (!socket.destroyed) {
        socket.destroy();
      }
      notify(listeners, error);
    };
    const onClose = () => {
      sockets.delete(socket);
      socket.off('error', onError);
    };
    sockets.set(socket, { onError, onClose });
    socket.on('error', onError);
    socket.once('close', onClose);
    return socket;
  };
  target.createConnection = patched;

  const restore = () => {
    active = false;
    for (const [socket, { onError, onClose }] of sockets) {
      socket.off('error', onError);
      socket.off('close', onClose);
    }
    sockets.clear();
    if (target.createConnection !== patched) {
      // someone wrapped it after us, leave theirs in place
      return;
    }
    if (hadOwnCreateConnection) {
      target.createConnection = original;
    } else {
      delete (target as Partial<PatchableAgent>).createConnection;
    }
  };

  return { listeners, restore };
}

/**
 * Catch socket errors that happen after a request is done with the socket.
 *
 * If a server replies and closes the connection while we are still sending the
 * request body, Node.js 20/22 let go of the socket before the write error (EPIPE)
 * shows up. Nobody is listening by then, so it crashes the process, although the
 * request itself has already finished.
 *
 * Errors during a request are not affected, they still fail the request.
 *
 * @returns a function to stop listening
 */
export function handleOrphanedSocketErrors(agent: http.Agent, onError: OrphanedSocketErrorListener): () => void {
  let patch = patches.get(agent);
  if (!patch) {
    patch = patchAgent(agent);
    patches.set(agent, patch);
  }
  const current = patch;
  current.listeners.add(onError);

  return () => {
    if (!current.listeners.delete(onError) || current.listeners.size > 0) {
      return;
    }
    if (patches.get(agent) === current) {
      patches.delete(agent);
    }
    current.restore();
  };
}
