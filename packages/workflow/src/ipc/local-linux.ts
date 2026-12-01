import { dlopen, read } from "bun:ffi";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { LocalStream, type LocalEndpoint } from "./local-stream.ts";

/** Linux AF_UNIX endpoints with kernel credentials on both ends. */
export function linuxEndpoint(): LocalEndpoint {
  const { symbols: libc } = dlopen("libc.so.6", {
    socket: { args: ["i32", "i32", "i32"], returns: "i32" },
    bind: { args: ["i32", "ptr", "u32"], returns: "i32" },
    listen: { args: ["i32", "i32"], returns: "i32" },
    accept4: { args: ["i32", "ptr", "ptr", "i32"], returns: "i32" },
    connect: { args: ["i32", "ptr", "u32"], returns: "i32" },
    getsockopt: { args: ["i32", "i32", "i32", "ptr", "ptr"], returns: "i32" },
    recv: { args: ["i32", "ptr", "u64", "i32"], returns: "i64" },
    send: { args: ["i32", "ptr", "u64", "i32"], returns: "i64" },
    close: { args: ["i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  const uid = process.geteuid!();
  const AF_UNIX = 1;
  const SOCK_STREAM = 1;
  const socketFlags = 0x800 | 0x80000; // SOCK_NONBLOCK | SOCK_CLOEXEC
  const MSG_NOSIGNAL = 0x4000;
  const SOL_SOCKET = 1;
  const SO_PEERCRED = 17;

  function addressBytes(address: string): Buffer {
    const bytes = Buffer.from(address);
    if (!isAbsolute(address) || address.includes("\0") || bytes.length >= 108) {
      throw new Error("invalid local socket path");
    }
    const native = Buffer.alloc(2 + bytes.length + 1);
    new Uint16Array(native.buffer, native.byteOffset, 1)[0] = AF_UNIX;
    bytes.copy(native, 2);
    return native;
  }

  function checkPath(path: string, directory: boolean): void {
    const metadata = lstatSync(path);
    if (metadata.uid !== uid || (metadata.mode & 0o7777) !== (directory ? 0o700 : 0o600) ||
        !(directory ? metadata.isDirectory() : metadata.isSocket())) {
      throw new Error("local socket endpoint permissions could not be verified");
    }
  }

  function openSocket(): number {
    const fd = libc.socket(AF_UNIX, SOCK_STREAM | socketFlags, 0);
    if (fd < 0) throw new Error("local socket could not be opened");
    return fd;
  }

  function stream(fd: number): LocalStream {
    const credential = new Int32Array(3); // struct ucred: pid, uid, gid
    const size = new Uint32Array([credential.byteLength]);
    if (libc.getsockopt(fd, SOL_SOCKET, SO_PEERCRED, credential, size) !== 0 ||
        size[0] !== credential.byteLength || credential[0]! <= 0 || (credential[1]! >>> 0) !== uid) {
      throw new Error("local socket peer could not be verified");
    }
    return new LocalStream({ sameUser: true, user: String(uid), pid: credential[0]! }, {
      read(buffer) {
        const count = Number(libc.recv(fd, buffer, BigInt(buffer.length), 0));
        return count === 0 ? -1 : count < 0 ? ioError() : count;
      },
      write(buffer) {
        const count = Number(libc.send(fd, buffer, BigInt(buffer.length), MSG_NOSIGNAL));
        return count < 0 ? ioError() : count;
      },
      close() { libc.close(fd); },
    });
  }

  function ioError(): number {
    const error = libc.__errno_location();
    if (!error) return -1;
    const code = read.i32(error, 0);
    return code === 11 || code === 4 ? 0 : -1; // EAGAIN or EINTR
  }

  return {
    async connect(address) {
      const native = addressBytes(address);
      const directory = dirname(address);
      checkPath(directory, true);
      checkPath(address, false);
      const fd = openSocket();
      try {
        if (libc.connect(fd, native, native.length) !== 0) throw new Error("local socket could not connect");
        checkPath(directory, true);
        checkPath(address, false);
        return stream(fd);
      } catch (error) {
        libc.close(fd);
        throw error;
      }
    },
    listen(address, accept) {
      const native = addressBytes(address);
      const directory = dirname(address);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      checkPath(directory, true);
      const fd = openSocket();
      let bound = false;
      const removeSocket = () => {
        try { checkPath(address, false); unlinkSync(address); } catch { /* preserve any replacement */ }
      };
      try {
        if (libc.bind(fd, native, native.length) !== 0) throw new Error("local socket could not bind");
        bound = true;
        chmodSync(address, 0o600);
        checkPath(address, false);
        if (libc.listen(fd, 64) !== 0) throw new Error("local socket could not listen");
      } catch (error) {
        libc.close(fd);
        if (bound) removeSocket();
        throw error;
      }
      const timer = setInterval(() => {
        for (let i = 0; i < 16; i++) {
          const client = libc.accept4(fd, null, null, socketFlags);
          if (client < 0) break;
          try {
            checkPath(directory, true);
            checkPath(address, false);
            accept(stream(client));
          } catch {
            libc.close(client);
          }
        }
      }, 5);
      return () => { clearInterval(timer); libc.close(fd); removeSocket(); };
    },
  };
}
