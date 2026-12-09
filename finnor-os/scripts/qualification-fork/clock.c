// Linux fixture clock shared by the loopback API, worker, provider and PostgreSQL.
// Monotonic clocks and timers continue to use the host clock.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static const int64_t *clock_millis;
static int (*host_clock_gettime)(clockid_t, struct timespec *);

__attribute__((constructor)) static void bind_fixture_clock(void) {
    host_clock_gettime = dlsym(RTLD_NEXT, "clock_gettime");
    if (!host_clock_gettime) _exit(123);
    const char *path = getenv("FINNOR_FORK_CLOCK_FILE");
    if (!path) _exit(120);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd == -1) _exit(121);
    void *mapping = mmap(NULL, sizeof(int64_t), PROT_READ, MAP_SHARED, fd, 0);
    close(fd);
    if (mapping == MAP_FAILED) _exit(122);
    clock_millis = mapping;
}

int clock_gettime(clockid_t kind, struct timespec *out) {
    if (clock_millis && (kind == CLOCK_REALTIME || kind == CLOCK_REALTIME_COARSE)) {
        int64_t ms = __atomic_load_n(clock_millis, __ATOMIC_ACQUIRE);
        out->tv_sec = ms / 1000;
        out->tv_nsec = (ms % 1000) * 1000000;
        return 0;
    }
    if (host_clock_gettime) return host_clock_gettime(kind, out);
    return syscall(SYS_clock_gettime, kind, out);
}

int gettimeofday(struct timeval *out, void *zone) {
    if (!clock_millis || zone) return syscall(SYS_gettimeofday, out, zone);
    int64_t ms = __atomic_load_n(clock_millis, __ATOMIC_ACQUIRE);
    out->tv_sec = ms / 1000;
    out->tv_usec = (ms % 1000) * 1000;
    return 0;
}

time_t time(time_t *out) {
    struct timespec now;
    if (clock_gettime(CLOCK_REALTIME, &now) != 0) return (time_t) -1;
    if (out) *out = now.tv_sec;
    return now.tv_sec;
}
