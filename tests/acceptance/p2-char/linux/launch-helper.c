/*
 * Launch helper of the Linux characterization probe (plan task P2-CHAR-LNX).
 *
 * Compiled at run time by the pinned runtime's embedded C compiler. It includes no
 * header, so it builds without a system C toolchain; the system-call numbers are
 * x86-64's and the caller refuses every other architecture before loading it.
 *
 * afw_clone3_spawn creates a child with one clone3 call (namespace flags, optional
 * placement into the cgroup whose directory descriptor is given, and a process
 * handle written to pidfd_out). Between clone3 and execve the child runs only raw
 * system calls, which is safe in a copy of a multithreaded parent:
 *
 *   1. install stdin and stdout, keep the barrier on descriptor 3, and close every
 *      other descriptor except the ready pipe on descriptor 4;
 *   2. close the ready pipe: the launcher sees end-of-file and inspects the child
 *      from outside while it holds only descriptors 0..3;
 *   3. wait for one byte on the barrier (the launcher writes the id maps first);
 *   4. optionally create a cgroup namespace, after placement, inside the leaf;
 *   5. execute the target.
 *
 * Returns the child pid in the launcher, or minus the errno of clone3.
 */
long syscall(long number, ...);
int *__errno_location(void);

typedef unsigned long long afw_u64;

struct afw_clone_args {
  afw_u64 flags;
  afw_u64 pidfd;
  afw_u64 child_tid;
  afw_u64 parent_tid;
  afw_u64 exit_signal;
  afw_u64 stack;
  afw_u64 stack_size;
  afw_u64 tls;
  afw_u64 set_tid;
  afw_u64 set_tid_size;
  afw_u64 cgroup;
};

#define AFW_SYS_READ 0
#define AFW_SYS_CLOSE 3
#define AFW_SYS_DUP2 33
#define AFW_SYS_EXECVE 59
#define AFW_SYS_EXIT_GROUP 231
#define AFW_SYS_UNSHARE 272
#define AFW_SYS_CLONE3 435
#define AFW_SYS_CLOSE_RANGE 436
#define AFW_CLONE_NEWCGROUP 0x02000000L
#define AFW_SIGCHLD 17

long afw_clone3_spawn(afw_u64 flags, long long cgroup_fd, int stdin_fd, int stdout_fd, int barrier_fd,
                      int ready_fd, int newcgroup_after, const char *path, char *const *argv,
                      char *const *envp, int *pidfd_out)
{
  struct afw_clone_args args;
  char *bytes = (char *)&args;
  unsigned long i;
  long r;
  char b;

  for (i = 0; i < sizeof args; i++) bytes[i] = 0;
  args.flags = flags;
  args.pidfd = (afw_u64)(unsigned long)pidfd_out;
  args.exit_signal = AFW_SIGCHLD;
  if (cgroup_fd >= 0) args.cgroup = (afw_u64)cgroup_fd;

  r = syscall(AFW_SYS_CLONE3, &args, sizeof args);
  if (r == 0) {
    if (syscall(AFW_SYS_DUP2, stdin_fd, 0) < 0) syscall(AFW_SYS_EXIT_GROUP, 120);
    if (syscall(AFW_SYS_DUP2, stdout_fd, 1) < 0) syscall(AFW_SYS_EXIT_GROUP, 121);
    if (syscall(AFW_SYS_DUP2, barrier_fd, 3) < 0) syscall(AFW_SYS_EXIT_GROUP, 122);
    if (syscall(AFW_SYS_DUP2, ready_fd, 4) < 0) syscall(AFW_SYS_EXIT_GROUP, 123);
    if (syscall(AFW_SYS_CLOSE_RANGE, 5, ~0U, 0) < 0) syscall(AFW_SYS_EXIT_GROUP, 124);
    syscall(AFW_SYS_CLOSE, 4);
    if (syscall(AFW_SYS_READ, 3, &b, 1) != 1) syscall(AFW_SYS_EXIT_GROUP, 126);
    syscall(AFW_SYS_CLOSE, 3);
    if (newcgroup_after && syscall(AFW_SYS_UNSHARE, AFW_CLONE_NEWCGROUP) < 0) syscall(AFW_SYS_EXIT_GROUP, 127);
    syscall(AFW_SYS_EXECVE, path, argv, envp);
    syscall(AFW_SYS_EXIT_GROUP, 128);
  }
  if (r < 0) return -(long)(*__errno_location());
  return r;
}
