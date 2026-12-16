// Linux backend image only (backend/Dockerfile). The API and worker run as
// mike-backend, not root. Documents are parsed and converted as mike-parser,
// so they cannot read the backend's secrets from /proc or signal it. Only
// this step needs privilege: it is setuid root and only mike-backend's group
// may run it.
//
// It becomes mike-parser, keeps no group, capability or way back to root,
// sets no_new_privs, and only then acts on its request: run the parser, or
// LibreOffice inside the image's jail through the jail's copy of the Office
// launcher (backend/office/launcher.c, which adds Landlock and seccomp; fixed
// paths), or kill or clean up after them. The only things it does as root
// are entering the jail with chroot, making the jail's /dev/null and
// /dev/urandom when the image has none, and opening the jail's /tmp: fixed
// paths that only root can change. The environment is cut to a fixed list of names. Any failure exits
// 125 before anything runs, and the backend reports the parser or converter
// unavailable.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <linux/capability.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

// mike-parser's user and group. The image sets EXTRACTION_USER_ID to match.
#define PARSER_ID 10001

static const char NODE[] = "/usr/local/bin/node";
static const char PARSER[] = "/app/dist/lib/extraction/process.js";
// The jail the image builds, and LibreOffice's program inside it
// (sofficeJail and JAIL_BINARY in src/lib/convert.ts).
static const char JAIL[] = "/opt/mike-soffice-jail";
static const char JAIL_TMP[] = "/opt/mike-soffice-jail/tmp";
static const char OFFICE_DIRECTORY[] = "/usr/lib/libreoffice/program";
static const char OFFICE[] = "/usr/lib/libreoffice/program/soffice.bin";
// The jail's copy of the Office launcher (MIKE_OFFICE_LAUNCHER in the image).
static const char LAUNCHER[] = "/usr/local/bin/mike-soffice";

// What isolated.ts and convert.ts give their children, and the descriptor of
// the parser's IPC channel, which Node adds. glibc removes TMPDIR,
// LD_LIBRARY_PATH and the malloc settings from a setuid program's
// environment before main, so environment() sets those itself.
static const char *const ENVIRONMENT[] = {
    "PATH", "LANG", "LC_ALL", "TZ", "HOME", "USERPROFILE", "TMP", "TEMP",
    "SOFFICE_BINARY_PATH", "LIBREOFFICE_BINARY_PATH", "LIBRE_OFFICE_EXE", "MIKE_OFFICE_LAUNCHER",
    "MIKE_EXTRACTION_PARSER", "NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE", NULL,
};

// Deeper than any LibreOffice profile; what lies below stays, and the backend reports it.
#define MAX_DEPTH 64
// Longer than any conversion is allowed to run (ABANDONED_SOCKET_AGE_MS in convert.ts).
#define ABANDONED_SOCKET_AGE_S (15 * 60)

static _Noreturn void fail(const char *what, int error) {
    if (error) fprintf(stderr, "mike-as-parser: %s: %s\n", what, strerror(error));
    else fprintf(stderr, "mike-as-parser: %s\n", what);
    _exit(125);
}

static void require_root(void) {
    if (geteuid() != 0) {
        fail(prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) == 1
                 ? "the container runs with no-new-privileges, so this setuid helper has no privilege"
                 : "not running as root: the image may be mounted nosuid, or the helper is not setuid root",
             0);
    }
}

// The device nodes LibreOffice needs in the jail. A builder without CAP_MKNOD
// (Vercel's, any rootless one) cannot make them, so the image may lack them:
// make what is missing, as root, in the jail's own /dev (fixed names, modes
// and numbers), and refuse anything else in their place. Runs inside the jail.
static const struct { const char *name; mode_t mode; unsigned minor; } DEVICES[] = {
    {"null", 0666, 3}, {"urandom", 0444, 9},
};

static int is_device(int dev, const char *name, unsigned minor) {
    struct stat status;
    return !fstatat(dev, name, &status, AT_SYMLINK_NOFOLLOW) && S_ISCHR(status.st_mode) &&
           major(status.st_rdev) == 1 && minor(status.st_rdev) == minor;
}

