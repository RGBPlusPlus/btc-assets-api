import http from 'node:http';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { beforeAll, describe, test, expect, vi } from 'vitest';
import { handleOrphanedSocketErrors } from '../../src/utils/http-agent';

class FakeSocket extends EventEmitter {
  public destroyed = false;

  destroy() {
    this.destroyed = true;
    return this;
  }
}

type FakeAgent = http.Agent & { createConnection: (...args: unknown[]) => FakeSocket };

function fakeAgent() {
  const contexts: unknown[] = [];
  const createConnection = vi.fn(function (this: unknown) {
    contexts.push(this);
    return new FakeSocket();
  });
  const agent = { createConnection } as unknown as FakeAgent;
  const connect = () => agent.createConnection();
  return { agent, createConnection, contexts, connect };
}

const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' });

// A socket the test controls: writes wait until the test completes them
class ControlledSocket extends Duplex {
  public pendingWrites: Array<(error?: Error | null) => void> = [];

  _read() {}

  _write(_chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.pendingWrites.push(callback);
  }

  // net.Socket methods the http client calls
  setTimeout() {
    return this;
  }
  setNoDelay() {
    return this;
  }
  setKeepAlive() {
    return this;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}

class ControlledAgent extends http.Agent {
  public sockets_: ControlledSocket[] = [];

  createConnection() {
    const socket = new ControlledSocket();
    this.sockets_.push(socket);
    return socket;
  }
}

// Collect uncaught exceptions instead of letting them fail the test run
async function collectUncaughtExceptions(run: () => Promise<void>) {
  const existing = process.listeners('uncaughtException');
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => uncaught.push(error);
  process.removeAllListeners('uncaughtException');
  process.on('uncaughtException', onUncaught);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off('uncaughtException', onUncaught);
    existing.forEach((listener) => process.on('uncaughtException', listener));
  }
  return uncaught;
}

