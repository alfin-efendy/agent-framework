import { CString, dlopen, ptr, read, type Pointer } from "bun:ffi";
import { LocalStream, type LocalEndpoint, type LocalPrincipal } from "./local-stream.ts";

const INVALID_HANDLE = 0xffffffffffffffffn;
const PIPE_NOWAIT = 1;
const PIPE_REJECT_REMOTE_CLIENTS = 8;
const FILE_FLAG_FIRST_PIPE_INSTANCE = 0x80000;
const ERROR_PIPE_BUSY = 231;
const ERROR_NO_DATA = 232;
const ERROR_PIPE_CONNECTED = 535;
const ERROR_PIPE_LISTENING = 536;
const PIPE_ACCESS_DUPLEX = 3;
const PIPE_BUFFER = 64 * 1024;
const PIPE_FULL_ACCESS = 0x1f01ff;

/** Win32 local named pipes with an explicit protected owner-only DACL. */
export function windowsEndpoint(): LocalEndpoint {
  if (process.arch !== "x64" && process.arch !== "arm64") throw new Error("unsupported Windows pipe ABI");
  const { symbols: kernel } = dlopen("kernel32.dll", {
    CreateNamedPipeW: { args: ["ptr", "u32", "u32", "u32", "u32", "u32", "u32", "ptr"], returns: "u64" },
    ConnectNamedPipe: { args: ["u64", "ptr"], returns: "i32" },
    DisconnectNamedPipe: { args: ["u64"], returns: "i32" },
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
    SetNamedPipeHandleState: { args: ["u64", "ptr", "ptr", "ptr"], returns: "i32" },
    GetNamedPipeClientProcessId: { args: ["u64", "ptr"], returns: "i32" },
    GetNamedPipeServerProcessId: { args: ["u64", "ptr"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    LocalFree: { args: ["ptr"], returns: "ptr" },
    GetLastError: { args: [], returns: "u32" },
    PeekNamedPipe: { args: ["u64", "ptr", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
    ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    WriteFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
  });
  const { symbols: security } = dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    ConvertSidToStringSidA: { args: ["ptr", "ptr"], returns: "i32" },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    GetSecurityInfo: { args: ["u64", "u32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    GetAce: { args: ["ptr", "u32", "ptr"], returns: "i32" },
    EqualSid: { args: ["ptr", "ptr"], returns: "i32" },
  });
  const pointerAt = (buffer: Uint8Array) => read.ptr(ptr(buffer), 0) as Pointer;
  const wide = (text: string) => Buffer.from(text + "\0", "utf16le");
  const processQueryLimitedInformation = 0x1000;
  const tokenQuery = 8;
  const tokenUser = 1;

  function getProcessUser(pid: number): Uint8Array {
    const processHandle = kernel.OpenProcess(processQueryLimitedInformation, 0, pid);
    if (!processHandle) throw new Error("local pipe peer process is unavailable");
    const token = new BigUint64Array(1);
    try {
      if (!security.OpenProcessToken(processHandle, tokenQuery, token)) {
        throw new Error("local pipe peer token is unavailable");
      }
      const needed = new Uint32Array(1);
      security.GetTokenInformation(token[0]!, tokenUser, null, 0, needed);
      if (!needed[0] || needed[0] > 1024) throw new Error("invalid local pipe peer token");
      const info = new Uint8Array(needed[0]);
      if (!security.GetTokenInformation(token[0]!, tokenUser, info, info.length, needed)) {
        throw new Error("local pipe peer SID is unavailable");
      }
      return info;
    } finally {
      if (token[0]) kernel.CloseHandle(token[0]);
      kernel.CloseHandle(processHandle);
    }
  }

  const selfUser = getProcessUser(process.pid);
  const localSid = pointerAt(selfUser);
  const sidTextPointer = new Uint8Array(8);
  if (!security.ConvertSidToStringSidA(localSid, sidTextPointer)) throw new Error("local user SID unavailable");
  const sidText = pointerAt(sidTextPointer);
  const user = String(new CString(sidText));
  kernel.LocalFree(sidText);

  function checkedName(address: string): Buffer {
    if (!/^\\\\\.\\pipe\\[a-zA-Z0-9_-]{1,128}$/.test(address)) throw new Error("invalid local pipe name");
    return wide(address);
  }

  function checkPeer(handle: bigint, server: boolean): LocalPrincipal {
    const pid = new Uint32Array(1);
    const lookup = server ? kernel.GetNamedPipeClientProcessId : kernel.GetNamedPipeServerProcessId;
    if (!lookup(handle, pid) || !pid[0]) throw new Error("local pipe peer is unavailable");
    const peer = getProcessUser(pid[0]);
    if (!security.EqualSid(pointerAt(selfUser), pointerAt(peer))) {
      throw new Error("local pipe peer could not be verified");
    }
    return { sameUser: true, pid: pid[0], user };
  }

  function checkPipeOwnership(handle: bigint): void {
    const owner = new Uint8Array(8);
    const dacl = new Uint8Array(8);
    const descriptor = new Uint8Array(8);
    // SE_FILE_OBJECT; OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION.
    if (security.GetSecurityInfo(handle, 1, 5, owner, null, dacl, null, descriptor) !== 0) {
      throw new Error("local pipe security descriptor is unavailable");
    }
    try {
      const ownerSid = pointerAt(owner);
      const acl = pointerAt(dacl);
      const ace = new Uint8Array(8);
      if (!ownerSid || !acl || !security.EqualSid(ownerSid, pointerAt(selfUser)) ||
          read.u16(acl, 4) !== 1 || !security.GetAce(acl, 0, ace)) {
        throw new Error("local pipe access is not owner-only");
      }
      const entry = pointerAt(ace);
      // One ACCESS_ALLOWED_ACE, no inheritance flags, full control for the owner.
      if (!entry || read.u16(entry, 0) !== 0 || read.u32(entry, 4) !== PIPE_FULL_ACCESS ||
          !security.EqualSid((entry + 8) as Pointer, ownerSid)) {
        throw new Error("local pipe access is not owner-only");
      }
    } finally {
      kernel.LocalFree(pointerAt(descriptor));
    }
  }

  function stream(handle: bigint, peer: LocalPrincipal): LocalStream {
    const count = new Uint32Array(1);
    return new LocalStream(peer, {
      read(buffer) {
        if (!kernel.PeekNamedPipe(handle, null, 0, null, count, null)) return -1;
        if (count[0] === 0) return 0;
        return kernel.ReadFile(handle, buffer, Math.min(buffer.length, count[0]!), count, null) ? count[0]! : -1;
      },
      write(buffer) {
        return kernel.WriteFile(handle, buffer, Math.min(buffer.length, PIPE_BUFFER), count, null)
          ? count[0]! : kernel.GetLastError() === ERROR_NO_DATA ? 0 : -1;
      },
      close() { kernel.CloseHandle(handle); },
    });
  }

  return {
    async connect(address) {
      const name = checkedName(address);
      const deadline = Date.now() + 2_000;
      let handle: bigint;
      for (;;) {
        // Read access, write data/attributes, and SECURITY_IDENTIFICATION (no impersonation).
        handle = kernel.CreateFileW(name, 0x12018b, 0, null, 3, 0x110000, 0n);
        if (handle !== INVALID_HANDLE) break;
        if (kernel.GetLastError() !== ERROR_PIPE_BUSY || Date.now() >= deadline) {
          throw new Error("local pipe could not connect");
        }
        await Bun.sleep(10);
      }
      try {
        checkPipeOwnership(handle);
        const peer = checkPeer(handle, false);
        if (!kernel.SetNamedPipeHandleState(handle, new Uint32Array([PIPE_NOWAIT]), null, null)) {
          throw new Error("local pipe could not enter nonblocking mode");
        }
        return stream(handle, peer);
      } catch (error) {
        kernel.CloseHandle(handle);
        throw error;
      }
    },
    listen(address, accept) {
      const name = checkedName(address);
      const descriptor = new Uint8Array(8);
      // Set the owner and a protected DACL granting access only to that SID.
      if (!security.ConvertStringSecurityDescriptorToSecurityDescriptorW(
        wide("O:" + user + "D:P(A;;GA;;;" + user + ")"), 1, descriptor, null,
      )) throw new Error("local pipe security descriptor could not be created");
      const descriptorPointer = pointerAt(descriptor);
      const attributes = new Uint8Array(24); // SECURITY_ATTRIBUTES, 64-bit ABI
      const view = new DataView(attributes.buffer);
      view.setUint32(0, attributes.length, true);
      view.setBigUint64(8, BigInt(descriptorPointer), true);
      const create = (first: boolean) => kernel.CreateNamedPipeW(name,
        PIPE_ACCESS_DUPLEX | (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
        PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS, 255, PIPE_BUFFER, PIPE_BUFFER, 0, attributes);

      let waiting = create(true);
      if (waiting === INVALID_HANDLE) {
        kernel.LocalFree(descriptorPointer);
        throw new Error("owner-only local pipe could not be created");
      }
      const timer = setInterval(() => {
        if (waiting === INVALID_HANDLE) {
          waiting = create(false);
          if (waiting === INVALID_HANDLE) return;
        }
        if (!kernel.ConnectNamedPipe(waiting, null)) {
          const code = kernel.GetLastError();
          if (code === ERROR_PIPE_LISTENING) return;
          if (code !== ERROR_PIPE_CONNECTED) {
            kernel.DisconnectNamedPipe(waiting);
            return;
          }
        }
        const connected = waiting;
        waiting = create(false);
        try {
          checkPipeOwnership(connected);
          accept(stream(connected, checkPeer(connected, true)));
        } catch {
          kernel.CloseHandle(connected);
        }
      }, 5);
      return () => {
        clearInterval(timer);
        if (waiting !== INVALID_HANDLE) kernel.CloseHandle(waiting);
        kernel.LocalFree(descriptorPointer);
      };
    },
  };
}
