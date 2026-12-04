"""Give the pinned Phusion init a truthful, fail-closed graceful SIGTERM exit.

Applied only during the reviewed Overleaf image build. A normal Docker stop
may return zero *only* after all required Web flush hooks, checked runit
service stops, post hooks, and residual process cleanup succeed. No change
to the deployment journal guard.
"""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import stat
import tempfile

ORIGINAL_SHA256 = '3abdf6c8fe71746b7f509a76b5bf8173a9aa66f54e18e4d1a372a5deb744927e'


def transform(raw: bytes) -> bytes:
    if hashlib.sha256(raw).hexdigest() != ORIGINAL_SHA256:
        raise ValueError('unreviewed Phusion my_init source; review upstream changes')
    text = raw.decode()

    def one(old: str, new: str) -> None:
        nonlocal text
        if text.count(old) != 1:
            raise ValueError('unexpected pinned init source shape')
        text = text.replace(old, new, 1)

    one(
        'class AlarmException(Exception):\n    pass\n',
        '''class AlarmException(Exception):
    pass


class ShutdownRequested(KeyboardInterrupt):
    """Expected ordinary Docker SIGTERM, not a generic init abort."""


REQUIRED_SHUTDOWN_HOOKS = {
    "00_close_site", "01_flush_document_updater", "02_flush_project_history"
}
shutdown_completed = False
shutdown_failed = False
''',
    )
    one(
        '    raise KeyboardInterrupt(signame)\n',
        '''    if signame == "SIGTERM":
        raise ShutdownRequested(signame)
    raise KeyboardInterrupt(signame)
''',
    )
    one(
        '''def stop_child_process(name, pid, signo=signal.SIGTERM, time_limit=KILL_PROCESS_TIMEOUT):
    info("Shutting down %s (PID %d)..." % (name, pid))''',
        '''def stop_child_process(name, pid, signo=signal.SIGTERM, time_limit=KILL_PROCESS_TIMEOUT):
    global shutdown_failed
    info("Shutting down %s (PID %d)..." % (name, pid))''',
    )
    one(
        '''        os.kill(pid, signo)
    except OSError:
        pass
    signal.alarm(time_limit)
    try:
        try:
            waitpid_reap_other_children(pid)
        except OSError:
            pass
    except AlarmException:
        warn("%s (PID %d) did not shut down in time. Forcing it to exit." % (name, pid))''',
        '''        os.kill(pid, signo)
    except OSError:
        shutdown_failed = True
    signal.alarm(time_limit)
    try:
        try:
            status = waitpid_reap_other_children(pid)
            if status is None or not (
                (os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0)
                or (os.WIFSIGNALED(status) and os.WTERMSIG(status) == signo)
            ):
                shutdown_failed = True
        except OSError:
            shutdown_failed = True
    except AlarmException:
        shutdown_failed = True
        warn("%s (PID %d) did not shut down in time. Forcing it to exit." % (name, pid))''',
    )
    one(
        '''def kill_all_processes(time_limit):
    info("Killing all processes...")
    try:
        os.kill(-1, signal.SIGTERM)
    except OSError:
        pass''',
        '''def kill_all_processes(time_limit):
    global shutdown_failed
    info("Killing all processes...")
    try:
        os.kill(-1, signal.SIGTERM)
    except OSError as exc:
        if exc.errno != errno.ESRCH:
            shutdown_failed = True''',
    )
    one(
        '''    except AlarmException:
        warn("Not all processes have exited in time. Forcing them to exit.")''',
        '''    except AlarmException:
        shutdown_failed = True
        warn("Not all processes have exited in time. Forcing them to exit.")''',
    )
    one(
        '''def run_pre_shutdown_scripts():
    debug("Running pre-shutdown scripts...")''',
        '''def run_pre_shutdown_scripts():
    completed = set()
    debug("Running pre-shutdown scripts...")''',
    )
    one(
        '''            run_command_killable(filename)


def run_post_shutdown_scripts():''',
        '''            run_command_killable(filename)
            completed.add(name)
    return completed


def run_post_shutdown_scripts():''',
    )
    one(
        '''def shutdown_runit_services(quiet=False):
    if not quiet:
        debug("Begin shutting down runit services...")
    os.system("/usr/bin/sv -w %d force-stop /etc/service/* > /dev/null" % KILL_PROCESS_TIMEOUT)''',
        '''def shutdown_runit_services(quiet=False):
    global shutdown_failed
    if not quiet:
        debug("Begin shutting down runit services...")
    # sv stop fails on a service that does not shut down within the
    # deadline; force-stop alone can hide that failure behind a SIGKILL.
    if os.system("/usr/bin/sv -w %d stop /etc/service/* > /dev/null" % KILL_PROCESS_TIMEOUT) != 0:
        shutdown_failed = True
        warn("A runit service did not stop cleanly; cleanup will not qualify as graceful.")
        os.system("/usr/bin/sv -w %d force-stop /etc/service/* > /dev/null" % KILL_PROCESS_TIMEOUT)''',
    )
    one(
        '''def main(args):
    import_envvars(False, False)''',
        '''def main(args):
    global shutdown_completed
    import_envvars(False, False)''',
    )
    one(
        '''                    exit_status = os.WEXITSTATUS(exit_code)
                    info("Runit exited with status %d" % exit_status)''',
        '''                    exit_status = os.WEXITSTATUS(exit_code)
                    info("Runit exited with status %d" % exit_status)
                    if exit_status == 0:
                        # A spontaneous production supervisor exit is not an
                        # authenticated ordinary shutdown request.
                        exit_status = 1''',
    )
    one(
        '''            run_pre_shutdown_scripts()
            shutdown_runit_services()
            if not runit_exited:
                stop_child_process("runit daemon", runit_pid)
            wait_for_runit_services()
            run_post_shutdown_scripts()''',
        '''            completed = run_pre_shutdown_scripts()
            shutdown_runit_services()
            if not runit_exited:
                stop_child_process("runit daemon", runit_pid)
            wait_for_runit_services()
            run_post_shutdown_scripts()
            shutdown_completed = REQUIRED_SHUTDOWN_HOOKS.issubset(completed)''',
    )
    one(
        '''try:
    main(args)
except KeyboardInterrupt:
    warn("Init system aborted.")
    exit(2)
finally:
    if args.kill_all_on_exit:
        kill_all_processes(KILL_ALL_PROCESSES_TIMEOUT)
''',
        '''normal_shutdown_requested = False
try:
    main(args)
except ShutdownRequested:
    normal_shutdown_requested = True
except KeyboardInterrupt:
    warn("Init system aborted.")
    exit(2)
finally:
    if args.kill_all_on_exit:
        kill_all_processes(KILL_ALL_PROCESSES_TIMEOUT)

if normal_shutdown_requested:
    if (shutdown_completed and not shutdown_failed and args.kill_all_on_exit
            and not args.skip_runit and not args.skip_startup_files
            and not args.main_command):
        info("LOPE_INIT_GRACEFUL_SHUTDOWN_COMPLETE")
        sys.exit(0)
    warn("Ordinary shutdown did not complete all required graceful stages.")
    sys.exit(2)
''',
    )
    return text.encode()


def main() -> None:
    path = Path('/usr/sbin/my_init')
    info = path.lstat()
    if (path.resolve() != path or not stat.S_ISREG(info.st_mode)
            or info.st_uid != 0 or info.st_gid != 0 or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) != 0o755):
        raise ValueError('unexpected pinned init file metadata')
    changed = transform(path.read_bytes())
    compile(changed, str(path), 'exec')
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
            temporary = Path(output.name)
            os.fchmod(output.fileno(), 0o755)
            output.write(changed)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
