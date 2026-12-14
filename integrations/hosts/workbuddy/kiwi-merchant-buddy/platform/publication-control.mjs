// Trusted host integration only. No HTTP listener, user-supplied provider,
// credential file, generic signing operation or cached positive responses.
import { createServer } from "node:net";
import { once } from "node:events";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createPublicationResponder } from "./installation-receipt.mjs";

export async function servePublicationControl({ directory, ...provider }) {
  const info = lstatSync(directory);
  if (
    !isAbsolute(directory) ||
    realpathSync(directory) !== directory ||
    !info.isDirectory() ||
    info.uid !== process.geteuid() ||
    info.mode & 0o077
  )
    throw Error("PRIVATE_DIRECTORY_REQUIRED");
  const path = join(directory, "publish.sock");
  if (Buffer.byteLength(path) > 103) throw Error("INVALID_CONTROL_SOCKET_PATH");
  const respond = createPublicationResponder(provider);
  const connections = new Set();
  const server = createServer((socket) => {
    connections.add(socket);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      socket.destroy();
    }, 2500);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(timer);
      controller.abort();
      connections.delete(socket);
    });
    let data = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      if (data.length + chunk.length > 1025) return socket.destroy();
      data = Buffer.concat([data, chunk]);
      const newline = data.indexOf(10);
      if (newline < 0) return;
      if (newline !== data.length - 1) return socket.destroy();
      socket.pause();
      respond(data.subarray(0, newline), controller.signal).then(
        (seal) => {
          if (!socket.destroyed) socket.end(seal.toString("hex") + "\n");
        },
        () => {
          if (!socket.destroyed) socket.end("denied\n");
        },
      );
    });
  });
  server.maxConnections = 16;
  server.listen(path);
  await once(server, "listening");
  return {
    path,
    async close() {
      const closed = once(server, "close");
      server.close();
      for (const socket of connections) socket.destroy();
      await closed;
    },
  };
}
