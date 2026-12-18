#include <inttypes.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>

/* Read macOS process and reaped-child CPU counters in nanoseconds. */
int main(int argc, char **argv) {
  mach_timebase_info_data_t clock;
  if (mach_timebase_info(&clock) != KERN_SUCCESS) return 1;
  for (int index = 1; index < argc; index++) {
    int pid = atoi(argv[index]);
    struct rusage_info_v4 counters;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&counters) == 0) {
      printf("%d %" PRIu64 " %" PRIu64 "\n", pid,
        (uint64_t)((__uint128_t)(counters.ri_user_time + counters.ri_system_time) * clock.numer / clock.denom),
        (uint64_t)((__uint128_t)(counters.ri_child_user_time + counters.ri_child_system_time) * clock.numer / clock.denom));
    }
  }
  return 0;
}
