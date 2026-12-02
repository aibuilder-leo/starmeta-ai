/* Synthetic same-user process and private bootstrap name only; never prints process contents. */
#include <errno.h>
#include <libproc.h>
#include <mach/mach.h>
#include <servers/bootstrap.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc < 3) return 2;
  if (strcmp(argv[1], "serve") == 0) {
    mach_port_t port = MACH_PORT_NULL;
    mach_port_allocate(mach_task_self(), MACH_PORT_RIGHT_RECEIVE, &port);
    mach_port_insert_right(mach_task_self(), port, port, MACH_MSG_TYPE_MAKE_SEND);
    kern_return_t registered = bootstrap_register(bootstrap_port, argv[2], port);
    printf("{\"registered\":%d}\n", registered);
    fflush(stdout);
    sleep(60);
    return 0;
  }
  if (argc != 4) return 2;
  pid_t pid = atoi(argv[2]);
  struct proc_bsdinfo info;
  errno = 0;
  int info_bytes = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info));
  int info_errno = errno;
  mach_port_t task = MACH_PORT_NULL;
  kern_return_t task_status = task_name_for_pid(mach_task_self(), pid, &task);
  mach_port_t self_control = MACH_PORT_NULL;
  /* Self is a positive control for trap 45 without requesting a peer's control port. */
  kern_return_t self_control_status = task_for_pid(mach_task_self(), getpid(), &self_control);
  mach_port_t service = MACH_PORT_NULL;
  kern_return_t lookup_status = bootstrap_look_up(bootstrap_port, argv[3], &service);
  printf("{\"infoBytes\":%d,\"infoErrno\":%d,\"taskStatus\":%d,\"selfControlStatus\":%d,\"lookupStatus\":%d}\n", info_bytes, info_errno, task_status, self_control_status, lookup_status);
  return 0;
}
