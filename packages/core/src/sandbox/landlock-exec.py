"""Starts a program inside a Landlock sandbox (Linux >= 5.13, no root needed).

Usage: python3 -I landlock-exec.py <policy.json> <program> [arguments ...]
       python3 -I landlock-exec.py --probe        -> prints the Landlock ABI version (0 = unavailable)

The policy lists folders the program may change (readWrite) or only read (readOnly), and TCP ports it must not
connect to (deniedPorts). Everything else on disk is invisible to the program and all its children; it can neither
signal nor trace processes outside the sandbox. Fails closed: when the sandbox cannot be set up, nothing runs.
"""
import ctypes
import json
import os
import platform
import stat
import sys

SYSCALLS = {"x86_64": (444, 445, 446), "aarch64": (444, 445, 446), "arm64": (444, 445, 446)}

EXECUTE, WRITE_FILE, READ_FILE, READ_DIR = 1 << 0, 1 << 1, 1 << 2, 1 << 3
REMOVE_DIR, REMOVE_FILE, MAKE_CHAR, MAKE_DIR = 1 << 4, 1 << 5, 1 << 6, 1 << 7
MAKE_REG, MAKE_SOCK, MAKE_FIFO, MAKE_BLOCK, MAKE_SYM = 1 << 8, 1 << 9, 1 << 10, 1 << 11, 1 << 12
REFER, TRUNCATE, IOCTL_DEV = 1 << 13, 1 << 14, 1 << 15
CONNECT_TCP = 1 << 1
SCOPE_ABSTRACT_UNIX_SOCKET, SCOPE_SIGNAL = 1 << 0, 1 << 1
RULE_PATH_BENEATH, RULE_NET_PORT = 1, 2
PR_SET_NO_NEW_PRIVS = 38
O_PATH = 0o10000000


class RulesetAttr(ctypes.Structure):
    _fields_ = [("handled_access_fs", ctypes.c_uint64), ("handled_access_net", ctypes.c_uint64), ("scoped", ctypes.c_uint64)]


class PathBeneathAttr(ctypes.Structure):
    _pack_ = 1
    _fields_ = [("allowed_access", ctypes.c_uint64), ("parent_fd", ctypes.c_int32)]


class NetPortAttr(ctypes.Structure):
    _fields_ = [("allowed_access", ctypes.c_uint64), ("port", ctypes.c_uint64)]


libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long


def fail(message):
    sys.stderr.write("Harnold-Sandbox: %s\n" % message)
    sys.exit(126)


def landlock_abi():
    numbers = SYSCALLS.get(platform.machine())
    if not numbers:
        return 0, None
    version = libc.syscall(numbers[0], None, ctypes.c_size_t(0), ctypes.c_uint32(1))
    return (version if version > 0 else 0), numbers


def fs_rights(abi):
    rights = (1 << 13) - 1
    if abi >= 2:
        rights |= REFER
    if abi >= 3:
        rights |= TRUNCATE
    if abi >= 5:
        rights |= IOCTL_DEV
    return rights


def main():
    if len(sys.argv) == 2 and sys.argv[1] == "--probe":
        print(landlock_abi()[0])
        return
    if len(sys.argv) < 3:
        fail("usage: landlock-exec.py <policy.json> <program> [arguments ...]")
    with open(sys.argv[1], encoding="utf-8") as policy_file:
        policy = json.load(policy_file)
    program, arguments = sys.argv[2], sys.argv[2:]

    abi, numbers = landlock_abi()
    if abi < 1:
        fail("Landlock is not available on this system")
    create_ruleset, add_rule, restrict_self = numbers

    handled_fs = fs_rights(abi)
    read_only = EXECUTE | READ_FILE | READ_DIR
    file_only = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV
    denied_ports = set(int(port) for port in policy.get("deniedPorts", []))
    restrict_net = abi >= 4 and bool(denied_ports)
    attr = RulesetAttr(handled_fs, CONNECT_TCP if restrict_net else 0, (SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL) if abi >= 6 else 0)
    attr_size = 24 if abi >= 6 else (16 if abi >= 4 else 8)
    ruleset_fd = libc.syscall(create_ruleset, ctypes.byref(attr), ctypes.c_size_t(attr_size), ctypes.c_uint32(0))
    if ruleset_fd < 0:
        fail("landlock_create_ruleset failed: %s" % os.strerror(ctypes.get_errno()))

    def allow_path(folder, rights):
        try:
            path_fd = os.open(folder, O_PATH | os.O_CLOEXEC)
        except OSError:
            return  # missing paths are simply not reachable
        try:
            if not stat.S_ISDIR(os.fstat(path_fd).st_mode):
                rights &= file_only
            rule = PathBeneathAttr(rights & handled_fs, path_fd)
            if libc.syscall(add_rule, ctypes.c_int(ruleset_fd), ctypes.c_int(RULE_PATH_BENEATH), ctypes.byref(rule), ctypes.c_uint32(0)) < 0:
                fail("landlock_add_rule(%s) failed: %s" % (folder, os.strerror(ctypes.get_errno())))
        finally:
            os.close(path_fd)

    for folder in policy.get("readOnly", []):
        allow_path(folder, read_only)
    for folder in policy.get("readWrite", []):
        allow_path(folder, handled_fs)

    if restrict_net:
        # Landlock only knows allow rules: every port but the denied ones.
        rule = NetPortAttr(CONNECT_TCP, 0)
        for port in range(0, 65536):
            if port in denied_ports:
                continue
            rule.port = port
            if libc.syscall(add_rule, ctypes.c_int(ruleset_fd), ctypes.c_int(RULE_NET_PORT), ctypes.byref(rule), ctypes.c_uint32(0)) < 0:
                fail("landlock_add_rule(port) failed: %s" % os.strerror(ctypes.get_errno()))

    if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        fail("prctl(NO_NEW_PRIVS) failed")
    if libc.syscall(restrict_self, ctypes.c_int(ruleset_fd), ctypes.c_uint32(0)) < 0:
        fail("landlock_restrict_self failed: %s" % os.strerror(ctypes.get_errno()))
    os.close(ruleset_fd)
    try:
        os.execvp(program, arguments)
    except OSError as exec_error:
        fail("%s: %s" % (program, exec_error.strerror))


main()