static void jail_devices(void) {
    int dev = open("/dev", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    struct stat status;
    if (dev < 0 || fstat(dev, &status)) fail("the jail's /dev", errno);
    if (status.st_uid != 0 || (status.st_mode & 022)) fail("the jail's /dev is not a directory that only root can write", 0);
    for (size_t i = 0; i < sizeof DEVICES / sizeof *DEVICES; i++) {
        if (is_device(dev, DEVICES[i].name, DEVICES[i].minor)) continue;
        // Another conversion may make the same node at the same time.
        if (mknodat(dev, DEVICES[i].name, S_IFCHR | DEVICES[i].mode, makedev(1, DEVICES[i].minor)) && errno != EEXIST)
            fail("cannot make a device node in the jail (CAP_MKNOD removed?)", errno);
        if (!is_device(dev, DEVICES[i].name, DEVICES[i].minor) || fchmodat(dev, DEVICES[i].name, DEVICES[i].mode, 0))
            fail("the jail has something other than the expected device node in /dev", 0);
    }
    close(dev);
}

// Confines what runs next to the jail. Root owns the jail and everything on
// the way to it, so no other user can swap it for something else.
static void enter_jail(void) {
    struct stat status;
    if (lstat(JAIL, &status)) fail(JAIL, errno);
    if (!S_ISDIR(status.st_mode) || status.st_uid != 0 || (status.st_mode & 022))
        fail("the jail is not a directory that only root can write", 0);
    if (chroot(JAIL)) fail("cannot confine LibreOffice to its jail (CAP_SYS_CHROOT removed?)", errno);
    if (chdir("/")) fail("chdir into the jail", errno);
    jail_devices();
}

static void become_parser(void) {
    if (setgroups(0, NULL)) fail("cannot drop supplementary groups (CAP_SETGID removed?)", errno);
    if (setresgid(PARSER_ID, PARSER_ID, PARSER_ID)) fail("cannot switch group (CAP_SETGID removed?)", errno);
    if (setresuid(PARSER_ID, PARSER_ID, PARSER_ID)) fail("cannot switch user (CAP_SETUID removed?)", errno);

    uid_t ruid, euid, suid;
    gid_t rgid, egid, sgid;
    if (getresuid(&ruid, &euid, &suid) || getresgid(&rgid, &egid, &sgid) ||
        ruid != PARSER_ID || euid != PARSER_ID || suid != PARSER_ID ||
        rgid != PARSER_ID || egid != PARSER_ID || sgid != PARSER_ID || getgroups(0, NULL) != 0)
        fail("the switch to the parser user did not take effect", 0);
    struct __user_cap_header_struct header = {_LINUX_CAPABILITY_VERSION_3, 0};
    struct __user_cap_data_struct caps[_LINUX_CAPABILITY_U32S_3];
    if (syscall(SYS_capget, &header, caps)) fail("capget", errno);
    for (int i = 0; i < _LINUX_CAPABILITY_U32S_3; i++)
        if (caps[i].effective || caps[i].permitted || caps[i].inheritable)
            fail("capabilities remain after the switch", 0);
    if (setuid(0) == 0) fail("root can be regained after the switch", 0);
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) fail("no_new_privs", errno);
}

static long number(const char *text, long low, long high) {
    size_t length = strlen(text);
    if (length == 0 || length > 10 || strspn(text, "0123456789") != length) fail("expected a number", 0);
    long value = strtol(text, NULL, 10);
    if (value < low || value > high) fail("number out of range", 0);
    return value;
}

static char **environment(int office) {
    static char *kept[sizeof ENVIRONMENT / sizeof *ENVIRONMENT + 4];
    static char tmpdir[PATH_MAX + sizeof "TMPDIR="];
    static char library[sizeof OFFICE_DIRECTORY + sizeof "LD_LIBRARY_PATH="];
    size_t count = 0;
    for (const char *const *name = ENVIRONMENT; *name; name++) {
        size_t length = strlen(*name);
        for (char **entry = environ; *entry; entry++) {
            if (strncmp(*entry, *name, length) == 0 && (*entry)[length] == '=') {
                kept[count++] = *entry;
                break;
            }
        }
    }
    // Both callers set TMP, TEMP and TMPDIR to the same scratch directory.
    const char *tmp = getenv("TMP");
    if (tmp && snprintf(tmpdir, sizeof tmpdir, "TMPDIR=%s", tmp) < (int)sizeof tmpdir) kept[count++] = tmpdir;
    // As isolated.ts and convert.ts set it: glibc arenas would exhaust RLIMIT_AS.
    kept[count++] = "MALLOC_ARENA_MAX=2";
    // soffice.bin needs only its library path; the soffice script needs /proc.
    if (office) {
        snprintf(library, sizeof library, "LD_LIBRARY_PATH=%s", OFFICE_DIRECTORY);
        kept[count++] = library;
    }
    kept[count] = NULL;
    return kept;
}

// Opens a directory below `parent` without following a link. A directory of
// this user's that it cannot use (a parser may leave one 0500) is made usable
// first. This runs as the parser user, so a link swapped in meanwhile could
// only lead to that user's own files.
static int open_directory(int parent, const char *name) {
    const int flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
    struct stat status;
    int child = openat(parent, name, flags);
    if (child < 0 && errno == EACCES && !fstatat(parent, name, &status, AT_SYMLINK_NOFOLLOW) &&
        S_ISDIR(status.st_mode) && status.st_uid == PARSER_ID) {
        fchmodat(parent, name, (status.st_mode | 0700) & 07777, 0);
        child = openat(parent, name, flags);
    }
    if (child >= 0 && !fstat(child, &status) && status.st_uid == PARSER_ID && (status.st_mode & 0700) != 0700)
        fchmod(child, (status.st_mode | 0700) & 07777);
    return child;
}

