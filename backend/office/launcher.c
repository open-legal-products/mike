// Linux backend image only. convert.ts has selected an unprivileged uid,
// emptied the environment and created the scratch directory HOME before
// starting this process, directly, through chroot into the image's jail, or
// through the image's setuid helper (as-parser.c), which has entered the jail
// and become the parser user for good.
// Usage: mike-soffice PROGRAM [ARGUMENT...]
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <seccomp.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static void fail(const char *step) {
    perror(step);
    exit(125);
}

static void allow(int ruleset, const char *path, __u64 access) {
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0) fail(path);
    const struct landlock_path_beneath_attr rule = {
        .parent_fd = fd, .allowed_access = access,
    };
    if (syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0))
        fail("office: landlock_add_rule");
    close(fd);
}

static void restrict_files(const char *home) {
    // Require ABI 3 (including TRUNCATE). Never silently reduce the policy
    // when the host kernel cannot provide it.
    const __u64 read = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
    const __u64 run = read | LANDLOCK_ACCESS_FS_EXECUTE;
    const __u64 work = read | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE |
        LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |
        LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |
        LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_REFER;
    const struct landlock_ruleset_attr rules = {
        .handled_access_fs = work | run | LANDLOCK_ACCESS_FS_MAKE_CHAR |
            LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO |
            LANDLOCK_ACCESS_FS_MAKE_SYM,
    };
    int fd = syscall(SYS_landlock_create_ruleset, &rules, sizeof(rules), 0);
    if (fd < 0) fail("office: landlock_create_ruleset");

    // Debian uses a merged /usr. The dynamic loader and the LibreOffice
    // scripts need these system trees. No reads from /app, /proc or shared /tmp.
    // Inside the jail the same paths name its own copies.
    allow(fd, "/usr/bin", run);
    allow(fd, "/usr/lib", run);
    allow(fd, "/usr/share", read);
    allow(fd, "/etc/fonts", read);
    allow(fd, "/etc/libreoffice", read);
    allow(fd, "/var/cache/fontconfig", read);
    allow(fd, "/etc/ld.so.cache", LANDLOCK_ACCESS_FS_READ_FILE);
    allow(fd, "/dev/urandom", LANDLOCK_ACCESS_FS_READ_FILE);
    allow(fd, "/dev/null", LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE);
    // LibreOffice's single-instance IPC always binds a per-profile Unix
    // socket here and unlinks it on restart/exit. The backend image keeps
    // temporary files in /var/tmp, outside this rule.
    allow(fd, "/tmp", LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_REMOVE_FILE);
    allow(fd, home, work);
    if (syscall(SYS_landlock_restrict_self, fd, 0)) fail("office: landlock_restrict_self");
    close(fd);
}

// HOME is this user's own private directory, or a workspace the backend
// shares with this user's group only: sticky, so neither can replace what
// the other made. Never a directory others can use, such as /tmp.
static int private_workspace(const char *home) {
    struct stat scratch;
    if (stat(home, &scratch) || !S_ISDIR(scratch.st_mode) || (scratch.st_mode & 007)) return 0;
    if (scratch.st_uid == geteuid()) return (scratch.st_mode & 070) == 0;
    return scratch.st_gid == getegid() && (scratch.st_mode & S_ISVTX);
}

static void restrict_network(void) {
    // LibreOffice uses local IPC. Deny network sockets regardless of port
    // or protocol, including asynchronous socket creation through io_uring.
    scmp_filter_ctx filter = seccomp_init(SCMP_ACT_ALLOW);
    if (!filter) fail("office: seccomp_init");
    if (seccomp_rule_add(filter, SCMP_ACT_ERRNO(EPERM), SCMP_SYS(socket), 1,
                         SCMP_A0(SCMP_CMP_NE, AF_UNIX)) < 0 ||
        seccomp_rule_add(filter, SCMP_ACT_ERRNO(EPERM), SCMP_SYS(io_uring_setup), 0) < 0 ||
        seccomp_load(filter) < 0)
        fail("office: seccomp");
    seccomp_release(filter);
}

int main(int argc, char **argv) {
    const char *home = getenv("HOME");
    if (argc < 2 || argv[1][0] != '/' || geteuid() == 0 || getegid() == 0 || !home || home[0] != '/' ||
        !private_workspace(home)) {
        fputs("office: expected an unprivileged user in a private workspace\n", stderr);
        return 125;
    }
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) fail("office: no_new_privs");
    restrict_files(home);
    restrict_network();
    execv(argv[1], argv + 1);
    fail("office: exec");
}