// The production failure: the server replies and closes while the body is still being sent
async function requestAnsweredBeforeBodyIsWritten(agent: ControlledAgent) {
  const requestErrors: Error[] = [];
  const req = http.request({ host: 'ckb.invalid', method: 'POST', agent });
  req.on('error', (error) => requestErrors.push(error));

  const response = new Promise<string>((resolve) => {
    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve(body));
    });
  });

  // two socket writes: the body (pending) and the end of the request (queued)
  req.write('x'.repeat(1024));
  req.end();
  await vi.waitFor(() => expect(agent.sockets_[0]?.pendingWrites.length).toBe(1));
  const socket = agent.sockets_[0];

  const body = 'Failed to buffer the request body: length limit exceeded';
  socket.push(`HTTP/1.1 413 Payload Too Large\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  expect(await response).toBe(body);

  const error = epipe();
  socket.pendingWrites[0](error);
  return { socket, error, requestErrors };
}

describe('handleOrphanedSocketErrors', () => {
  test('handles errors on a socket nobody else listens to', () => {
    const { agent, connect } = fakeAgent();
    const onError = vi.fn();
    handleOrphanedSocketErrors(agent, onError);
    const socket = connect();
    const error = epipe();

    expect(() => socket.emit('error', error)).not.toThrow();

    expect(onError).toHaveBeenCalledWith(error);
  });

  test('leaves errors to the request while it owns the socket', () => {
    const { agent, connect } = fakeAgent();
    const onError = vi.fn();
    handleOrphanedSocketErrors(agent, onError);
    const socket = connect();
    const onRequestError = vi.fn();
    socket.on('error', onRequestError);
    const error = epipe();

    socket.emit('error', error);
    expect(onRequestError).toHaveBeenCalledWith(error);
    expect(onError).not.toHaveBeenCalled();

    socket.off('error', onRequestError);
    socket.emit('error', error);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test('passes arguments and context through to the original createConnection', () => {
    const { agent, createConnection, contexts } = fakeAgent();
    handleOrphanedSocketErrors(agent, vi.fn());
    const options = { host: 'localhost', port: 1 };
    const callback = () => {};

    agent.createConnection(options, callback);

    expect(createConnection).toHaveBeenCalledWith(options, callback);
    expect(contexts).toEqual([agent]);
  });

  test('does not throw when the listener throws', () => {
    const { agent, connect } = fakeAgent();
    handleOrphanedSocketErrors(agent, () => {
      throw new Error('report failed');
    });

    expect(() => connect().emit('error', epipe())).not.toThrow();
  });

  test('destroys an orphaned socket that is still open', () => {
    const agent = new ControlledAgent();
    handleOrphanedSocketErrors(agent, vi.fn());
    const socket = agent.createConnection();

    socket.emit('error', epipe());

    expect(socket.destroyed).toBe(true);
  });

  test('stops listening to a socket once it is closed', async () => {
    const agent = new ControlledAgent();
    handleOrphanedSocketErrors(agent, vi.fn());
    const socket = agent.createConnection();
    expect(socket.listenerCount('error')).toBe(1);

    socket.destroy();
    await vi.waitFor(() => expect(socket.listenerCount('error')).toBe(0));
  });

  test('patches the agent once and restores it when the last listener stops', () => {
    const { agent, createConnection, connect } = fakeAgent();
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = handleOrphanedSocketErrors(agent, first);
    const patched = agent.createConnection;
    const stopSecond = handleOrphanedSocketErrors(agent, second);
    expect(agent.createConnection).toBe(patched);

    const socket = connect();
    expect(socket.listenerCount('error')).toBe(1);
    socket.emit('error', epipe());
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    stopFirst();
    expect(agent.createConnection).toBe(patched);
    socket.emit('error', epipe());
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);

    stopSecond();
    stopSecond();
    expect(agent.createConnection).toBe(createConnection);
  });

  test('leaves no own createConnection on agents that inherit it', () => {
    for (const agent of [new http.Agent(), new https.Agent()] as Array<http.Agent & { createConnection: unknown }>) {
      const inherited = agent.createConnection;
      expect(Object.prototype.hasOwnProperty.call(agent, 'createConnection')).toBe(false);

      const stop = handleOrphanedSocketErrors(agent, vi.fn());
      expect(agent.createConnection).not.toBe(inherited);
      stop();

      expect(Object.prototype.hasOwnProperty.call(agent, 'createConnection')).toBe(false);
      expect(agent.createConnection).toBe(inherited);
      agent.destroy();
    }
  });

  test('stops swallowing errors of existing sockets once stopped, and covers new ones when started again', () => {
    const { agent, connect } = fakeAgent();
    const first = vi.fn();
    const stop = handleOrphanedSocketErrors(agent, first);
    const existing = connect();

    stop();
    // back to default: an unhandled error is thrown
    expect(existing.listenerCount('error')).toBe(0);
    expect(existing.listenerCount('close')).toBe(0);
    const error = epipe();
    expect(() => existing.emit('error', error)).toThrow(error);
    expect(first).not.toHaveBeenCalled();

    const second = vi.fn();
    handleOrphanedSocketErrors(agent, second);
    const created = connect();
    created.emit('error', error);
    expect(second).toHaveBeenCalledWith(error);
    expect(first).not.toHaveBeenCalled();
  });

  test('stays out of the way after stopping when createConnection has been wrapped by someone else', () => {
    const { agent, createConnection, connect } = fakeAgent();
    const first = vi.fn();
    const stop = handleOrphanedSocketErrors(agent, first);
    const patched = agent.createConnection;
    const wrapper = vi.fn(function (this: unknown, ...args: unknown[]) {
      return patched.apply(this, args);
    });
    agent.createConnection = wrapper;

    stop();
    // the wrapper stays, but we no longer listen
    expect(agent.createConnection).toBe(wrapper);
    const unhandled = connect();
    expect(unhandled.listenerCount('error')).toBe(0);
    expect(unhandled.listenerCount('close')).toBe(0);

    const second = vi.fn();
    const stopSecond = handleOrphanedSocketErrors(agent, second);
    const socket = connect();
    expect(socket.listenerCount('error')).toBe(1);
    const error = epipe();
    socket.emit('error', error);
    expect(second).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledWith(error);
    expect(first).not.toHaveBeenCalled();
    expect(wrapper).toHaveBeenCalledTimes(2);
    expect(createConnection).toHaveBeenCalledTimes(2);

    stopSecond();
    expect(agent.createConnection).toBe(wrapper);
  });

  test('keeps regular requests working and still fails them on connection errors', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/reset') {
        req.socket.destroy();
        return;
      }
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const agent = new http.Agent();
    const onError = vi.fn();
    const stop = handleOrphanedSocketErrors(agent, onError);
    const get = (path: string) =>
      new Promise<string>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path, agent }, (res) => {
            let body = '';
            res.on('data', (chunk) => (body += chunk));
            res.on('end', () => resolve(body));
          })
          .on('error', reject);
      });

    try {
      await expect(get('/')).resolves.toBe('ok');
      await expect(get('/reset')).rejects.toMatchObject({ code: 'ECONNRESET' });
      expect(onError).not.toHaveBeenCalled();
    } finally {
      stop();
      agent.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('request answered before its body is written', () => {
  type Result = Awaited<ReturnType<typeof requestAnsweredBeforeBodyIsWritten>>;

  async function run(agent: ControlledAgent) {
    let result!: Result;
    const uncaught = await collectUncaughtExceptions(async () => {
      result = await requestAnsweredBeforeBodyIsWritten(agent);
    });
    agent.destroy();
    return { ...result, uncaught };
  }

  // Node.js 20/22 crash here, newer versions fail the request instead
  let affected: boolean;
  beforeAll(async () => {
    const { uncaught } = await run(new ControlledAgent({ keepAlive: true }));
    affected = uncaught.length > 0;
  });

  test('throws an uncaught exception without the handler on affected Node.js versions', async (ctx) => {
    if (!affected) {
      ctx.skip();
    }
    const { uncaught, error, requestErrors } = await run(new ControlledAgent({ keepAlive: true }));

    expect(uncaught).toEqual([error]);
    // the request already got its response
    expect(requestErrors).toEqual([]);
  });

  test('reports the error exactly once with the handler, without an uncaught exception', async () => {
    const agent = new ControlledAgent({ keepAlive: true });
    const onError = vi.fn();
    const stop = handleOrphanedSocketErrors(agent, onError);

    const { uncaught, error, requestErrors, socket } = await run(agent);
    stop();

    expect(uncaught).toEqual([]);
    expect(socket.destroyed).toBe(true);
    if (affected) {
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(error);
      expect(requestErrors).toEqual([]);
    } else {
      // the request gets the error itself
      expect(onError).not.toHaveBeenCalled();
      expect(requestErrors).toEqual([error]);
    }
  });

  test('throws again once the handler is stopped on affected Node.js versions', async (ctx) => {
    if (!affected) {
      ctx.skip();
    }
    const agent = new ControlledAgent({ keepAlive: true });
    const onError = vi.fn();
    handleOrphanedSocketErrors(agent, onError)();

    const { uncaught, error } = await run(agent);

    expect(uncaught).toEqual([error]);
    expect(onError).not.toHaveBeenCalled();
  });
});