// Removes what this user may remove below an open directory, through
// descriptors: links are removed, never followed, and the walk stays on one
// file system. What it may not remove (the backend's own entries in a sticky
// directory) stays for the backend.
static void clear(int directory, dev_t device, int depth) {
    DIR *entries = fdopendir(directory);
    if (!entries) {
        close(directory);
        return;
    }
    int parent = dirfd(entries);
    struct dirent *entry;
    while ((entry = readdir(entries))) {
        const char *name = entry->d_name;
        struct stat status;
        if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) continue;
        if (fstatat(parent, name, &status, AT_SYMLINK_NOFOLLOW)) continue;
        if (!S_ISDIR(status.st_mode)) {
            unlinkat(parent, name, 0);
            continue;
        }
        if (status.st_dev != device || depth >= MAX_DEPTH) continue;
        int child = open_directory(parent, name);
        if (child >= 0) clear(child, device, depth + 1);
        unlinkat(parent, name, AT_REMOVEDIR);
    }
    closedir(entries);
}

// LibreOffice puts a socket straight into the jail's /tmp, whatever TMPDIR
// says, and a killed one leaves it there. Neither the backend nor the parser
// user may list that directory, so root opens it; only the parser user's own
// old sockets are removed, and no name is printed.
static void sweep(int directory) {
    DIR *entries = fdopendir(directory);
    if (!entries) fail("sweep", errno);
    time_t now = time(NULL);
    struct dirent *entry;
    while ((entry = readdir(entries))) {
        struct stat status;
        if (strncmp(entry->d_name, "OSL_PIPE_", 9) != 0) continue;
        if (fstatat(dirfd(entries), entry->d_name, &status, AT_SYMLINK_NOFOLLOW)) continue;
        if (!S_ISSOCK(status.st_mode) || status.st_uid != PARSER_ID) continue;
        if (now - status.st_mtime > ABANDONED_SOCKET_AGE_S) unlinkat(dirfd(entries), entry->d_name, 0);
    }
    closedir(entries);
}

int main(int argc, char **argv) {
    if (argc < 2) fail("usage: check | parser MiB | soffice ARG... | kill PID | remove PATH | sweep", 0);
    const char *request = argv[1];
    require_root();
    // Nothing the caller opened may cross into the jail or the parser user,
    // except the parser's IPC channel, fd 3.
    closefrom(strcmp(request, "parser") == 0 ? 4 : 3);

    if (strcmp(request, "check") == 0 && argc == 2) {
        // The same steps as soffice, which needs the most.
        enter_jail();
        become_parser();
        if (access(LAUNCHER, X_OK)) fail("the jail has no Office launcher", errno);
        printf("%d\n", PARSER_ID);
        return 0;
    }
    if (strcmp(request, "soffice") == 0) {
        enter_jail();
        become_parser();
        // The launcher applies Landlock and seccomp, then starts LibreOffice:
        // LAUNCHER OFFICE ARG... in place of the request's "soffice ARG...".
        char **args = calloc((size_t)argc + 1, sizeof *args);
        if (!args) fail("calloc", errno);
        args[0] = (char *)LAUNCHER;
        args[1] = (char *)OFFICE;
        for (int i = 2; i < argc; i++) args[i] = argv[i];
        execve(LAUNCHER, args, environment(1));
        fail(LAUNCHER, errno);
    }
    if (strcmp(request, "sweep") == 0 && argc == 2) {
        int directory = open(JAIL_TMP, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (directory < 0) fail(JAIL_TMP, errno);
        become_parser();
        sweep(directory);
        return 0;
    }

    become_parser();
    if (strcmp(request, "kill") == 0 && argc == 3) {
        // The whole process group: the parser's LibreOffice children too.
        if (kill(-(pid_t)number(argv[2], 2, INT_MAX), SIGKILL) && errno != ESRCH) fail("kill", errno);
        return 0;
    }
    if (strcmp(request, "remove") == 0 && argc == 3 && argv[2][0] == '/') {
        // Only what the parser user may remove goes; the backend removes the
        // rest, and reports what is left.
        int workspace = open(argv[2], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        struct stat status;
        if (workspace < 0 || fstat(workspace, &status)) fail(argv[2], errno);
        clear(workspace, status.st_dev, 0);
        return 0;
    }
    if (strcmp(request, "parser") == 0 && argc == 3) {
        char heap[32];
        snprintf(heap, sizeof heap, "--max-old-space-size=%ld", number(argv[2], 1, 65536));
        // Mirrors extractionCommand in isolated.ts.
        char *const args[] = {(char *)NODE, "--disable-wasm-trap-handler", heap, (char *)PARSER, NULL};
        execve(NODE, args, environment(0));
        fail(NODE, errno);
    }
    fail("unknown request", 0);
}
