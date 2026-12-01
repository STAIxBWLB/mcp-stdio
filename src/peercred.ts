interface PeerCredentials {
  uid(fd: number): number | undefined;
  close(): void;
}

export async function openPeerCredentials(): Promise<PeerCredentials> {
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  if (process.platform === "darwin") {
    const library = dlopen("/usr/lib/libSystem.B.dylib", {
      getpeereid: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    });
    return {
      uid(fd) {
        const uid = new Uint32Array(1), gid = new Uint32Array(1);
        if (library.symbols.getpeereid(fd, ptr(uid), ptr(gid)) === 0) return uid[0];
      },
      close: () => library.close(),
    };
  }
  if (process.platform === "linux") {
    const library = dlopen("libc.so.6", {
      getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    });
    // Linux ucred contains pid_t, uid_t and gid_t, each 32 bits.
    const SOL_SOCKET = 1, SO_PEERCRED = 17;
    return {
      uid(fd) {
        const credential = new Uint32Array(3), size = new Uint32Array([credential.byteLength]);
        if (library.symbols.getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ptr(credential), ptr(size)) === 0 &&
            size[0] === credential.byteLength) return credential[1];
      },
      close: () => library.close(),
    };
  }
  throw new Error(`Peer credentials are unavailable on ${process.platform}. Use stdio or run the socket server on macOS or Linux.`);
}
